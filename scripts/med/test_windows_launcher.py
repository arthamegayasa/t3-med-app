"""Exercise the Windows source launcher against an inert argument recorder."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


@unittest.skipUnless(os.name == "nt", "Requires the Windows command interpreter")
class SourceLauncherTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / ".scratch"
        self.assertEqual(scratch.resolve(), scratch)
        scratch.mkdir(exist_ok=True)
        temporary = tempfile.TemporaryDirectory(prefix="synthetic launcher ", dir=scratch)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        shutil.copyfile(ROOT / "start-t3-med.cmd", self.root / "start-t3-med.cmd")
        stub = self.root / "apps/server/dist/bin.mjs"
        stub.parent.mkdir(parents=True)
        stub.write_text(
            """import { writeFileSync } from "node:fs";
const { T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, T3CODE_LAN, T3CODE_TAILSCALE_SERVE } = process.env;
writeFileSync("received.json", JSON.stringify({
  args: process.argv.slice(2),
  bootstrap: T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD,
  lan: T3CODE_LAN, tailnet: T3CODE_TAILSCALE_SERVE,
}), { flag: "wx" });
""",
            encoding="utf-8",
        )
        self.record = self.root / "received.json"

    def run_stub(self, workspace=None):
        env = {
            key: os.environ[key]
            for key in ("SYSTEMROOT", "COMSPEC", "PATH", "PATHEXT", "LOCALAPPDATA")
        }
        env.update(
            TEMP=str(self.root), TMP=str(self.root), TMPDIR=str(self.root),
            HOME=str(self.root), USERPROFILE=str(self.root),
            VITE_PLUS_DISABLE_AUTO_INSTALL="1", T3CODE_LAN="true",
            T3CODE_TAILSCALE_SERVE="true", T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD="true",
        )
        if workspace is not None:
            env["T3MED_WORKSPACE"] = str(workspace)
        return subprocess.run(
            [env["COMSPEC"], "/d", "/c", "start-t3-med.cmd", "--no-browser"],
            cwd=self.root, env=env, capture_output=True, timeout=20,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )

    def test_no_implicit_project_and_local_defaults(self):
        self.assertEqual(self.run_stub().returncode, 0)
        record = json.loads(self.record.read_bytes())
        args = record["args"]
        self.assertNotIn("--auto-bootstrap-project-from-cwd", args)
        self.assertEqual(record["bootstrap"], "false")
        self.assertEqual(args[args.index("--host") + 1], "127.0.0.1")
        self.assertEqual(args[args.index("--port") + 1], "3899")
        self.assertIn("--no-browser", args)
        self.assertEqual((record["lan"], record["tailnet"]), ("false", "false"))

    def test_existing_workspace_keeps_its_full_path(self):
        workspace = self.root / "Synthetic & local!"
        workspace.mkdir()
        self.assertEqual(self.run_stub(str(workspace) + os.sep).returncode, 0)
        args = json.loads(self.record.read_bytes())["args"]
        # The "serve" subcommand rejects workspace bootstrapping and suppresses the browser.
        self.assertNotIn("serve", args)
        self.assertIn("--auto-bootstrap-project-from-cwd", args)
        self.assertEqual(Path(args[-1]).resolve(), workspace)
        self.assertIn("--no-browser", args)

    def test_missing_workspace_does_not_start_or_create_anything(self):
        missing = self.root / "Missing"
        self.assertNotEqual(self.run_stub(missing).returncode, 0)
        self.assertFalse(self.record.exists())
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
