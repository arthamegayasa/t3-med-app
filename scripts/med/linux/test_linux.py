"""Cross-platform packaging checks. Real locking and recovery tests require Linux."""

from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import portable


class PackageTests(unittest.TestCase):
    def test_rejects_non_med_alpha_and_fixture_payloads(self):
        good = "<title>T3 Med</title>"
        portable.check_client(good)
        portable.check_client("<title>T3 Med (Beta)</title>")
        for html in ("<title>T3 Code</title>", "<title>T3 Med (Alpha 1)</title>",
                     good + '<meta name="t3med-profile" content="alpha1">',
                     good + '<meta content="alpha1" name="t3med-profile">'):
            with self.assertRaises(ValueError):
                portable.check_client(html)
        for name in ("data/t3med.sqlite-wal", "statev2.sqlite", ".alpha1", "fixtures",
                     "alpha.ts", "alpha.mjs", ".env.local", "test.t3med"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                portable.check_asset(Path(name))

    def test_desktop_entry_binds_launcher_and_profile_without_shell(self):
        entry = portable.desktop_entry("/test build/Med", "/synthetic profile")
        self.assertIn('Exec="/test build/Med/t3-med" --profile "/synthetic profile"\n', entry)
        self.assertIn("Icon=/test build/Med/icon.png\n", entry)
        self.assertIn("StartupWMClass=com.arthamegayasa.t3med\n", entry)
        self.assertNotIn("sh -c", entry)
        for unsafe in ('/bad"path', "/bad\nExec=x", "relative", "/%U", "/dir/../profile", "/$HOME"):
            with self.assertRaises(ValueError):
                portable.desktop_entry("/test", unsafe)

    def test_surrounding_environment_does_not_select_profile_or_listener(self):
        env = portable.environment(Path("/profile"), Path("/release"), True, {
            "T3MED_SESSION_LOCK": "0", "T3CODE_HOME": "wrong", "WAYLAND_DISPLAY": "wayland-1", "T3CODE_LAN": "true",
            "T3CODE_HOST": "0.0.0.0", "T3CODE_DESKTOP_HTTPS_ENDPOINTS": "unsafe",
            "T3CODE_TAILSCALE_SERVE": "true", "ELECTRON_RUN_AS_NODE": "1", "NODE_OPTIONS": "x",
            "VITE_T3MED_ALPHA": "1", "OPENAI_API_KEY": "test", "PATH": "/other",
        })
        self.assertEqual(env["T3CODE_HOME"], str(Path("/profile/data")))
        self.assertEqual(env["WAYLAND_DISPLAY"], "wayland-1")
        self.assertEqual(env["T3CODE_HOST"], "127.0.0.1")
        self.assertEqual(env["T3CODE_LAN"], "false")
        self.assertEqual(env["T3CODE_TAILSCALE_SERVE"], "false")
        self.assertEqual(env["T3MED_BACKGROUND"], "1")
        self.assertEqual(env["T3MED_LINUX_PRIVATE"], "1")
        for key in ("T3MED_SESSION_LOCK", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "OPENAI_API_KEY",
                    "VITE_T3MED_ALPHA", "T3CODE_DESKTOP_HTTPS_ENDPOINTS"):
            self.assertNotIn(key, env)

    def test_stopped_upgrade_rejects_downgrade_and_rebuild(self):
        self.assertTrue(portable.newer("0.1.10", "0.1.9"))
        self.assertFalse(portable.newer("0.1.9", "0.1.10"))
        self.assertFalse(portable.newer("0.1.10", "0.1.10"))
        with self.assertRaises(ValueError):
            portable.newer("0.2.0-alpha", "0.1.9")

    def test_required_integration_markers(self):
        parts = [b"T3MED_BACKGROUND", b"T3MED_LOOPBACK_ONLY", b"T3MED_LINUX_PRIVATE", b"T3MED_SESSION_LOCK"]
        portable.check_desktop(parts)
        for missing in parts:
            with self.assertRaises(ValueError):
                portable.check_desktop(part for part in parts if part != missing)

    def test_package_version_matches_the_pinned_build_and_all_manifests(self):
        # Stable tags precede the upstream manifest bump.
        versions = ["0.1.17"] * 4
        self.assertEqual(portable.build_version(versions, "0.1.18", "0.1.18"), "0.1.18")
        self.assertEqual(portable.build_version(["0.1.18"] * 4, "0.1.18", None), "0.1.18")
        for bad in (None, "", "0.1.17", "0.1.19", "0.1.18-pre", "v0.1.18"):
            with self.subTest(override=bad), self.assertRaises(ValueError):
                portable.build_version(versions, "0.1.18", bad)
        for versions in (["0.1.18", "0.1.17"] * 2, ["0.1.19"] * 4, ["unknown"] * 4):
            with self.subTest(versions=versions), self.assertRaises(ValueError):
                portable.build_version(versions, "0.1.18", "0.1.18")

    def test_linux_payload_and_version(self):
        header = b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00"
        portable.check_runtime(header, "44.12.2", "44.12.2")
        for invalid in (header[:-2] + b"\xb7\x00", b"MZ", b""):
            with self.assertRaises(ValueError):
                portable.check_runtime(invalid, "44.12.2", "44.12.2")
        with self.assertRaises(ValueError):
            portable.check_runtime(header, "44.10.0", "44.12.2")


if __name__ == "__main__":
    unittest.main()
