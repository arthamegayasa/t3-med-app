"""Mock supervisor tests plus Linux-only integration tests in a temporary synthetic tree."""

from contextlib import closing
import hashlib
import os
from pathlib import Path
import select
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "recovery")]
import launch

if sys.platform == "linux":
    import fcntl
    import package
    import portable
    import recovery

KEY = b"synthetic integration test"
PROGRAM = b"""#!/usr/bin/python3 -IB
import os, sys, sqlite3, select, time
from pathlib import Path
p = Path.cwd().parent
assert os.environ['HOME'] == str(p/'home')
assert os.environ['T3CODE_HOME'] == str(p/'data')
assert os.environ['T3MED_LOOPBACK_ONLY'] == '1'
assert not os.getenv('NODE_OPTIONS')
assert '--class=com.arthamegayasa.t3med' in sys.argv
for file, table in [('t3med.sqlite', 'patients'), ('statev2.sqlite', 'orchestration_events')]:
    db = sqlite3.connect(p/'data/userdata'/file)
    db.execute(f'CREATE TABLE IF NOT EXISTS {table}(id TEXT PRIMARY KEY)')
    db.close()
if (p/'adopt').exists():
    # The intermediate process exits without waiting for the short-lived helper.
    intermediate = os.fork()
    if intermediate == 0:
        helper = os.fork()
        if helper == 0:
            os._exit(37)
        (p/'helper-pid').write_text(str(helper))
        os._exit(0)
    assert os.waitpid(intermediate, 0) == (intermediate, 0)
    if os.environ['T3MED_BACKGROUND'] != '1':
        print('ready', flush=True)
        select.select([], [], [], 20)
        sys.exit(8)
if os.environ['T3MED_BACKGROUND'] == '1':
    print('ready', flush=True)
    while select.select([0], [], [], 20)[0]:
        line = os.read(0, 64)
        if line == b'show\\n':
            print('visible', flush=True)
        if line == b'quit\\n':
            break
    else:
        sys.exit(8)
if (p/'adopt').exists():
    sys.exit(23)
if (p/'orphan').exists():
    supervisor = os.getppid()
    if os.fork() != 0:
        sys.exit(0)
    os.closerange(3, 65536)
    deadline = time.monotonic() + 10
    while os.getppid() != supervisor:
        assert time.monotonic() < deadline
        time.sleep(0.01)
    # The supervisor adopts this writer even with no inherited lock fd.
    print('writer', flush=True)
    fd = os.open(p/'orphan', os.O_RDWR)
    assert select.select([fd], [], [], 20)[0]
    os.read(fd, 1)
    (p/'writer-finished').write_text('done')
    os._exit(0)
"""


class SupervisorTests(unittest.TestCase):
    def test_out_of_order_exits_and_signals_never_target_a_reused_pid(self):
        for code in (0, 23, -15):
            with self.subTest(code=code):
                self.simulate(code)

    def simulate(self, code):
        # The third child inherits the old main PID after it has been reaped.
        ready = iter((72, "interrupt", 71, 71, 73))
        events = []
        signals = SimpleNamespace(SIGTERM=15, SIGINT=2, SIGCHLD=17, SIG_DFL=0, SIG_IGN=1)
        handlers = {signals.SIGCHLD: signals.SIG_IGN}
        child = SimpleNamespace(pid=71, returncode=None)

        def install(sig, handler):
            previous = handlers.get(sig, 0)
            handlers[sig] = handler
            return previous

        def spawn(*args, **kwargs):
            self.assertEqual(kwargs["pass_fds"], (9,))
            self.assertEqual(handlers[signals.SIGCHLD], signals.SIG_DFL)
            handlers[signals.SIGINT](signals.SIGINT, None)  # During spawn.
            return child

        def waitid(which, ident, options):
            self.assertEqual((which, ident, options), (0, 0, 6))
            pid = next(ready, None)
            if pid is None:
                events.append("drained")
                raise ChildProcessError
            if pid == "interrupt":
                raise InterruptedError
            if pid == 71:
                handlers[signals.SIGTERM](signals.SIGTERM, None)
            return SimpleNamespace(si_pid=pid)

        def main_wait():
            self.assertIn(("reap", 72, 0), events, "A helper exited while the main process was alive")
            handlers[signals.SIGINT](signals.SIGINT, None)  # Already disabled before reaping.
            events.append("main")
            child.returncode = code
            return code

        def forward(pid, sig):
            events.append(("signal", pid, sig))
            if code == 23:
                raise PermissionError

        signals.signal = install
        child.wait = main_wait
        kernel = SimpleNamespace(P_ALL=0, WEXITED=2, WNOWAIT=4, waitid=waitid,
                                 waitpid=lambda pid, flags: events.append(("reap", pid, flags)),
                                 kill=forward)
        with patch.object(launch, "os", kernel), patch.object(launch, "signal", signals), \
                patch.object(launch.ctypes, "CDLL") as libc, patch.object(launch.subprocess, "Popen", spawn):
            libc.return_value.prctl.return_value = 0
            result = launch.supervise(["synthetic"], {}, Path("profile"), 9, 0)
        self.assertEqual(result, code)
        self.assertEqual(events, [("signal", 71, 15), ("reap", 72, 0), ("signal", 71, 15),
                                  "main", ("reap", 71, 0), ("reap", 73, 0), "drained"])
        self.assertEqual(handlers, {signals.SIGCHLD: signals.SIG_IGN, signals.SIGINT: 0, signals.SIGTERM: 0})


