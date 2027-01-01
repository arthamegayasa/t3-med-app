"""Linux integration boundaries: inert desktop, real supervisor, SQLite, archives and profile locks."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bundle
import install
import portable
import test_install
import test_runtime


@unittest.skipUnless(sys.platform == "linux", "Linux synthetic per-user installation")
class ManagedTests(unittest.TestCase):
    def setUp(self):
        fixture = test_runtime.LinuxTests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.enterContext(patch.dict(os.environ, fixture.env))
        signer = test_install.ChannelTests()
        self.addCleanup(signer.doCleanups)
        signer.setUp()
        self.folder = fixture.base
        self.root = self.folder / "managed"
        self.profile = self.root / "profile"
        self.menu = self.folder / "applications"
        archive = self.folder / "payload.tar.gz"
        bundle.pack(fixture.root, archive, portable.verify(fixture.root)["files"])
        payload = archive.read_bytes()
        self.versions = ("2027.1.1", "2027.1.2")
        responses = {install.CHANNEL: json.dumps([
            dict(tag_name="linux-v2027.1.2", draft=False, prerelease=False)]).encode()}
        for version in self.versions:
            manifest = signer.sign(payload, version, install.digest(Path(install.__file__)))
            responses[install.asset(version, install.MANIFEST)] = json.dumps(manifest).encode()
            responses[install.asset(version, f"T3-Med-{version}-linux-x64.tar.gz")] = payload

        def fixture_fetch(url, limit, output=None):
            data = responses[url]
            self.assertLessEqual(len(data), limit)
            if output is not None:
                return output.write(data)
            return data

        self.enterContext(patch.object(install, "fetch", fixture_fetch))
        install.setup(self.root, self.menu, self.versions[0])

    def state(self):
        return json.loads((self.profile / ".t3med-linux.json").read_bytes())

    def test_preserves_data_across_failed_and_successful_updates_and_restores_separately(self):
        older, newer = self.versions
        self.assertEqual(self.state()["version"], older)
        self.assertIn(str(self.root / "t3-med"), (self.menu / install.ENTRY).read_text())
        with self.assertRaises(ValueError):
            install.setup(self.root, self.menu, older)
        with patch.object(install, "backup_password", side_effect=OSError("locked")):
            self.assertEqual(install.launch(self.root, []), 0)
        self.assertEqual(self.state()["version"], older)
        db = Path("data/userdata/t3med.sqlite")
        with closing(sqlite3.connect(self.profile / db)) as connection, connection:
            connection.execute("INSERT INTO patients VALUES ('synthetic-1')")
        with patch.object(install, "backup_password", return_value=test_runtime.KEY):
            self.assertEqual(install.launch(self.root, []), 0)
            self.assertEqual(self.state()["version"], newer)
            self.assertTrue((self.root / "backups" / self.state()["priorArchive"]).is_file())
            self.assertEqual(install.launch(self.root, []), 0)
            self.assertTrue(self.state()["priorArchive"].startswith("upgrade-"))
            (self.root / newer).rename(self.folder / "unavailable")
            restored = self.folder / "restored"
            self.assertEqual(install.launch(self.root, ["--restore-previous", str(restored)]), 0)
            for folder in (restored, self.profile):
                with closing(sqlite3.connect(folder / db)) as connection:
                    self.assertEqual(connection.execute("SELECT * FROM patients").fetchall(), [("synthetic-1",)])
            self.assertEqual(self.state()["version"], newer)
            self.assertTrue((self.root / older / "t3-med").is_file())


if __name__ == "__main__":
    unittest.main()
