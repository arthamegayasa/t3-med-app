#!/usr/bin/python3 -IB
"""T3 Med private Linux launcher. Only --init creates an empty profile."""

import argparse
from contextlib import contextmanager, nullcontext
import ctypes
import hashlib
import json
import os
from pathlib import Path
import signal
import sqlite3
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import portable as fmt
import recovery as offline


def private(folder):
    info = folder.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise offline.RecoveryError("Use private account-owned directories (0700), without links.")


def check_profile(profile):
    private(profile)
    state = offline.linux_state(profile)
    if state is None or "release" not in state:
        raise offline.RecoveryError("Use --init with a new path or restore an encrypted backup.")
    for name in fmt.DIRECTORIES:
        folder = offline.path(profile / name)
        if folder.exists():
            private(folder)
    store = profile / offline.DATA
    databases = [name + suffix for name in (offline.MED, offline.CHAT)
                 for suffix in ("", "-wal", "-shm", "-journal")]
    for name in (*databases, *offline.SETTINGS, "t3med-desktop.json"):
        file = offline.path(store / name)
        if file.exists():
            info = offline.regular(file).stat()
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise offline.RecoveryError("The profile contains shared data files.")
    return state


def save(profile, state):
    offline.write_config(profile / offline.LINUX_PROFILE, state)


def upgrade(profile, state, release, folder):
    if not state["release"] or not fmt.newer(release["version"], state["version"]):
        raise offline.RecoveryError("Choose a newer release. Roll back by restoring into a new profile.")
    prompt = argparse.Namespace(command="backup", passphrase_fd=None)
    archive = offline.backup(profile, folder, offline.passphrase(prompt, None))
    save(profile, {**state, **release, "backupFailed": False})
    print(f"Upgrade selected after a verified encrypted backup. {archive.name}")


