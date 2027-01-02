"""Public contract of the Linux installer and signed update channel. Synthetic data only."""

import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import install


class ChannelTests(unittest.TestCase):
    def setUp(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        public = self.key.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        self.enterContext(patch.object(install, "PUBLIC_KEY", public.hex()))

    def sign(self, payload, version="2027.1.1", bootstrap="b" * 64):
        digest = hashlib.sha256(payload).hexdigest()
        message = f"T3 Med Linux x64\n{version}\n{len(payload)}\n{digest}\n{bootstrap}\n"
        signature = self.key.sign(message.encode(), ec.ECDSA(hashes.SHA256()))
        r, s = utils.decode_dss_signature(signature)
        return dict(version=version, size=len(payload), sha256=digest,
                    installer=bootstrap, signature=f"{r:064x}{s:064x}")

    def test_only_a_signed_matching_non_replayed_release_can_be_selected(self):
        manifest = self.sign(b"new")
        verify = lambda data: install.authenticate(json.dumps(data).encode(), "2027.1.1", "2026.12.1")
        self.assertEqual(verify(manifest)["sha256"], hashlib.sha256(b"new").hexdigest())
        for field, value in [("version", "2027.1.2"), ("sha256", "a"*64), ("installer", "c"*64),
                             ("size", 4), ("signature", "0"*128), ("url", "https://invalid/")]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify({**manifest, field: value})
        for current in ("2027.1.1", "2027.1.2"):
            with self.assertRaises(ValueError):
                install.authenticate(json.dumps(manifest).encode(), "2027.1.1", current)

    def test_windows_requires_the_signed_linux_package_for_the_same_build(self):
        from verify_release import verify

        version, commit = "2027.1.2", "c" * 40
        installer = Path(install.__file__).read_bytes()
        payload = b"synthetic archive"
        record = self.sign(payload, version, hashlib.sha256(installer).hexdigest())
        manifest = json.dumps(record).encode()

        def asset(name, data):
            return dict(name=name, size=len(data), state="uploaded",
                        digest="sha256:" + hashlib.sha256(data).hexdigest())

        archive = asset(f"T3-Med-{version}-linux-x64.tar.gz", payload)
        bootstrap = asset(f"T3-Med-{version}-linux-x64.py", installer)
        assets = [asset(install.MANIFEST, manifest), bootstrap, archive]
        release = dict(tag_name="linux-v" + version, draft=True, prerelease=False,
                       target_commitish=commit, assets=assets)
        verify(release, manifest, version, commit, ["med-v2027.1.1", "linux-v2027.1.2"])
        for newer in ("med-v2027.1.10", "linux-v2027.2.1"):
            with self.assertRaises(ValueError):
                verify(release, manifest, version, commit, [newer])
        for change in (dict(tag_name="linux-v2027.1.1"), dict(target_commitish="d" * 40),
                       dict(prerelease=True), dict(assets=assets[:-1]), dict(assets=assets + [archive]),
                       dict(assets=[*assets[:2], dict(archive, state="starter")]),
                       dict(assets=[*assets[:2], dict(archive, size=1)]),
                       dict(assets=[*assets[:2], asset(archive["name"], b"wrong")])):
            with self.subTest(change=change), self.assertRaises(ValueError):
                verify({**release, **change}, manifest, version, commit)
        for bad in (dict(record, signature="0" * 128), self.sign(payload, version, "b" * 64)):
            data = json.dumps(bad).encode()
            with self.assertRaises(ValueError):
                verify({**release, "assets": [asset(install.MANIFEST, data), bootstrap, archive]},
                       data, version, commit)

    def test_stable_linux_channel_ignores_windows_drafts_and_prereleases(self):
        releases = [dict(tag_name=tag, draft=False, prerelease=False)
                    for tag in ("linux-v2027.1.9", "med-v2099.1.1", "linux-v2027.1.10", "linux-v../../bad")]
        releases.extend([dict(tag_name="linux-v2027.2.1", draft=True, prerelease=False),
                         dict(tag_name="linux-v2027.3.1", draft=False, prerelease=True)])
        self.assertEqual(install.newest(releases), "2027.1.10")
        self.assertIsNone(install.newest(releases, "2027.1.10"))

    def test_unpack_checks_bytes_and_rejects_unsafe_members(self):
        def package(name, kind=tarfile.REGTYPE):
            stream = io.BytesIO()
            with tarfile.open(mode="w:gz", fileobj=stream) as bundle:
                entry = tarfile.TarInfo(name)
                entry.type, entry.mode, entry.size = kind, 0o600, 4
                bundle.addfile(entry, io.BytesIO(b"data"))
            return stream.getvalue()

        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            good = package("runtime/file")
            for bad in (package("../outside"), package("unsafe", tarfile.SYMTYPE),
                        package("/absolute"), package("release.json"), good+b"bad"):
                with self.assertRaises(ValueError):
                    install.unpack(io.BytesIO(bad), folder, self.sign(good if bad.startswith(good) else bad))
                self.assertFalse(list(folder.iterdir()))
            install.unpack(io.BytesIO(good), folder, self.sign(good))
            self.assertEqual((folder / "runtime/file").read_bytes(), b"data")
            with self.assertRaises(FileExistsError):
                install.unpack(io.BytesIO(good), folder, self.sign(good))

    def test_setup_refuses_an_unverified_download_before_writing(self):
        manifest = json.dumps(self.sign(b"payload")).encode()
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "managed"
            with patch.object(install, "fetch", return_value=manifest):
                with self.assertRaises(ValueError):
                    install.setup(target, Path(temp) / "applications", "2027.1.1")
            self.assertFalse(target.exists())

    def test_failed_backup_never_selects_new_version(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            profile = root / "profile"
            profile.mkdir()
            state = {"release": "old", "version": "2027.1.1", "profileLock": {"enabled": True}}
            recovery = SimpleNamespace(backup=Mock(side_effect=OSError("backup storage full")),
                                       sync=Mock(), write_config=Mock(), LINUX_PROFILE=".t3med-linux.json")
            with patch.object(install, "backup_password", return_value=b"synthetic password"), \
                    patch.object(install, "trusted_directory"):
                with self.assertRaises(OSError):
                    install.activate(root, state, root / "2027.1.2", recovery)
                recovery.write_config.assert_not_called()
                self.assertEqual(state["release"], "old")

    def test_only_clean_desktop_exit_checks_for_updates(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            profile = root / "profile"
            profile.mkdir()
            (profile / ".t3med-linux.json").write_text(json.dumps({"version": "2027.1.1"}))
            with patch.object(install, "trusted_directory"), patch.object(install, "update") as update, \
                    patch.object(install.subprocess, "run") as run:
                run.return_value = SimpleNamespace(returncode=1)
                self.assertEqual(install.launch(root, []), 1)
                run.return_value = SimpleNamespace(returncode=0)
                for option in ("--verify", "--show", "--quit", "--recovery"):
                    self.assertEqual(install.launch(root, [option]), 0)
                update.assert_not_called()
                self.assertEqual(install.launch(root, []), 0)
                update.assert_called_once_with(root, "2027.1.1")
                update.side_effect = TimeoutError()
                self.assertEqual(install.launch(root, ["--background"]), 0)
                self.assertEqual(update.call_count, 2)
                self.assertTrue((root / "update-deferred").exists())

    def test_archive_only_contains_the_verified_payload(self):
        import bundle
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            source = folder / "rc"
            source.mkdir()
            (source / "t3-med").write_bytes(b"executable")
            (source / "release.json").write_bytes(b"local path")
            (source / install.ENTRY).write_bytes(b"local path")
            inventory = {"t3-med": [0o700, install.digest(source / "t3-med")],
                         install.ENTRY: [0o600, install.digest(source / install.ENTRY)]}
            one, two = folder / "first.tar.gz", folder / "second.tar.gz"
            bundle.pack(source, one, inventory)
            bundle.pack(source, two, inventory)
            self.assertEqual(install.digest(one), install.digest(two))
            with tarfile.open(one) as archive:
                self.assertEqual(archive.getnames(), ["t3-med"])
                self.assertEqual(archive.getmember("t3-med").mode, 0o700)
            (source / "t3-med").write_bytes(b"different")
            with self.assertRaises(ValueError):
                bundle.pack(source, folder / "changed.tar.gz", inventory)

    def test_offline_recovery_does_not_load_damaged_desktop_or_selector(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            profile = root / "profile"
            profile.mkdir()
            (profile / ".t3med-linux.json").write_bytes(b"{")
            with patch.object(install, "trusted_directory"), patch.object(install.subprocess, "run") as run:
                run.return_value = SimpleNamespace(returncode=0)
                self.assertEqual(install.launch(root, ["--recovery", "verify", "synthetic.t3med"]), 0)
                self.assertIn(root / "recovery.py", run.call_args.args[0])
                run.reset_mock()
                with self.assertRaises(ValueError):
                    install.launch(root, ["--recovery", "--profile=/other", "status"])
                run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