@unittest.skipUnless(sys.platform == "linux", "Linux flock, FIFO, subreaper and renameat2")
class LinuxTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        temp = tempfile.TemporaryDirectory(dir=os.environ["TMPDIR"], prefix="med-private-")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.profile = self.base / "synthetic profile"
        self.repo = self.base / "source"
        self.root = self.base / "release one"
        self.output = self.base / "backups"
        self.env = {"HOME": str(self.base), "PATH": "/usr/bin:/bin", "WAYLAND_DISPLAY": "fake",
                    "TMPDIR": str(self.base), "T3CODE_HOST": "0.0.0.0", "NODE_OPTIONS": "unsafe"}
        self.env.update(TEMP=str(self.base), TMP=str(self.base))
        self.seed()
        self.make(self.root)
        self.cli("--init")

    def seed(self):
        def put(name, value=b"inert"):
            file = self.repo / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(value)

        put("LICENSE")
        for name in ("boot", "preload", "compileCache", "preview-pick-preload", "main"):
            put(f"apps/desktop/dist-electron/{name}.cjs",
                b"T3MED_BACKGROUND T3MED_LINUX_PRIVATE T3MED_LOOPBACK_ONLY T3MED_SESSION_LOCK")
        put("apps/desktop/package.json", b'{"version":"1.0.0","productName":"T3 Med","dependencies":{"electron":"44.12.2"}}')
        for surface in ("apps/server", "apps/web", "packages/contracts"):
            put(f"{surface}/package.json", b'{"version":"1.0.0"}')
        put("apps/server/dist/bin.mjs")
        put("apps/server/scripts/med/alpha.ts", b"excluded")
        put(portable.CLIENT, b"<title>T3 Med</title>")
        put("node_modules/electron/dist/electron", PROGRAM)
        put("node_modules/electron/dist/version", b"44.12.2")
        put("node_modules/electron/dist/resources/default_app.asar")
        put("node_modules/fake/package.json", b'{"dependencies":{"next":"1"}}')
        put("node_modules/next/package.json", b'{}')
        put("node_modules/not-used/package.json", b'{}')
        for name in ("universal-1024.png", "web-apple-touch-180.png", "web-favicon.ico",
                     "web-favicon-16x16.png", "web-favicon-32x32.png", "web-icon-192x192.png",
                     "web-icon-512x512.png"):
            put("assets/med/t3med-" + name)

    def make(self, destination, version="1.0.0"):
        with patch.object(portable, "check_runtime"):  # The executable is a Python test double.
            with patch.dict(os.environ, {"APP_VERSION": version}):
                package.assemble(self.repo, destination, self.profile,
                                 {"upstream": version, "desktop": [], "server": ["fake"]})

    def cli(self, *args, ok=True, root=None, password=None):
        cmd = [(root or self.root) / "t3-med", *args]
        result = subprocess.run(cmd, input=password, capture_output=True, env=self.env,
                                cwd=self.base, timeout=30)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        self.assertNotIn(KEY, result.stdout + result.stderr)
        return result.stdout

    def running(self, *args):
        child = subprocess.Popen([self.root / "t3-med", *args], env=self.env,
                                 cwd=self.base, stdout=subprocess.PIPE, bufsize=0)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait, timeout=30)
        return child

    def event(self, child, expected):
        self.assertTrue(select.select([child.stdout], [], [], 10)[0])
        self.assertEqual(child.stdout.readline(), expected + b"\n")

    def test_package_isolated_integrity_and_refusal(self):
        self.assertIn(b"1.0.0", self.cli("--verify"))
        files = portable.inventory(self.root)
        self.assertIn(portable.APP + "/node_modules/next/package.json", files)
        self.assertFalse(any("alpha.ts" in f or "not-used" in f or "default_app" in f for f in files))
        with self.assertRaises(FileExistsError):
            self.make(self.root)
        self.cli("--init", ok=False)
        (self.root / portable.APP / portable.CLIENT).write_text("changed")
        self.cli(ok=False)
        self.assertIn(b"Manual", self.cli("--profile", self.profile, "--recovery", "status"))
        self.cli("--recovery", "--profile", self.profile, "status", ok=False)
        (self.repo / portable.CLIENT).write_text('<meta name="t3med-profile" content="alpha1"><title>T3 Med</title>')
        with self.assertRaises(ValueError):
            self.make(self.base / "bad")

    def test_profile_lock_survives_launch_rotation_and_blocks_unauthenticated_recovery(self):
        self.cli()  # create synthetic databases
        with patch.object(recovery, "prompt_profile", side_effect=[KEY, KEY]), \
                patch.object(sys, "argv", ["t3-med", "--set-lock"]), \
                patch.object(launch, "ROOT", self.root):
            self.assertEqual(launch.main(), 0)
        marker = self.profile / recovery.LINUX_PROFILE
        self.assertNotIn(KEY, marker.read_bytes())
        before = recovery.linux_state(self.profile)
        self.assertIn("profileLock", before)
        for args in (("--background",), ("--show",), ("--set-lock",), ("--upgrade", self.output),
                     ("--recovery", "export", self.output, "--plaintext")):
            self.cli(*args, ok=False, password=b"")
        self.cli("--recovery", "--passphrase-fd", "0", "backup", self.output, ok=False, password=KEY)
        self.assertFalse(self.output.exists())
        self.assertEqual(before, recovery.linux_state(self.profile))
        with patch.object(launch, "ROOT", self.root), patch.object(sys, "argv", ["t3-med"]), \
                patch.dict(os.environ, self.env, clear=True), patch.object(launch, "supervise", return_value=0) as run:
            with patch.object(launch, "unlock_dialog", return_value=b"wrong synthetic passphrase"), patch.object(recovery, "prompt_profile", return_value=b"wrong synthetic passphrase"):
                with self.assertRaises(recovery.RecoveryError):
                    launch.main()
            run.assert_not_called()
            with patch.object(launch, "unlock_dialog", return_value=KEY), patch.object(recovery, "prompt_profile", return_value=KEY):
                self.assertEqual(launch.main(), 0)
            self.assertEqual(run.call_args.args[1]["T3MED_SESSION_LOCK"], "1")
            self.assertNotIn(KEY, repr(run.call_args).encode())
        changed = b"synthetic replacement passphrase"
        with patch.object(recovery, "prompt_profile", side_effect=[KEY, changed, changed]), \
                patch.object(sys, "argv", ["t3-med", "--set-lock"]), patch.object(launch, "ROOT", self.root):
            self.assertEqual(launch.main(), 0)
        state = recovery.linux_state(self.profile)
        with self.assertRaises(recovery.RecoveryError):
            recovery.unlock_profile(state, KEY)
        recovery.unlock_profile(state, changed)
        with patch.object(recovery, "prompt_profile", return_value=changed):
            args = launch.argparse.Namespace(command="backup", profile=self.profile, directory=self.output,
                                             keep=None, passphrase_fd=None)
            self.assertTrue(recovery.execute(args, KEY)[0])
        self.assertEqual(len(list(self.output.glob("*.t3med"))), 1)

    def test_background_owner_activation_and_full_exit(self):
        child = self.running("--background")
        self.event(child, b"ready")
        self.cli(ok=False)
        self.cli("--recovery", "--passphrase-fd", "0", "backup", self.output, password=KEY, ok=False)
        self.cli("--upgrade", self.output, ok=False)
        self.assertFalse(self.output.exists())
        self.cli("--show")
        self.event(child, b"visible")
        self.cli("--quit")
        self.assertEqual(child.wait(timeout=10), 0)
        self.cli("--show", ok=False)
        self.cli()

    def assert_profile_flocked(self):
        # Check the kernel lock independently of recovery's activeBoot guard.
        fd = os.open(self.profile, os.O_DIRECTORY)
        try:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(fd)

    def test_adopted_helper_reaped_while_desktop_still_running(self):
        (self.profile / "adopt").touch()
        for background in (False, True):
            with self.subTest(background=background):
                child = self.running("--background") if background else self.running()
                self.event(child, b"ready")
                try:
                    helper = int((self.profile / "helper-pid").read_text())
                    deadline = time.monotonic() + 5
                    while Path(f"/proc/{helper}").exists():
                        self.assertLess(time.monotonic(), deadline, "Adopted helper is still present")
                        time.sleep(0.01)
                    self.assertIsNone(child.poll())
                    self.assert_profile_flocked()
                    if background:
                        self.cli("--show")
                        self.event(child, b"visible")
                finally:
                    if background:
                        self.cli("--quit")
                    else:
                        # Only this test's own synthetic launcher receives the interrupt.
                        child.send_signal(signal.SIGINT)
                self.assertEqual(child.wait(timeout=10), 23 if background else 128 + signal.SIGTERM)
                with recovery.locked(self.profile):
                    pass

    def test_adopted_descendant_and_crash_guard(self):
        pipe = self.profile / "orphan"
        os.mkfifo(pipe)
        writer = os.open(pipe, os.O_RDWR)
        self.addCleanup(os.close, writer)
        child = self.running()
        try:
            self.event(child, b"writer")
            self.assert_profile_flocked()
            with self.assertRaises(recovery.RecoveryError), recovery.locked(self.profile):
                pass
        finally:
            os.write(writer, b"x")
        self.assertEqual(child.wait(timeout=10), 0)
        self.assertTrue((self.profile / "writer-finished").exists())
        state = recovery.linux_state(self.profile)
        launch.save(self.profile, {**state, "activeBoot": recovery.boot_id()})
        self.cli(ok=False)
        self.cli("--recovery", "--passphrase-fd", "0", "backup", self.output, password=KEY, ok=False)
        self.assertFalse(self.output.exists())

    def test_encrypted_manual_restore_and_upgrade_requires_verified_backup(self):
        self.cli()
        for _ in range(2):
            self.cli("--recovery", "--passphrase-fd", "0", "backup", self.output, "--keep", "1", password=KEY)
        [archive] = self.output.glob("*.t3med")
        restored = self.base / "isolated restore"
        args = ("--recovery", "--passphrase-fd", "0", "restore", archive, restored)
        self.cli(*args, password=b"another synthetic key", ok=False)
        self.assertFalse(restored.exists())
        self.cli(*args, password=KEY)
        self.cli("--profile", restored)
        with closing(sqlite3.connect(restored / recovery.DATA / recovery.MED)) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        newer = self.base / "release two"
        for surface in ("apps/desktop", "apps/server", "apps/web", "packages/contracts"):
            file = self.repo / surface / "package.json"
            file.write_text(file.read_text().replace("1.0.0", "1.0.1"))
        self.make(newer, "1.0.1")
        self.cli(root=newer, ok=False)
        before = recovery.linux_state(self.profile)
        with recovery.locked(self.profile), patch.object(recovery, "passphrase", return_value=KEY):
            with self.assertRaises(recovery.RecoveryError):
                launch.upgrade(self.profile, before, {"release": "new", "version": "1.0.1"}, self.profile)
            self.assertEqual(before, recovery.linux_state(self.profile))
            digest = hashlib.sha256((newer / portable.PACKAGE).read_bytes()).hexdigest()
            launch.upgrade(self.profile, before, {"release": digest, "version": "1.0.1"}, self.output)
        self.assertEqual(len(list(self.output.glob("*.t3med"))), 2)
        self.cli(ok=False)
        self.cli(root=newer)

    def test_link_and_shared_directory_refusal(self):
        self.cli()
        (self.profile / "data/userdata/t3med.sqlite-wal").symlink_to(self.base / "outside")
        self.cli(ok=False)
        (self.profile / "config").chmod(0o755)
        with self.assertRaises(recovery.RecoveryError):
            launch.private(self.profile / "config")

    def test_automatic_failure_visible_and_manual_mode_remains_usable(self):
        self.cli()
        recovery.write_config(self.profile / ".t3med-recovery.json",
                              {"enabled": True, "keep": 2, "directory": str(self.output)})
        with patch.object(recovery, "secret_tool", side_effect=recovery.RecoveryError("Locked")), \
                patch.object(launch, "supervise", return_value=0), \
                patch.dict(os.environ, self.env, clear=True), \
                recovery.locked(self.profile) as fd:
            state = launch.check_profile(self.profile)
            with self.assertRaisesRegex(recovery.RecoveryError, "manual encrypted backup"):
                launch.run_desktop(self.profile, state, {"release": state["release"], "version": "1.0.0"}, fd, False)
        self.assertIn(b"Last exit backup failed", self.cli("--recovery", "status"))
        self.cli("--recovery", "--passphrase-fd", "0", "backup", self.output, password=KEY)
        self.assertNotIn(b"Last exit backup failed", self.cli("--recovery", "status"))
        self.assertEqual(len(list(self.output.glob("*.t3med"))), 1)


if __name__ == "__main__":
    unittest.main()
