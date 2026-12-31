"""Synthetic Linux profile tests. Never discover or access an installed profile."""

import resource
import contextlib
import io
import os
import runpy
from unittest.mock import patch
import fcntl
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile

TOOL = Path(__file__).with_name("recovery.py")
sys.path.insert(0, str(TOOL.resolve().parent))
import recovery
from test_document_integrity import PAGES, VERSION, seed_documents

KEY = b"synthetic test passphrase"
DATA = Path("data/userdata")


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="recovery-test-")
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.profile = self.base / "Synthetic profile"
        self.store = self.profile / DATA
        self.store.mkdir(parents=True)
        self.profile.chmod(0o700)
        self.output = self.base / "archives"
        self.target = self.base / "restored"
        self.med = sqlite3.connect(self.store / "t3med.sqlite")
        self.addCleanup(self.med.close)
        self.med.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE patients(id TEXT PRIMARY KEY, name TEXT);
            CREATE TABLE lab_revisions(id TEXT PRIMARY KEY, value REAL);
            CREATE TABLE lab_templates(id TEXT PRIMARY KEY, title TEXT);
            CREATE TABLE documents(id TEXT PRIMARY KEY, original BLOB);
            INSERT INTO patients VALUES ('p1', 'Fictional sample');
            INSERT INTO lab_revisions VALUES ('v1', 7.2);
            INSERT INTO lab_templates VALUES ('f1', 'Sample panel');
            INSERT INTO documents VALUES ('d1', x'00417AFF');
        """)
        self.chat = sqlite3.connect(self.store / "statev2.sqlite")
        self.addCleanup(self.chat.close)
        self.chat.executescript("""
            CREATE TABLE orchestration_events(aggregate_kind TEXT, stream_id TEXT, payload_json TEXT);
            CREATE TABLE orchestration_v2_projection_messages(message_id TEXT PRIMARY KEY, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_messages VALUES ('m1', '{"text":"Example message"}');
        """)
        (self.store / "attachments").mkdir()
        (self.store / "attachments" / "image.png").write_bytes(b"synthetic binary")
        (self.store / "settings.json").write_text('{"defaultAppearance":"dark"}')

    def command(self, *args, key=None, success=True):
        cmd = [sys.executable, "-I", "-B", str(TOOL), "--profile", str(self.profile)]
        if key is not None:
            cmd += ["--passphrase-fd", "0"]
        result = subprocess.run([*cmd, *args], input=key, capture_output=True, timeout=30)
        self.assertEqual(result.returncode == 0, success, result.stderr.decode())
        for private in (KEY, b"Fictional sample", b"Example message", b"synthetic-note", b"sample.txt",
                        PAGES[0][-1], PAGES[0][3].encode(), VERSION.encode()):
            self.assertNotIn(private, result.stderr + result.stdout)
        return result

    def archive(self):
        self.command("backup", self.output, key=KEY)
        [archive] = self.output.glob("*.t3med")
        return archive

    def test_restore_committed_records_and_files_from_encrypted_archive(self):
        archive = self.archive()
        self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
        for private in (b"Fictional sample", b"Example message", b"synthetic binary", b"SQLite format"):
            self.assertNotIn(private, archive.read_bytes())
        self.command("verify", archive, key=KEY)
        self.command("restore", archive, self.target, key=KEY)
        restored = self.target / DATA
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o700)
        self.assertEqual((restored / "attachments/image.png").read_bytes(), b"synthetic binary")
        self.assertEqual(json.loads((restored / "settings.json").read_text()), {"defaultAppearance": "dark"})
        db = sqlite3.connect(restored / "t3med.sqlite")
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT name FROM patients").fetchone(), ("Fictional sample",))
        self.assertEqual(db.execute("SELECT value FROM lab_revisions").fetchone(), (7.2,))
        self.assertEqual(db.execute("SELECT title FROM lab_templates").fetchone(), ("Sample panel",))
        self.assertEqual(db.execute("SELECT original FROM documents").fetchone(), (b"\x00Az\xff",))
        chat = sqlite3.connect(restored / "statev2.sqlite")
        self.addCleanup(chat.close)
        self.assertEqual(chat.execute("SELECT message_id FROM orchestration_v2_projection_messages").fetchone(), ("m1",))

    def test_drops_credentials_free_pages_remote_grants_and_live_workspace_references(self):
        self.chat.executescript("""
            CREATE TABLE auth_sessions(session_id TEXT PRIMARY KEY);
            INSERT INTO auth_sessions VALUES ('discarded-access-before-snapshot');
            DELETE FROM auth_sessions;
            INSERT INTO auth_sessions VALUES ('discarded-live-access');
            CREATE TABLE auth_pairing_links(credential TEXT);
            INSERT INTO auth_pairing_links VALUES ('discarded-pairing');
            CREATE TABLE auth_connect_devices(id TEXT);
            INSERT INTO auth_connect_devices VALUES ('discarded-device');
            CREATE TABLE provider_session_runtime(provider_session_id TEXT);
            INSERT INTO provider_session_runtime VALUES ('discarded-runtime');
            CREATE TABLE scheduled_tasks(webhook_token TEXT);
            INSERT INTO scheduled_tasks VALUES ('discarded-hook');
            CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, scripts_json TEXT);
            INSERT INTO projection_projects VALUES ('p1','/old/workspace', '["discarded-secret"]');
            INSERT INTO orchestration_events VALUES ('project','p1',
                '{"workspaceRoot":"/old/workspace","scripts":["discarded-script"]}');
        """)
        (self.store / "secrets").mkdir()
        (self.store / "secrets" / "auth").write_text("discarded-key")
        (self.store / "t3med-desktop.json").write_text('{"remote":{"address":"discarded-host"}}')
        (self.store / "desktop-settings.json").write_text(
            '{"mainWindowMaximized":true,"serverExposureMode":"network","tailscaleServeEnabled":true}'
        )
        (self.store / "settings.json").write_text(json.dumps({
            "defaultAppearance": "light",
            "providerInstances": {"agent": {"env": {"API": "discarded-key"}}},
            "secretProviders": {"alpha": "discarded-secret"},
            "defaultModelSelection": {"model": "example", "apiKey": "discarded-key"},
            "unknownObscureField": "discarded",
        }))
        self.command("restore", self.archive(), self.target, key=KEY)
        restored = self.target / DATA
        for file in restored.rglob("*"):
            if file.is_file():
                self.assertNotIn(b"discarded", file.read_bytes(), file.name)
        self.assertFalse((restored / "secrets").exists())
        self.assertEqual(json.loads((restored / "desktop-settings.json").read_text()),
                         {"mainWindowMaximized": True})
        self.assertEqual(json.loads((restored / "settings.json").read_text()),
                         {"defaultAppearance": "light", "defaultModelSelection": {"model": "example"}})
        db = sqlite3.connect(restored / "statev2.sqlite")
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT count(*) FROM auth_sessions").fetchone(), (0,))
        self.assertEqual(db.execute("SELECT workspace_root FROM projection_projects").fetchone(),
                         (str(self.target / "workspace"),))
        payload = db.execute("SELECT payload_json FROM orchestration_events").fetchone()[0]
        self.assertEqual(json.loads(payload)["workspaceRoot"], str(self.target / "workspace"))
        self.assertEqual(self.chat.execute("SELECT count(*) FROM auth_sessions").fetchone(), (1,))

    def test_rejects_symlinked_attachment_tree(self):
        source = self.store / "attachments"
        outside = self.base / "outside"
        source.rename(outside)
        source.symlink_to(outside, target_is_directory=True)
        self.command("backup", self.output, key=KEY, success=False)
        self.assertFalse(list(self.output.glob("*.t3med")))

    def test_retention_only_after_verified_backup_and_within_its_own_series(self):
        first = self.archive()
        foreign = self.output / "t3med-unrelated.t3med"
        foreign.write_bytes(b"other owner's backup")
        partial = self.output / "incomplete.partial"
        partial.write_bytes(b"incomplete")
        self.command("backup", self.output, "--keep", "0", key=KEY, success=False)
        self.assertTrue(first.exists())
        self.command("backup", self.output, "--keep", "1", key=KEY)
        self.assertFalse(first.exists())
        self.assertEqual(foreign.read_bytes(), b"other owner's backup")
        self.assertEqual(partial.read_bytes(), b"incomplete")
        [current] = [item for item in self.output.glob("*.t3med") if item != foreign]
        self.command("verify", current, key=KEY)
        self.med.execute("CREATE TABLE invalid_link(patient_id TEXT REFERENCES patients(id))")
        self.med.execute("INSERT INTO invalid_link VALUES ('missing-patient')")
        self.med.commit()
        self.command("backup", self.output, "--keep", "1", key=KEY, success=False)
        self.assertTrue(current.exists())

    def test_corrupt_document_does_not_rotate_last_readable_backup(self):
        seed_documents(self.med)
        first = self.archive()
        encrypted = first.read_bytes()
        with self.med:
            self.med.execute("UPDATE med_document_files SET original=x'FF' WHERE position=1")
        result = self.command("backup", self.output, "--keep", "1", key=KEY, success=False)
        self.assertIn(b"Document integrity", result.stderr)
        self.assertEqual(list(self.output.glob("*.t3med")), [first])
        self.assertEqual(first.read_bytes(), encrypted)
        self.command("verify", first, key=KEY)
        self.command("restore", first, self.target, key=KEY)
        with contextlib.closing(sqlite3.connect(self.target / DATA / recovery.MED)) as db:
            rows = db.execute("SELECT original FROM med_document_files ORDER BY position")
            self.assertEqual([row[0] for row in rows], [page[-1] for page in PAGES])

    def test_document_damage_after_snapshot_blocks_publication_and_retention(self):
        seed_documents(self.med)
        first = self.archive()
        snapshot = recovery.snapshot

        def damaged_snapshot(store, folder):
            snapshot(store, folder)
            with contextlib.closing(sqlite3.connect(folder / recovery.MED)) as db, db:
                db.execute("UPDATE med_documents SET source_version='stale'")

        with patch.object(recovery, "snapshot", damaged_snapshot):
            with self.assertRaisesRegex(recovery.RecoveryError, "Document integrity"):
                recovery.backup(self.profile, self.output, KEY, keep=1)
        self.assertEqual(list(self.output.iterdir()), [first])
        self.command("verify", first, key=KEY)

    def test_authenticated_archive_with_missing_page_cannot_verify_or_publish(self):
        # Simulate a previous release that accepted structurally valid SQLite with a missing page.
        seed_documents(self.med, PAGES[:1])
        raw = io.BytesIO()
        with zipfile.ZipFile(raw, "w") as bundle:
            for db, name in ((self.med, recovery.MED), (self.chat, recovery.CHAT)):
                copy = self.base / name
                with contextlib.closing(sqlite3.connect(copy)) as destination:
                    db.backup(destination)
                bundle.write(copy, name)
        archive = self.base / "incomplete.t3med"
        with archive.open("xb") as out:
            recovery.encrypt(raw, out, KEY)
        for args in (("verify", archive), ("restore", archive, self.target)):
            result = self.command(*args, key=KEY, success=False)
            self.assertIn(b"Document integrity", result.stderr)
            self.assertFalse(self.target.exists())

    def test_interruption_and_invalid_input_never_replace_or_publish_a_profile(self):
        archive = self.archive()
        original = archive.read_bytes()
        self.command("restore", archive, self.profile, key=KEY, success=False)
        self.target.mkdir()
        self.command("restore", archive, self.target, key=KEY, success=False)
        self.target.rmdir()
        self.command("restore", archive, self.target, key=b"wrong passphrase", success=False)
        for changed in (original[:24], original[:-5], original[:-1] + bytes([original[-1] ^ 1])):
            archive.write_bytes(changed)
            self.command("restore", archive, self.target, key=KEY, success=False)
            self.assertFalse(self.target.exists())
        archive.write_bytes(original)
        # A file size limit emulates a write interrupted by exhausted storage.
        def limited_storage():
            resource.setrlimit(resource.RLIMIT_FSIZE, (1024, 1024))

        for operation in (["restore", archive, self.target], ["backup", self.output, "--keep", "1"]):
            result = subprocess.run(
                [sys.executable, "-I", "-B", TOOL, "--profile", self.profile, "--passphrase-fd", "0", *operation],
                input=KEY, capture_output=True, timeout=30, preexec_fn=limited_storage,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.target.exists())
            self.assertFalse(list(self.base.glob(".t3med-restore-*")))
            self.assertEqual(list(self.output.iterdir()), [archive])
            self.assertEqual(archive.read_bytes(), original)
        self.command("restore", archive, self.target, key=KEY)

    def test_plain_export_is_explicit_new_private_and_includes_portable_documents(self):
        self.chat.executescript("""
            CREATE TABLE auth_sessions(session_id TEXT PRIMARY KEY);
            INSERT INTO auth_sessions VALUES ('unexported-session');
        """)
        self.command("export", self.target, success=False)
        self.assertFalse(self.target.exists())
        self.command("export", self.target, "--plaintext")
        self.command("export", self.target, "--plaintext", success=False)
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o700)
        manifest = json.loads((self.target / "manifest.json").read_text())
        self.assertEqual(manifest["tables"]["clinical/lab_revisions.jsonl"]["rows"], 1)
        self.assertEqual(manifest["tables"]["clinical/lab_templates.jsonl"]["rows"], 1)
        self.assertEqual(json.loads((self.target / "clinical/documents.jsonl").read_text()),
                         {"id": "d1", "original": {"base64": "AEF6/w=="}})
        self.assertEqual(json.loads((self.target / "chat/messages.jsonl").read_text())["payload_json"],
                         {"text": "Example message"})
        self.assertEqual((self.target / "attachments/image.png").read_bytes(), b"synthetic binary")
        self.assertEqual(json.loads((self.target / "settings/settings.json").read_text()),
                         {"defaultAppearance": "dark"})
        for file in self.target.rglob("*"):
            if file.is_file():
                self.assertNotEqual(file.suffix, ".sqlite")
                self.assertEqual(file.stat().st_mode & 0o777, 0o600)
                self.assertNotIn(b"unexported-session", file.read_bytes())

    def test_on_close_requires_opt_in_and_never_falls_back_if_keyring_is_locked(self):
        # Only the OS keyring is simulated. All database, archive and CLI operations are real.
        entry = runpy.run_path(str(TOOL))["main"]
        keyring = {}

        def secret_tool(command, *, input, **kwargs):
            self.assertEqual(command[0], "/usr/bin/secret-tool")
            self.assertNotIn(KEY.decode(), " ".join(command))
            operation = command[1]
            if operation == "store":
                keyring["value"] = input
            if operation == "clear":
                keyring.clear()
            return subprocess.CompletedProcess(command, 0, keyring.get("value", b""))

        def invoke(*args, expected=0):
            argv = [str(TOOL), "--profile", str(self.profile), *map(str, args)]
            with patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()), \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(entry(), expected)

        old_umask = os.umask(0o077)
        self.addCleanup(os.umask, old_umask)
        with patch.object(subprocess, "run", side_effect=secret_tool):
            invoke("on-close")
            self.assertFalse(self.output.exists())
            reader, writer = os.pipe()
            self.addCleanup(os.close, reader)
            os.write(writer, KEY)
            os.close(writer)
            invoke("--passphrase-fd", reader, "enable", self.output, "--keep", 1)
            self.assertEqual(keyring.get("value"), KEY)
            for file in self.profile.rglob("*"):
                if file.is_file():
                    self.assertNotIn(KEY, file.read_bytes())
            invoke("on-close")
            [saved] = self.output.glob("*.t3med")
            keyring.clear()
            invoke("on-close", expected=1)
            self.assertEqual(list(self.output.iterdir()), [saved])
            keyring["value"] = KEY
            invoke("on-close")
            self.assertFalse(saved.exists())
            [last] = self.output.glob("*.t3med")
            invoke("disable")
            self.assertFalse(keyring)
            invoke("on-close")
            self.assertEqual(list(self.output.iterdir()), [last])
        self.command("verify", last, key=KEY)

    def test_active_or_shared_profile_refuses_backup_and_export(self):
        fd = os.open(self.profile, os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.command("backup", self.output, key=KEY, success=False)
            self.command("export", self.target, "--plaintext", success=False)
        finally:
            os.close(fd)
        self.profile.chmod(0o755)
        self.command("backup", self.output, key=KEY, success=False)
        self.assertFalse(self.target.exists())
        self.assertFalse(self.output.exists())

    def test_reset_provider_links_and_detach_external_project_paths(self):
        self.chat.executescript("""
            CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, workspace_root TEXT,
                scripts_json TEXT, tracked_folders_json TEXT, auto_pull INTEGER, favicon_path TEXT);
            INSERT INTO projection_projects VALUES ('p1','/old/workspace','[]','["/old/files"]',1,'/old/icon');
            INSERT INTO projection_projects VALUES ('p2','/second/workspace','[]','[]',0,NULL);
            CREATE TABLE orchestration_v2_projection_provider_threads(
                provider_session_id TEXT, status TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_provider_threads VALUES (
                's1','active','{"providerSessionId":"s1","nativeThreadRef":{"nativeId":"r1"},"status":"active"}');
        """)
        self.command("restore", self.archive(), self.target, key=KEY)
        db = sqlite3.connect(self.target / DATA / "statev2.sqlite")
        self.addCleanup(db.close)
        projects = db.execute(
            "SELECT workspace_root, tracked_folders_json, auto_pull, favicon_path FROM projection_projects"
        ).fetchall()
        self.assertEqual(len({row[0] for row in projects}), 2)
        for root, tracked, pull, favicon in projects:
            self.assertTrue(Path(root).is_relative_to(self.target))
            self.assertTrue(Path(root).is_dir())
            self.assertEqual((tracked, pull, favicon), ("[]", 0, None))
        session, status, payload = db.execute(
            "SELECT * FROM orchestration_v2_projection_provider_threads"
        ).fetchone()
        self.assertIsNone(session)
        self.assertEqual(status, "closed")
        self.assertIsNone(json.loads(payload)["nativeThreadRef"])


if __name__ == "__main__":
    unittest.main()
