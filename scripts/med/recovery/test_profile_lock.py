"""Profile authentication checks with synthetic passphrases and no live profile."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import recovery

FIRST = b"synthetic first unlock phrase"
SECOND = b"synthetic second unlock phrase"


class ProfileLockTests(unittest.TestCase):
    def test_enrollment_is_salted_and_verification_rejects_wrong_input(self):
        state = {"profileLock": recovery.new_profile_lock(FIRST, FIRST)}
        self.assertNotIn(FIRST, json.dumps(state).encode())
        self.assertNotEqual(state["profileLock"], recovery.new_profile_lock(FIRST, FIRST))
        recovery.unlock_profile(state, FIRST)
        for invalid in (SECOND, b"", FIRST + b" "):
            with self.assertRaises(recovery.RecoveryError) as ctx:
                recovery.unlock_profile(state, invalid)
            self.assertNotIn(FIRST.decode(), str(ctx.exception))
            self.assertNotIn(SECOND.decode(), str(ctx.exception))

    def test_preexisting_profiles_do_not_prompt_and_corrupt_locks_do_not_fall_back(self):
        with patch.object(recovery, "prompt_profile", side_effect=AssertionError("unexpected prompt")):
            recovery.unlock_profile(None)
            recovery.unlock_profile({"app": "com.arthamegayasa.t3med"})
            for invalid in (None, False, "", {}, {"salt": "invalid"}, [], {"format": "other"}):
                with self.subTest(invalid=invalid), self.assertRaises(recovery.RecoveryError):
                    recovery.unlock_profile({"profileLock": invalid})

    def test_enrollment_requires_confirmation_and_a_full_passphrase(self):
        for first, repeat in ((FIRST, SECOND), (b"short", b"short"), (b" " * 20, b" " * 20)):
            with self.assertRaises(recovery.RecoveryError):
                recovery.new_profile_lock(first, repeat)

    def test_damaged_profile_marker_does_not_block_independent_archive_actions(self):
        with tempfile.TemporaryDirectory(prefix="t3med-recovery-form-") as directory:
            profile = Path(directory)
            marker = profile / recovery.LINUX_PROFILE
            self.assertFalse(recovery.gui_profile_prompt(profile, "backup"))
            marker.write_text(json.dumps({"app": "com.arthamegayasa.t3med", "profileLock": {}}))
            self.assertTrue(recovery.gui_profile_prompt(profile, "backup"))
            for damaged in ("{", "null", '{"app":"unknown"}'):
                marker.write_text(damaged)
                for operation in ("backup", "export", "enable", "disable"):
                    self.assertIsNone(recovery.gui_profile_prompt(profile, operation))
                for operation in ("verify", "restore"):
                    self.assertFalse(recovery.gui_profile_prompt(profile, operation))
                self.assertEqual(marker.read_text(), damaged)

    def test_noninteractive_input_is_not_read_as_a_profile_secret(self):
        with patch.object(sys.stdin, "isatty", return_value=False), \
                patch.object(recovery.getpass, "getpass", side_effect=AssertionError("unsafe input")):
            with self.assertRaises(recovery.RecoveryError):
                recovery.prompt_profile()


if __name__ == "__main__":
    unittest.main()
