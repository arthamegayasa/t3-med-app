#!/usr/bin/python3 -IB
"""Per-user T3 Med installer and launcher for Linux x64. Requires Python 3.12+."""

import argparse
import importlib.util
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

PUBLIC_KEY = "04e9ec72e8faecb6909062039e66db8d0ef29b27e5b3a9d6e7376dd15bc21d249f9b817f9f856ab714f5d34a65f856b4c8d91eb2fcdfea78f6aa3484cd0a6458ee"
REPO = "arthamegayasa/t3-med-app"
CHANNEL = "https://api.github.com/repos/" + REPO + "/releases?per_page=100"
PREFIX = "linux-v"
MANIFEST = "linux-x64.json"
ENTRY = "com.arthamegayasa.t3med.desktop"


def number(version):
    if not isinstance(version, str) or not re.fullmatch(r"20[0-9]{2}\.(?:[1-9]|1[0-2])\.[1-9][0-9]{0,4}", version):
        raise ValueError("Invalid Linux release number.")
    return tuple(map(int, version.split(".")))


def authenticate(raw, expected, current=None):
    record = json.loads(raw)
    if not isinstance(record, dict) or set(record) != {"version", "size", "sha256", "installer", "signature"}:
        raise ValueError("Unexpected manifest fields.")
    version, size = record["version"], record["size"]
    digest, installer = record["sha256"], record["installer"]
    candidate = number(version)
    if (version != expected or (current and candidate <= number(current))
            or type(size) is not int or not 0 < size <= 2**30
            or any(not isinstance(value, str) or not re.fullmatch("[0-9a-f]{64}", value)
                   for value in (digest, installer))):
        raise ValueError("Refusing mismatched, repeated or invalid release.")
    message = f"T3 Med Linux x64\n{version}\n{size}\n{digest}\n{installer}\n"
    sig = record["signature"]
    if not isinstance(sig, str) or not re.fullmatch("[0-9a-f]{128}", sig):
        raise ValueError("Malformed signature.")
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes.fromhex(PUBLIC_KEY))
    try:
        key.verify(utils.encode_dss_signature(int(sig[:64], 16), int(sig[64:], 16)),
                   message.encode("ascii"), ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as error:
        raise ValueError("Incorrect Linux release signature.") from error
    return record


def newest(releases, current=None):
    best = current
    for row in releases:
        tag = row.get("tag_name", "")
        if row.get("draft") is not False or row.get("prerelease") is not False or not tag.startswith(PREFIX):
            continue
        version = tag[len(PREFIX):]
        try:
            if number(version) > (number(best) if best else (0,)):
                best = version
        except ValueError:
            continue
    return best if best != current else None


def asset(version, name):
    number(version)
    return f"https://github.com/{REPO}/releases/download/{PREFIX}{version}/{name}"


class GithubRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme != "https" or target.netloc not in {
                "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}:
            raise ValueError("Unexpected release redirect.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch(url, limit, output=None):
    client = urllib.request.build_opener(GithubRedirect())
    request = urllib.request.Request(url, headers={"User-Agent": "T3-Med-Linux-Updater"})
    with client.open(request, timeout=15) as response:
        if response.status != 200:
            raise ValueError("Unexpected release response.")
        if output is None:
            body = response.read(limit + 1)
            if len(body) > limit:
                raise ValueError("Release metadata too large.")
            return body
        deadline = time.monotonic() + 600
        remaining = limit
        while chunk := response.read(1024 * 1024):
            remaining -= len(chunk)
            if remaining < 0 or time.monotonic() > deadline:
                raise ValueError("Download exceeded its limits.")
            output.write(chunk)
        if remaining:
            raise ValueError("Incomplete package.")


def unpack(stream, destination, record):
    stream.seek(0)
    if (hashlib.file_digest(stream, "sha256").hexdigest() != record["sha256"]
            or stream.seek(0, os.SEEK_END) != record["size"]):
        raise ValueError("Incorrect Linux archive checksum or size.")
    stream.seek(0)
    total = 0
    with tarfile.open(fileobj=stream, mode="r|gz") as bundle:
        for index, item in enumerate(bundle):
            total += item.size
            path = PurePosixPath(item.name)
            if (not item.isfile() or item.sparse or item.mode not in (0o600, 0o700)
                    or not path.parts or path.is_absolute() or ".." in path.parts
                    or "\\" in item.name or path.as_posix() != item.name
                    or path.parts[0] in (ENTRY, "release.json")
                    or index >= 50000 or item.size < 0 or total > 3 * 2**30):
                raise ValueError("Unsafe archive member.")
            target = destination / path
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with bundle.extractfile(item) as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
            target.chmod(item.mode)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def trusted_directory(path, private=True):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or path.resolve() != path or info.st_uid != os.getuid()
            or info.st_mode & (0o7077 if private else 0o022)):
        raise ValueError("Use a direct account-owned directory with private permissions.")


def module(directory, name):
    spec = importlib.util.spec_from_file_location(name, directory / (name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def metadata(version, current=None):
    return authenticate(fetch(asset(version, MANIFEST), 4096), version, current)


def assemble(staging, final, profile, version):
    # Only the authenticated payload supplies code. Bind paths on the target machine.
    fmt = module(staging, "portable")
    app = staging / fmt.APP / "package.json"
    identity = json.loads(app.read_bytes())
    if identity["name"] != "t3med" or identity["main"] != fmt.MAIN:
        raise ValueError("Unexpected desktop identity.")
    identity["version"] = version
    app.write_text(json.dumps(identity) + "\n")
    (staging / ENTRY).write_text(fmt.desktop_entry(str(final), str(profile)))
    release = dict(id=fmt.APP_ID, profile=str(profile), version=version, files=fmt.inventory(staging))
    (staging / fmt.PACKAGE).write_text(json.dumps(release, sort_keys=True) + "\n")
    return fmt


def stage(root, record):
    version = record["version"]
    final = root / version
    with tempfile.TemporaryDirectory(dir=root, prefix=".pending-") as work:
        staging = Path(work) / "payload"
        staging.mkdir(mode=0o700)
        with tempfile.TemporaryFile(dir=work) as stream:
            fetch(asset(version, f"T3-Med-{version}-linux-x64.tar.gz"), record["size"], stream)
            unpack(stream, staging, record)
        fmt = assemble(staging, final, root / "profile", version)
        # A failed backup may leave the verified candidate waiting for another exit.
        if final.exists():
            trusted_directory(final)
            if digest(final / fmt.PACKAGE) != digest(staging / fmt.PACKAGE):
                raise ValueError("A different release occupies this directory.")
        else:
            # Flush the complete tree, then rename without replacing any existing path.
            module(staging, "recovery").publish(staging, final)
        fmt.verify(final)
        subprocess.run([final / "t3-med", "--verify"], check=True, timeout=120)
        return final, fmt


def setup(root, applications, version):
    record = metadata(version)
    if digest(Path(__file__)) != record["installer"]:
        raise ValueError("Download the matching Linux installer from the release.")
    if root.exists() or (applications / ENTRY).exists():
        raise ValueError("Existing installation or menu entry. Nothing replaced.")
    root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    trusted_directory(root.parent, private=False)
    applications.mkdir(mode=0o700, exist_ok=True)
    trusted_directory(applications, private=False)
    root.mkdir(mode=0o700)
    try:
        final, fmt = stage(root, record)
        profile = root / "profile"
        subprocess.run([final / "t3-med", "--init"], check=True, timeout=120)
        command = root / "t3-med"
        shutil.copyfile(__file__, command)
        command.chmod(0o700)
        shutil.copyfile(final / "icon.png", root / "icon.png")
        shutil.copyfile(final / "recovery.py", root / "recovery.py")
        rescue = module(root, "recovery")
        for item in (command, root / "icon.png", root / "recovery.py", profile, root, root.parent):
            rescue.sync(item)
        with (applications / ENTRY).open("x", encoding="utf-8") as menu:
            menu.write(fmt.desktop_entry(str(root), str(profile)))
    except Exception:
        # Preserve the failed attempt for inspection. Never replace an earlier profile.
        root.rename(root.with_name(root.name + "-incomplete-" + secrets.token_hex(8)))
        raise
    print(f"T3 Med {version} installed. Use T3 Med in the applications menu.")


def backup_password(root, create=True):
    # Never store a replacement over a missing or locked credential.
    ref = root / "backup-id"
    generated = None
    if not ref.exists() and create:
        identifier = secrets.token_hex(24)
        generated = secrets.token_urlsafe(32).encode()
    else:
        identifier = ref.read_text()
    if not re.fullmatch("[0-9a-f]{48}", identifier):
        raise ValueError("Invalid backup identifier.")
    attributes = ["application", "t3-med", "purpose", "upgrade-backup", "id", identifier]

    def keyring(action, value=b""):
        return subprocess.run(["/usr/bin/secret-tool", *action, *attributes], input=value,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=30, check=True).stdout

    if generated:
        keyring(["store", "--label=T3 Med Linux upgrade backups"], generated)
    password = keyring(["lookup"])
    if not re.fullmatch(rb"[a-zA-Z0-9_-]{43}", password) or (generated and password != generated):
        raise ValueError("Could not verify backup key.")
    if generated:
        with ref.open("x") as out:
            out.write(identifier)
            out.flush()
            os.fsync(out.fileno())
    return password


def activate(root, state, final, recovery):
    if number(final.name) <= number(state["version"]) or state.get("activeBoot") or state.get("backupFailed"):
        raise ValueError("Update requires a clean exit and a newer release.")
    profile = root / "profile"
    copies = root / "backups"
    copies.mkdir(mode=0o700, exist_ok=True)
    trusted_directory(copies)
    password = backup_password(root)
    recovery.sync(root)
    # The manual and automatic retention rules must never match an upgrade archive.
    with tempfile.TemporaryDirectory(dir=copies, prefix=".verify-") as work:
        verified = recovery.backup(profile, Path(work), password)
        archive = copies / ("upgrade-" + verified.name)
        recovery.publish(verified, archive)
    # The launcher's own profile marker is the only selector. No second symlink to switch.
    selected = {**state, "release": digest(final / "release.json"), "version": final.name,
                "priorVersion": state["version"], "priorArchive": archive.name}
    recovery.write_config(profile / recovery.LINUX_PROFILE, selected)


def restore_previous(root, destination, recovery):
    profile = root / "profile"
    with recovery.locked(profile):
        state = recovery.linux_state(profile)
        recovery.unlock_profile(state)
        prior = state["priorVersion"]
        number(prior)
        name = state["priorArchive"]
        if Path(name).name != name or not name.endswith(".t3med"):
            raise ValueError("Invalid backup reference.")
        target = recovery.path(destination)
        recovery.separate(root, target)
        trusted_directory(target.parent, private=False)
        recovery.restore(profile, recovery.path(root / "backups" / name), target,
                         backup_password(root, create=False))
        print(f"Restored separately. Set a new profile lock before opening with {root / prior / 't3-med'}.")


def update(root, current):
    import fcntl
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        offered = newest(json.loads(fetch(CHANNEL, 4 * 1024 * 1024)), current)
        if offered is None:
            print("No newer Linux release.")
            return
        final, _ = stage(root, metadata(offered, current))
        recovery = module(root / current, "recovery")
        profile = root / "profile"
        with recovery.locked(profile):
            state = recovery.linux_state(profile)
            if state["version"] != current or state["release"] != digest(root / current / "release.json"):
                raise ValueError("The selected release changed.")
            activate(root, state, final, recovery)
        print(f"T3 Med {offered} selected for the next launch.")
    finally:
        os.close(lock)


def launch(root, options):
    profile = root / "profile"
    trusted_directory(root)
    trusted_directory(profile)
    if options[:2] == ["--profile", str(profile)]:
        options = options[2:]
    # An offline archive must remain recoverable even with a broken active directory.
    if options[:1] == ["--recovery"]:
        if any(arg.split("=")[0] == "--profile" for arg in options[1:]):
            raise ValueError("The managed recovery profile is fixed.")
        return subprocess.run([sys.executable, "-IB", root / "recovery.py", "--profile",
                               profile, *(options[1:] or ["gui"])]).returncode
    if options[:1] == ["--restore-previous"]:
        if len(options) != 2:
            raise ValueError("Specify one fresh destination.")
        restore_previous(root, Path(options[1]), module(root, "recovery"))
        return 0
    state = json.loads((profile / ".t3med-linux.json").read_bytes())
    version = state["version"]
    number(version)
    release = root / version
    trusted_directory(release)
    warning = root / "update-deferred"
    if options == ["--check"]:
        if warning.exists():
            print("Last update deferred. Check the release, disk and Secret Service.")
        latest = newest(json.loads(fetch(CHANNEL, 4 * 1024 * 1024)))
        if not latest:
            raise ValueError("No Linux release found.")
        metadata(latest)
        print(f"Installed {version}. Signed Linux release {latest}.")
        return 0
    if options and (options[0] not in {"--version", "--verify", "--set-lock", "--background",
                                      "--show", "--quit"} or len(options) != 1):
        raise ValueError("Unsupported managed launcher arguments.")
    code = subprocess.run([release / "t3-med", "--profile", profile, *options]).returncode
    if code == 0 and options in ([], ["--background"]):
        try:
            update(root, version)
            warning.unlink(missing_ok=True)
        except Exception as error:
            try:
                warning.touch(mode=0o600, exist_ok=True)
            except OSError:
                pass
            # Metadata outages or failed verification must never prevent normal offline operation.
            print(f"Linux update deferred ({type(error).__name__}). Check the release, disk and keyring.",
                  file=sys.stderr)
    return code


def main():
    if sys.platform != "linux" or platform.machine() != "x86_64" or os.getuid() == 0 or sys.version_info < (3, 12):
        raise ValueError("Run as your Linux x64 desktop user with Python 3.12 or newer.")
    os.umask(0o077)
    data = Path.home() / ".local/share"
    root = data / "t3-med-linux"
    if Path(__file__).absolute() == root / "t3-med":
        return launch(root, sys.argv[1:])
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--install", action="store_true", required=True)
    parser.parse_args()
    latest = newest(json.loads(fetch(CHANNEL, 4 * 1024 * 1024)))
    if not latest:
        raise ValueError("No stable Linux release found.")
    setup(root, data / "applications", latest)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"T3 Med operation failed ({type(error).__name__}). Check the release, paths and permissions.",
              file=sys.stderr)
        sys.exit(1)