@contextmanager
def control(profile, *, writer):
    # A profile-local FIFO carries fixed commands to the supervised Electron stdin.
    pipe = offline.path(profile / ".t3med-control")
    if not writer and not pipe.exists():
        os.mkfifo(pipe, 0o600)
    info = pipe.lstat()
    if (not stat.S_ISFIFO(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.getuid() or info.st_nlink != 1):
        raise offline.RecoveryError("Invalid background control pipe.")
    flags = os.O_WRONLY | os.O_NONBLOCK if writer else os.O_RDWR
    fd = os.open(pipe, flags | os.O_NOFOLLOW)
    try:
        if not os.path.samestat(info, os.fstat(fd)):
            raise offline.RecoveryError("Background control pipe changed.")
        yield fd
    finally:
        os.close(fd)


class NotStarted(offline.RecoveryError):
    """No child has been created, so this failed attempt can be retried."""


def supervise(argv, env, profile, lock_fd, stdin):
    # PR_SET_CHILD_SUBREAPER keeps a double-forked backend inside our wait boundary.
    if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
        raise NotStarted("Cannot supervise Linux descendants.")
    main_pid = None
    quit_requested = False

    def request_quit(*_):
        nonlocal quit_requested
        if main_pid is None:
            quit_requested = True
            return
        # Popen.terminate() may poll and reap the child from inside the handler.
        try:
            os.kill(main_pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            # A refused quit must not unwind supervision or release the profile.
            pass

    # Catch shutdown even during spawn. An inherited SIG_IGN for SIGCHLD would
    # auto-reap children, losing the exit status and allowing premature PID reuse.
    previous = {}
    try:
        for sig in (signal.SIGTERM, signal.SIGINT):
            previous[sig] = signal.signal(sig, request_quit)
        previous[signal.SIGCHLD] = signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        try:
            child = subprocess.Popen(argv, env=env, cwd=profile / "workspace", stdin=stdin,
                                     pass_fds=(lock_fd,), umask=0o077, start_new_session=True)
        except OSError as error:
            raise NotStarted("Cannot execute the packaged runtime.") from error
        main_pid = child.pid
        if quit_requested:
            request_quit()

        while True:
            try:
                # Observe any exit, keeping its PID reserved until forwarding is disabled.
                exited = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT)
            except InterruptedError:
                continue
            except ChildProcessError:
                if child.returncode is None:
                    raise
                return child.returncode
            if exited.si_pid == main_pid:
                main_pid = None
                child.wait()
            else:
                os.waitpid(exited.si_pid, 0)
    finally:
        for sig, handler in previous.items():
            if handler is not None:
                signal.signal(sig, handler)


def run_desktop(profile, state, release, fd, background):
    if state["release"] not in (None, release["release"]):
        raise offline.RecoveryError("Different release selected. Quit and use --upgrade first.")
    if not (os.getenv("WAYLAND_DISPLAY") or os.getenv("DISPLAY")):
        raise offline.RecoveryError("Run inside the Linux desktop session.")
    for name in fmt.DIRECTORIES:
        (profile / name).mkdir(mode=0o700, exist_ok=True)
        private(profile / name)
    env = fmt.environment(profile, ROOT, background, os.environ)
    if "profileLock" in state:
        env["T3MED_SESSION_LOCK"] = "1"
    command = [ROOT / "runtime/t3med", "--class=" + fmt.APP_ID]
    if env.get("WAYLAND_DISPLAY"):
        command.append("--ozone-platform=wayland")
    state.update(**release, activeBoot=offline.boot_id(), background=background)
    with control(profile, writer=False) if background else nullcontext(subprocess.DEVNULL) as stdin:
        save(profile, state)
        try:
            code = supervise(command, env, profile, fd, stdin)
        except NotStarted:
            save(profile, {**state, "activeBoot": None, "background": False})
            raise
    state.update(activeBoot=None, background=False)
    save(profile, state)
    if code:
        print("Desktop exited abnormally. Check the profile and back up manually.", file=sys.stderr)
        return code if code > 0 else 128 - code
    # Keep the same lock through backup to eliminate a restart/upgrade race.
    try:
        message = offline.automatic_backup(argparse.Namespace(command="on-close"), profile)
        if message:
            print(message)
            save(profile, {**state, "backupFailed": False})
    except Exception as error:
        save(profile, {**state, "backupFailed": True})
        raise offline.RecoveryError("Exit backup failed. Make a manual encrypted backup.") from error
    return 0


def unlock_dialog():
    """The desktop entry has no terminal. Never fall back to an echoed input stream."""
    try:
        import gi
        gi.require_version("Gtk", "4.0")
        from gi.repository import GLib, Gtk
    except (ImportError, ValueError):
        raise offline.RecoveryError("Unlock from a private terminal or a GTK 4 desktop.") from None
    if not Gtk.init_check():
        raise offline.RecoveryError("Open a private terminal to unlock this profile.")
    loop = GLib.MainLoop()
    window = Gtk.Window(title="Unlock T3 Med", default_width=360)
    panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=24,
                    margin_start=24, margin_end=24, margin_bottom=24)
    window.set_child(panel)
    field = Gtk.PasswordEntry(show_peek_icon=False)
    field.set_name("profile-passphrase")
    label = Gtk.Label(label="Profile passphrase", xalign=0)
    label.set_mnemonic_widget(field)
    button = Gtk.Button(label="Unlock", css_classes=["suggested-action"])
    for widget in (label, field, button):
        panel.append(widget)
    value = None

    def submit(_):
        nonlocal value
        value = field.get_text().encode()
        loop.quit()

    def cancel(_):
        loop.quit()
        return True

    field.connect("activate", submit)
    button.connect("clicked", submit)
    window.connect("close-request", cancel)
    window.present()
    field.grab_focus()
    try:
        loop.run()
    finally:
        field.set_text("")
        window.destroy()
    if value is None:
        raise offline.RecoveryError("Unlock cancelled.")
    return value


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--profile", type=Path)
    commands = parser.add_mutually_exclusive_group()
    for flag in ("init", "version", "verify", "background", "show", "quit"):
        commands.add_argument("--" + flag, action="store_true")
    commands.add_argument("--set-lock", action="store_true",
                          help="Set or rotate the profile passphrase in a terminal. Foreground only.")
    commands.add_argument("--upgrade", type=Path, metavar="BACKUP_DIR")
    commands.add_argument("--recovery", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        parser.error("Use a non-root Linux desktop account.")
    private(ROOT)
    # Offline recovery must remain usable when Electron or its assets are damaged.
    if args.recovery is not None:
        release = None if args.profile else json.loads(offline.regular(ROOT / fmt.PACKAGE).read_bytes())
    else:
        release = fmt.verify(ROOT)
    if args.verify or args.version:
        print(f"T3 Med {release['version']} (Linux x64), package verified.")
        return 0
    raw = args.profile if args.profile is not None else Path(release["profile"])
    if not raw.is_absolute() or ".alpha1" in raw.parts or str(raw).strip() != str(raw):
        parser.error("Use a separate absolute private profile path.")
    profile = offline.path(raw)
    offline.separate(profile, ROOT)
    if profile.parent.stat().st_mode & 0o022:
        raise offline.RecoveryError("Profile parent must not be writable by other accounts.")
    if args.recovery is not None:
        if any(arg.split("=")[0] == "--profile" for arg in args.recovery):
            parser.error("Specify --profile before --recovery.")
        sys.argv = ["recovery.py", "--profile", str(profile), *(args.recovery or ["gui"])]
        return offline.main()
    selected = {"release": hashlib.sha256((ROOT / fmt.PACKAGE).read_bytes()).hexdigest(),
                "version": release["version"]}
    if args.init:
        profile.mkdir(mode=0o700)
        with offline.locked(profile):
            save(profile, {"app": fmt.APP_ID, **selected})
        print("New private profile initialized. Manual encrypted backup mode.")
        return 0
    if args.show or args.quit:
        private(profile)
        state = offline.linux_state(profile)
        if not state or "profileLock" in state or state.get("activeBoot") != offline.boot_id() or not state.get("background"):
            raise offline.RecoveryError("No supervised background session.")
        with control(profile, writer=True) as fd:
            os.write(fd, b"show\n" if args.show else b"quit\n")
        print("Request sent. Wait for full exit before offline operations.")
        return 0
    with offline.locked(profile) as fd:
        state = check_profile(profile)
        if "profileLock" in state:
            if args.background:
                raise offline.RecoveryError("Locked profiles require foreground operation.")
            terminal = args.set_lock or args.upgrade or sys.stdin.isatty()
            offline.unlock_profile(state, None if terminal else unlock_dialog())
        if args.set_lock:
            first = offline.prompt_profile("New profile passphrase (at least 12 characters)")
            lock = offline.new_profile_lock(first, offline.prompt_profile("Repeat profile passphrase"))
            save(profile, {**state, "profileLock": lock})
            print("Profile lock enabled. Use foreground mode. Keep backup passphrases separate.")
            return 0
        if args.upgrade:
            directory = offline.path(args.upgrade)
            offline.separate(ROOT, directory)
            upgrade(profile, state, selected, directory)
            return 0
        return run_desktop(profile, state, selected, fd, args.background)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except offline.RecoveryError as error:
        print(error, file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        print("Cannot open T3 Med. Check the release, paths, session and permissions.", file=sys.stderr)
    sys.exit(1)
