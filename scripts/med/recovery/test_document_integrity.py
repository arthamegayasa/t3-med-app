"""In-memory checks for original documents in medical backups on all platforms."""

import hashlib
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import recovery

# Independent Node SHA-256 vectors. The version covers JSON.stringify([[mediaType, sha256], ...]).
PAGES = (
    (0, "sample.txt", "text/plain", "b28bf0b13d983db4d7e68ca9482a7fe413ea2bd964c84908aaf65b9ec6f086ae",
     b"synthetic private page"),
    (1, "sample.pdf", "application/pdf", "d31ead6e328fdb65c19a6d5ed0a1d368c29aa36dff18802e8628d9e821eaf22f",
     b"%PDF-1.7\nsynthetic\n%%EOF"),
)
VERSION = "7a55265a28e7118ad41c02ae4175ffb9c6c4056b8cd5180d569f534c7dba74c8"


def seed_documents(db, pages=PAGES):
    db.executescript("""
        CREATE TABLE t3med_migrations(migration_id INTEGER PRIMARY KEY);
        INSERT INTO t3med_migrations VALUES (10);
        CREATE TABLE notes(id TEXT PRIMARY KEY);
        INSERT INTO notes VALUES ('synthetic-note');
        CREATE TABLE med_documents(
            note_id TEXT PRIMARY KEY NOT NULL REFERENCES notes(id),
            source_version TEXT NOT NULL UNIQUE,
            file_count INTEGER NOT NULL CHECK(file_count > 0)
        );
        CREATE TABLE med_document_files(
            note_id TEXT NOT NULL REFERENCES med_documents(note_id),
            position INTEGER NOT NULL CHECK(position >= 0),
            name TEXT NOT NULL,
            media_type TEXT NOT NULL CHECK(media_type IN ('text/plain','application/pdf','image/jpeg','image/png')),
            sha256 TEXT NOT NULL UNIQUE,
            original BLOB NOT NULL CHECK(typeof(original) = 'blob' AND length(original) > 0),
            PRIMARY KEY(note_id, position)
        );
    """)
    db.execute("INSERT INTO med_documents VALUES ('synthetic-note', ?, 2)", (VERSION,))
    db.executemany("INSERT INTO med_document_files VALUES ('synthetic-note', ?, ?, ?, ?, ?)", pages)
    db.commit()


class DocumentIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA trusted_schema=OFF")
        self.db.execute("CREATE TABLE patients(id TEXT PRIMARY KEY)")

    def rejected(self):
        with self.assertRaisesRegex(recovery.RecoveryError, "Document integrity") as failure:
            recovery.check_database(self.db, recovery.MED)
        for private in ("synthetic-note", "sample.txt", "synthetic private page", VERSION, PAGES[0][3]):
            self.assertNotIn(private, str(failure.exception))

    def test_server_manifest_is_read_in_position_order(self):
        seed_documents(self.db, reversed(PAGES))
        with patch.object(recovery, "BLOCK", 3):
            recovery.check_database(self.db, recovery.MED)

    def test_missing_page(self):
        seed_documents(self.db, PAGES[:1])
        self.rejected()

    def test_swapped_pages_with_contiguous_positions_and_valid_hashes(self):
        seed_documents(self.db, [(index, *page[1:]) for index, page in enumerate(reversed(PAGES))])
        self.rejected()

    def test_corrupt_page_and_recomputed_hash_with_stale_manifest(self):
        seed_documents(self.db)
        changed = b"changed page"
        self.db.execute("UPDATE med_document_files SET original=? WHERE position=0", (changed,))
        self.rejected()
        self.db.execute("UPDATE med_document_files SET sha256=? WHERE position=0",
                        (hashlib.sha256(changed).hexdigest(),))
        self.rejected()

    def test_invalid_count_position_media_or_version(self):
        seed_documents(self.db)
        for change in (
            "UPDATE med_documents SET file_count=1",
            "UPDATE med_document_files SET position=3 WHERE position=1",
            "UPDATE med_document_files SET media_type='image/png' WHERE position=1",
            "UPDATE med_documents SET source_version='wrong'",
        ):
            with self.subTest(change=change):
                self.db.execute(change)
                self.rejected()
                self.db.rollback()

    def test_missing_tables_are_only_valid_before_documents(self):
        self.db.executescript("""
            CREATE TABLE t3med_migrations(migration_id INTEGER PRIMARY KEY);
            INSERT INTO t3med_migrations VALUES (9);
            CREATE TABLE documents(id TEXT PRIMARY KEY, original BLOB);
        """)
        recovery.check_database(self.db, recovery.MED)
        self.db.execute("INSERT INTO t3med_migrations VALUES (10)")
        self.rejected()
        self.db.execute("CREATE TABLE med_documents(note_id TEXT PRIMARY KEY)")
        self.rejected()


if __name__ == "__main__":
    unittest.main()
