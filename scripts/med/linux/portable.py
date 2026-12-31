"""Private Linux directory package format, shared by the offline packer and launcher."""

import hashlib
import json
import os
from pathlib import PurePosixPath
import re
import stat

APP_ID = "com.arthamegayasa.t3med"
ENTRY = APP_ID + ".desktop"
APP = "runtime/resources/app"
PACKAGE = "release.json"
MAIN = "apps/desktop/dist-electron/boot.cjs"
CLIENT = "apps/server/dist/client/index.html"
DIRECTORIES = ("home", "config", "config/t3med", "cache", "share", "state", "tmp",
               "workspace", "data", "data/userdata", "data/userdata/attachments")


def newer(candidate, current):
    def parts(version):
        if not re.fullmatch(r"\d+\.\d+\.\d+", version):
            raise ValueError("Expected a stable release number.")
        return tuple(map(int, version.split(".")))

    return parts(candidate) > parts(current)


def build_version(versions, upstream, requested):
    """The source tag precedes the manifest bump. Use one explicit version for every bundle."""
    if len(versions) != 4 or len(set(versions)) != 1:
        raise ValueError("Server, web, desktop and contracts must have matching versions.")
    manifest = versions[0]
    if newer(manifest, upstream) or (requested if requested is not None else manifest) != upstream:
        raise ValueError("Build all bundles and package with APP_VERSION set to MED_UPSTREAM_VERSION.")
    return upstream


def check_client(html):
    if not re.search(r"<title>T3 Med(?: \(Beta\))?</title>", html) or "t3med-profile" in html.lower():
        raise ValueError("Expected a production T3 Med renderer without the Alpha marker.")


def check_asset(file):
    name = file.name.lower()
    if (name in {".alpha1", "fixtures", "__fixtures__", ".git", ".scratch", "secrets"}
            or name.startswith((".env", "alpha.", "seed."))
            or re.search(r"\.(?:sqlite3?|db)(?:$|-)|\.t3med$", name)):
        raise ValueError("Unexpected fixture, profile or secret in the production payload.")


def check_desktop(chunks):
    required = {b"T3MED_LINUX_PRIVATE", b"T3MED_BACKGROUND", b"T3MED_LOOPBACK_ONLY", b"T3MED_SESSION_LOCK"}
    for chunk in chunks:
        required = {token for token in required if token not in chunk}
        if not required:
            return
    raise ValueError("Desktop lacks the private Linux lifecycle or loopback integration.")


def check_runtime(header, version, expected):
    if header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00" or version != expected:
        raise ValueError("Expected the pinned Linux x64 Electron distribution.")


def desktop_entry(root, profile):
    for value in (root, profile):
        if (not re.fullmatch(r"/[a-zA-Z0-9_./ +@-]+", value) or ".." in PurePosixPath(value).parts
                or value.strip() != value or str(PurePosixPath(value)) != value or value.startswith("//")):
            raise ValueError("Choose simple absolute paths without traversal or desktop field codes.")
    command = f'"{root}/t3-med" --profile "{profile}"'
    return f"""[Desktop Entry]
Type=Application
Name=T3 Med
Exec={command}
Icon={root}/icon.png
Terminal=false
Categories=Office;MedicalSoftware;
StartupWMClass={APP_ID}
Actions=Background;Show;Quit;Recovery;

[Desktop Action Background]
Name=Keep running after closing windows
Exec={command} --background

[Desktop Action Show]
Name=Show background window
Exec={command} --show

[Desktop Action Quit]
Name=Quit background host
Exec={command} --quit

[Desktop Action Recovery]
Name=Offline recovery
Exec={command} --recovery
"""


def environment(profile, root, background, source):
    session = ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE",
               "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "LANG", "LC_ALL", "USER")
    return {
        **{k: source[k] for k in session if source.get(k)},
        "PATH": "/usr/bin:/bin", "SHELL": "/bin/bash", "HOME": str(profile / "home"),
        "XDG_CONFIG_HOME": str(profile / "config"), "XDG_CACHE_HOME": str(profile / "cache"),
        "XDG_DATA_HOME": str(profile / "share"), "XDG_STATE_HOME": str(profile / "state"),
        **{k: str(profile / "tmp") for k in ("TMPDIR", "TEMP", "TMP")},
        "T3CODE_HOME": str(profile / "data"), "T3MED_WORKSPACE": str(profile / "workspace"),
        "T3CODE_DISABLE_AUTO_UPDATE": "1", "T3CODE_TELEMETRY_ENABLED": "false",
        "OTEL_SDK_DISABLED": "true", "DO_NOT_TRACK": "1", "T3CODE_HOST": "127.0.0.1",
        "T3CODE_LAN": "false", "T3CODE_TAILSCALE_SERVE": "false",
        "T3CODE_DESKTOP_APP_USER_MODEL_ID": APP_ID,
        "T3CODE_DESKTOP_LAUNCHER_PATH": str(root / "t3-med"),
        "T3MED_LINUX_PRIVATE": "1", "T3MED_LOOPBACK_ONLY": "1",
        "T3MED_BACKGROUND": "1" if background else "0",
    }


def inventory(root):
    result = {}
    for parent, dirs, files in root.walk(on_error=raise_error):
        for name in dirs + files:
            item = parent / name
            info = item.lstat()
            if info.st_uid != os.getuid() or info.st_mode & 0o7077:
                raise ValueError("Package must be private and owned by the current user.")
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Links and special files are forbidden in the package.")
            if item != root / PACKAGE:
                with item.open("rb") as stream:
                    result[str(item.relative_to(root))] = [
                        stat.S_IMODE(info.st_mode), hashlib.file_digest(stream, "sha256").hexdigest()
                    ]
    return result


def raise_error(error):
    raise error


def verify(root):
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Expected a private application directory (0700).")
    actual = inventory(root)
    release = json.loads((root / PACKAGE).read_bytes())
    if release["files"] != actual or release["id"] != APP_ID:
        raise ValueError("Package contents changed. Use a fresh verified package.")
    if (root / ENTRY).read_text() != desktop_entry(str(root), release["profile"]):
        raise ValueError("Package moved. Prepare a new application directory at its final path.")
    meta = json.loads((root / APP / "package.json").read_bytes())
    if (meta["name"], meta["productName"], meta["main"], meta["version"]) != (
            "t3med", "T3 Med", MAIN, release["version"]):
        raise ValueError("Unexpected package identity, entry point or version.")
    check_client((root / APP / CLIENT).read_text(encoding="utf-8"))
    check_desktop(file.read_bytes() for file in (root / APP / MAIN).parent.glob("*.cjs"))
    return release
