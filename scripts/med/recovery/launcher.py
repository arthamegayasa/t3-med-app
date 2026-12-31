"""Linux foreground seam. No app discovery or default runtime.
The launcher owns the lock. A crash may orphan the child and skip backup.
The child must wait for all writers, including any background server.
"""

from pathlib import Path
import subprocess
import sys

from recovery import RecoveryError, locked, linux_state, path, regular


def recover(profile):
    tool = regular(path(Path(__file__).with_name("recovery.py")))
    subprocess.run([sys.executable, "-I", "-B", tool, "--profile", profile, "on-close"],
                   check=True)


def launch(profile, argv, *, on_close=recover):
    p = path(profile)
    with locked(p) as lock_fd:
        if linux_state(p) is not None:
            raise RecoveryError("Use the packaged launcher for a private Linux profile.")
        if p.stat().st_mode & 0o7777 != 0o700:
            raise RecoveryError("Profile mode must be 0700.")
        exe = regular(path(argv[0]))
        data, config, work, tmp = (p / n for n in ("data", "config", "workspace", "tmp"))
        for folder in (data, config, work, tmp, data / "userdata"):
            if folder.is_symlink():
                raise RecoveryError("Use profile directories without links.")
            path(folder)
        for folder in (data, config, work, tmp):
            folder.mkdir(mode=0o700, exist_ok=True)
        env = dict(HOME=p, TMPDIR=tmp, T3CODE_HOME=data, XDG_CONFIG_HOME=config, T3MED_WORKSPACE=work)
        code = subprocess.run([exe, *argv[1:]], cwd=work, env=env, umask=0o077, pass_fds=(lock_fd,)).returncode
    if code == 0:
        on_close(p)
    return code
