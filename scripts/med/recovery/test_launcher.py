from pathlib import Path
import sys
import tempfile
import unittest

from launcher import launch
from recovery import RecoveryError, locked

PYTHON = [Path(sys.executable).resolve(), "-I", "-B", "-c"]


class LauncherTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.p = Path(temp.name) / "test profile"
        self.p.mkdir(mode=0o700)

    def test_foreground(self):
        closed = []

        def after(p):
            with locked(p):
                closed.append((p / "done").read_text())

        child = """
from pathlib import Path
import os, sys
p = Path(sys.argv[1])
for key, name in [('T3CODE_HOME','data'), ('XDG_CONFIG_HOME','config'),
                  ('T3MED_WORKSPACE','workspace')]:
    assert Path(os.environ[key]) == p / name and (p / name).is_dir()
assert Path.cwd() == p / 'workspace'
(p / 'done').write_text('ok')
"""
        self.assertEqual(launch(self.p, [*PYTHON, child, self.p], on_close=after), 0)
        self.assertEqual(closed, ["ok"])

    def test_contention(self):
        child = """
import sys
from argparse import Namespace
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from launcher import launch
from recovery import RecoveryError, run
p = Path.cwd().parent
args = Namespace(profile=p, command='backup', directory=p.parent / 'archives', keep=1)
for attempt in (lambda: run(args, b'synthetic example'),
                lambda: launch(p, [sys.executable, '-I', '-c', 'pass'])):
    try:
        attempt()
    except RecoveryError as error:
        assert 'Quit T3 Med' in str(error)
    else:
        raise AssertionError('Concurrent profile access')
"""
        self.assertEqual(launch(self.p, [*PYTHON, child, Path(__file__).absolute().parent]), 0)

    def test_failed_exit(self):
        self.assertEqual(launch(self.p, [*PYTHON, "raise SystemExit(7)"], on_close=self.fail), 7)
        with locked(self.p):
            pass

    def test_shared_or_locked(self):
        cmd = [*PYTHON, "pass"]
        with locked(self.p), self.assertRaises(RecoveryError):
            launch(self.p, cmd, on_close=self.fail)
        for mode in (0o755, 0o500):
            self.p.chmod(mode)
            with self.subTest(mode=mode), self.assertRaises(RecoveryError):
                launch(self.p, cmd, on_close=self.fail)

    def test_links(self):
        for name in (".", "data", "data/userdata", "config", "workspace", "tmp"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as base:
                p = Path(base) / "profile"
                link = p / name
                if name != ".":
                    p.mkdir(mode=0o700)
                link.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                link.symlink_to(self.p)
                with self.assertRaises(RecoveryError):
                    launch(p, [*PYTHON, "pass"], on_close=self.fail)

    def test_link_loop(self):
        store = self.p / "data/userdata"
        store.parent.mkdir()
        store.symlink_to(store)
        with self.assertRaises(RecoveryError):
            launch(self.p, [*PYTHON, "pass"], on_close=self.fail)

    def test_linked_runtime(self):
        alias = self.p / "runtime"
        alias.symlink_to(PYTHON[0])
        with self.assertRaises(RecoveryError):
            launch(self.p, [alias, "-I", "-c", "pass"], on_close=self.fail)

    def test_child_keeps_profile_locked_after_launcher_crash(self):
        import os
        import select
        import signal
        import subprocess

        parent = """
import os, signal, sys
sys.path.insert(0, sys.argv[1])
from launcher import launch
signal.signal(signal.SIGUSR1, lambda *_: os._exit(73))
launch(sys.argv[2], sys.argv[3:], on_close=lambda _: None)
"""
        child = """
import os, select
os.write(1, str(os.getpid()).encode())
if select.select([0], [], [], 15)[0]:
    os.read(0, 1)
"""
        cmd = [*PYTHON, parent, Path(__file__).resolve().parent, self.p, *PYTHON, child]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as launcher:
            child_fd = None
            try:
                self.assertTrue(select.select([launcher.stdout], [], [], 5)[0])
                pid = int(os.read(launcher.stdout.fileno(), 32))
                child_fd = os.pidfd_open(pid)
                self.addCleanup(os.close, child_fd)
                launcher.send_signal(signal.SIGUSR1)
                self.assertEqual(launcher.wait(timeout=5), 73)
                with self.assertRaisesRegex(RecoveryError, "Quit T3 Med"), locked(self.p):
                    pass
                self.assertFalse(select.select([child_fd], [], [], 0)[0])
            finally:
                launcher.stdin.close()
                if launcher.poll() is None:
                    launcher.kill()
                launcher.wait(timeout=5)
                if child_fd is not None:
                    self.assertTrue(select.select([child_fd], [], [], 5)[0])
        with locked(self.p):
            pass
