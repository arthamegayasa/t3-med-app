#!/usr/bin/python3 -I
"""Offline T3 Med recovery for Linux. Runs independently of Electron and its backend."""

import argparse
import base64
from contextlib import closing, contextmanager
import ctypes
from datetime import datetime, timezone
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import warnings
import zipfile

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

MAGIC = b"T3MED\x01"
BLOCK = 1024 * 1024
DATA = Path("data/userdata")
MED, CHAT = "t3med.sqlite", "statev2.sqlite"
# Use an allowlist. Provider environments, connection settings and custom commands can
# contain credentials even when their field names give no hint.
SETTINGS = {
    "settings.json": """
        defaultAppearance defaultAppearanceSetAt defaultTheme defaultThemeSetAt
        defaultModelSelection fallbackModelSelection favorites providerModelPreferences
        textGenerationModelSelection responseStreamingMode defaultSidebarRowLayout
        defaultSidebarRowLayoutSetAt promptSuggestionsEnabled threadGroupsEnabled
        snoozePresets sidebarAutoSettleAfterDays compactIdleThreads
    """.split(),
    "client-settings.json": """
        notificationMode inAppNotificationsEnabled chatWidth htmlPreviewWidth
        effortDisplay appearanceContrast panelAnimationDurationMs confirmQuit
        confirmThreadArchive confirmThreadDelete confirmThreadUnpin fontSizeInterface
        fontSizePrompt fontSizeCode fontSizeTerminal fontFamilyCode fontFamilyComposer
        fontFamilySans fontFamilyTerminal fontSmoothing persistComposerContextStrip
        sharedPanelWidth favorites providerModelPreferences composerRichTextEnabled
        sendShortcut followUpBehavior sideThreadOpenTarget proactivePanelsEnabled
        showSkillsInSlashMenu boringSidebarEnabled boringSidebarMultilineRows
        threadPopoutWindowsEnabled toolCallVisibility openThreadsAtLastUserMessage
        screenReaderAnnouncements screenReaderWindowTitle threadDetailsUsageEnabled
        threadDetailsItems threadDetailsOrder sidebarRowLayout sidebarRowLayoutSetAt
        sidebarWorkingShelfEnabled sidebarThreadGroupTint sidebarProjectGroupingMode
        sidebarProjectSortOrder sidebarThreadSortOrder timestampFormat language
        wordWrap mathRenderingEnabled speechLanguage speechTranslateToEnglish
    """.split(),
    "desktop-settings.json": ("mainWindowBounds", "mainWindowMaximized"),
    "keybindings.json": ("key", "command", "when"),
}
SENSITIVE_KEY = re.compile("password|credential|auth|token|secret|api.?key|header|env$|cookie", re.I)
CHAT_TABLES = {
    "effect_sql_migrations", "orchestration_events", "orchestration_command_receipts",
    "orchestration_v2_events", "orchestration_v2_command_receipts",
    "orchestration_v2_legacy_imports", "orchestration_v2_turn_item_positions",
    "projection_projects", "projection_threads", "projection_thread_messages",
}



class RecoveryError(Exception):
    """Only static, non-identifying text from these errors reaches the UI."""


def path(value):
    candidate = Path(value).expanduser().absolute()
    if candidate.resolve() != candidate:
        raise RecoveryError("Use a direct path without links or parent traversal.")
    return candidate


def regular(file):
    if not file.is_file() or file.is_symlink() or file.stat().st_nlink != 1:
        raise RecoveryError("Expected a regular file without links.")
    return file


def separate(profile, target):
    if target.is_relative_to(profile) or profile.is_relative_to(target):
        raise RecoveryError("Choose a separate location outside the profile.")


LINUX_PROFILE = ".t3med-linux.json"


def boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def linux_state(profile):
    marker = path(profile / LINUX_PROFILE)
    if not marker.exists():
        return None
    state = json.loads(regular(marker).read_bytes())
    if not isinstance(state, dict) or state.get("app") != "com.arthamegayasa.t3med":
        raise RecoveryError("Unrecognized T3 Med profile.")
    return state


@contextmanager
def locked(profile):
    import fcntl

    fd = os.open(profile, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RecoveryError("Use a private profile directory owned by your account (mode 700).")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RecoveryError("Quit T3 Med and its background server first.") from None
        # A killed supervisor cannot prove orphaned backend writers have exited.
        state = linux_state(profile)
        if state and state.get("activeBoot") == boot_id():
            raise RecoveryError("Unclean supervisor exit. Restart Linux before opening this profile.")
        yield fd
    finally:
        os.close(fd)


def sync(file):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(source, destination):
    if source.is_dir():
        for root, _, files in source.walk(top_down=False):
            for name in files:
                sync(root / name)
            sync(root)
    # Linux renameat2(RENAME_NOREPLACE) protects even an empty directory created mid-restore.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(source), -100, os.fsencode(destination), 1):
        raise OSError(ctypes.get_errno(), "Cannot publish recovery output")
    sync(destination.parent)


def key(password, salt):
    return Argon2id(salt=salt, length=32, iterations=3, lanes=4, memory_cost=65536).derive(password)


def encrypt(source, output, password):
    salt, nonce = os.urandom(16), os.urandom(12)
    header = MAGIC + salt + nonce
    enc = Cipher(algorithms.AES(key(password, salt)), modes.GCM(nonce)).encryptor()
    enc.authenticate_additional_data(header)
    output.write(header)
    source.seek(0)
    while chunk := source.read(BLOCK):
        output.write(enc.update(chunk))
    output.write(enc.finalize())
    output.write(enc.tag)
    output.flush()
    os.fsync(output.fileno())


def decrypt(source, output, password):
    header = source.read(len(MAGIC) + 28)
    remaining = os.fstat(source.fileno()).st_size - len(header) - 16
    if not header.startswith(MAGIC) or remaining <= 0:
        raise RecoveryError("Incomplete or unsupported T3 Med backup.")
    salt, nonce = header[-28:-12], header[-12:]
    dec = Cipher(algorithms.AES(key(password, salt)), modes.GCM(nonce)).decryptor()
    dec.authenticate_additional_data(header)
    while remaining:
        chunk = source.read(min(remaining, BLOCK))
        if not chunk:
            raise InvalidTag
        output.write(dec.update(chunk))
        remaining -= len(chunk)
    output.write(dec.finalize_with_tag(source.read(16)))
    output.seek(0)


def check_database(db, name):
    expected = "patients" if name == MED else "orchestration_events"
    exists = db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (expected,))
    if not exists.fetchone() or db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise RecoveryError("Database validation failed. Keep the original and use another copy.")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise RecoveryError("Database links are incomplete. Keep the original and investigate.")

    if name == MED:
        check_documents(db)


def check_documents(db):
    failure = "Document integrity check failed. Keep the original and investigate."
    names = tables(db)
    required = {"med_documents", "med_document_files"}
    if not required.issubset(names):
        # A store from before migration 010 has neither table.
        migrated = "t3med_migrations" in names and db.execute(
            "SELECT 1 FROM t3med_migrations WHERE migration_id >= 10 LIMIT 1"
        ).fetchone()
        if required & names or migrated:
            raise RecoveryError(failure)
        return

    for note, version, count in db.execute("SELECT note_id, source_version, file_count FROM med_documents"):
        manifest = []
        pages = db.execute("""
            SELECT rowid, position, media_type, sha256, typeof(original)
            FROM med_document_files WHERE note_id = ? ORDER BY position
        """, (note,))
        for row, position, media_type, expected, kind in pages:
            if position != len(manifest) or kind != "blob":
                raise RecoveryError(failure)
            digest = hashlib.sha256()
            with db.blobopen("med_document_files", "original", row, readonly=True) as original:
                if not len(original):
                    raise RecoveryError(failure)
                while chunk := original.read(BLOCK):
                    digest.update(chunk)
            if digest.hexdigest() != expected:
                raise RecoveryError(failure)
            manifest.append((media_type, expected))

        # Match DocumentStore.sourceVersion's ordered UTF-8 JSON tuples, without whitespace.
        encoded = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if not manifest or len(manifest) != count or hashlib.sha256(encoded).hexdigest() != version:
            raise RecoveryError(failure)


def portable_settings(name, document):
    def clean(value):
        if isinstance(value, list):
            return [clean(item) for item in value]
        if isinstance(value, dict):
            return {k: clean(v) for k, v in value.items() if not SENSITIVE_KEY.search(k)}
        return value

    def select(data):
        if not isinstance(data, dict):
            raise RecoveryError("Cannot read a settings file.")
        return {k: clean(v) for k, v in data.items() if k in SETTINGS[name]}

    return [select(item) for item in document] if name == "keybindings.json" else select(document)


def tables(db):
    return {row[1] for row in db.execute("PRAGMA main.table_list")
            if row[2] == "table" and not row[1].startswith("sqlite_")}


def quote(name):
    if not re.fullmatch(r"[a-zA-Z0-9_]+", name):
        raise RecoveryError("Unexpected database schema.")
    return '"' + name + '"'


def portable_table(database, name):
    if SENSITIVE_KEY.search(name) or "session" in name:
        return False
    return database == MED or name in CHAT_TABLES or name.startswith("orchestration_v2_projection_")


def relocate(db, previous, destination=None):
    if "projection_projects" not in tables(db):
        return []
    fields = {col[1] for col in db.execute("PRAGMA table_info(projection_projects)")}
    paths = []
    projects = db.execute("""
        SELECT project_id FROM projection_projects ORDER BY workspace_root = ? DESC, project_id
    """, (str(previous),)).fetchall()
    for index, (project,) in enumerate(projects):
        folder = "workspace" if index == 0 else f"workspace-{index}"
        paths.append(folder)
        target = folder if destination is None else str(destination / folder)
        db.execute("UPDATE projection_projects SET workspace_root = ?, scripts_json = '[]' WHERE project_id = ?",
                   (target, project))
    for field, value in (("tracked_folders_json", "[]"), ("auto_pull", 0), ("favicon_path", None),
                         ("project_icon_json", None)):
        if field in fields:
            db.execute(f"UPDATE projection_projects SET {field} = ?", (value,))
    # Replaying project events must not reactivate a script or the old workspace.
    db.execute("""
        UPDATE orchestration_events SET payload_json = json_replace(payload_json,
            '$.workspaceRoot', COALESCE((SELECT workspace_root FROM projection_projects
                WHERE project_id = orchestration_events.stream_id), ?),
            '$.scripts', json('[]'), '$.trackedFolders', json('[]'), '$.autoPull', json('false'),
            '$.faviconPath', NULL, '$.projectIcon', NULL)
        WHERE aggregate_kind = 'project'
    """, (str(destination / "workspace") if destination else "workspace",))
    return paths


def sanitize(db, name, workspace):
    names = tables(db)
    for table in names:
        if not portable_table(name, table):
            db.execute(f"DELETE FROM {quote(table)}")
    if name == CHAT:
        relocate(db, workspace)
        if "orchestration_v2_projection_provider_threads" in names:
            db.execute("""
                UPDATE orchestration_v2_projection_provider_threads SET provider_session_id = NULL,
                    status = 'closed', payload_json = json_replace(payload_json,
                    '$.providerSessionId', NULL, '$.nativeThreadRef', NULL,
                    '$.nativeConversationHeadRef', NULL, '$.nativeMetadata', NULL,
                    '$.pendingBackgroundTasks', json('[]'), '$.goal', NULL, '$.status', 'closed')
            """)
        if "projection_threads" in names:
            db.execute("UPDATE projection_threads SET worktree_path = NULL")
        if "orchestration_v2_projection_threads" in names:
            db.execute("""
                UPDATE orchestration_v2_projection_threads SET active_provider_thread_id = NULL,
                    payload_json = json_replace(payload_json, '$.guestShare', NULL,
                    '$.activeProviderThreadId', NULL, '$.worktreePath', NULL)
            """)


def snapshot(store, folder):
    for name in (MED, CHAT):
        file = regular(store / name)
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = path(store / (name + suffix))
            if sidecar.exists():
                regular(sidecar)
        source = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)
        # An empty SQLite filename opens an automatically deleted temporary database.
        # Rebuilding into a new file omits credentials lingering on freed SQLite pages.
        with closing(source), closing(sqlite3.connect("")) as db:
            source.backup(db)
            db.execute("PRAGMA journal_mode=MEMORY")
            db.execute("PRAGMA trusted_schema=OFF")
            db.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_TRIGGER, False)
            check_database(db, name)
            with db:
                sanitize(db, name, store.parents[1] / "workspace")
            db.execute("VACUUM INTO ?", (str(folder / name),))
    for name in SETTINGS:
        file = path(store / name)
        if file.exists():
            data = portable_settings(name, json.loads(regular(file).read_bytes()))
            (folder / name).write_text(json.dumps(data), encoding="utf-8")
    attachments = path(store / "attachments")
    if attachments.exists():
        (folder / "attachments").mkdir()
        for file in attachments.iterdir():
            shutil.copyfile(regular(file), folder / "attachments" / file.name)


def retention(keep):
    if keep is not None and (type(keep) is not int or not 1 <= keep <= 3650):
        raise RecoveryError("Choose a number of backups to keep between 1 and 3650.")
    return keep


def prune(directory, series, published, keep):
    if keep is None:
        return
    pattern = re.compile(series + r"[0-9]{8}T[0-9]{12}Z-[0-9a-f]{12}\.t3med")
    older = sorted(file for file in directory.iterdir()
                   if file < published and pattern.fullmatch(file.name) and not file.is_symlink())
    for file in older[:max(0, len(older) + 1 - keep)]:
        regular(file).unlink()


def check_directory(profile, directory, create):
    separate(profile, directory)
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    elif not directory.is_dir():
        raise RecoveryError("Automatic backup directory unavailable. Check the mounted volume.")
    if directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o022:
        raise RecoveryError("Use a backup directory writable only by your account.")


def backup(profile, directory, password, keep=None, automatic=False):
    retention(keep)
    check_directory(profile, directory, create=not automatic)
    owner = hashlib.sha256(os.fsencode(profile)).hexdigest()[:16]
    series = f"t3med-{owner}-{'auto' if automatic else 'manual'}-"
    date = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    archive = directory / f"{series}{date}-{secrets.token_hex(6)}.t3med"
    with tempfile.TemporaryDirectory(dir=directory, prefix=".t3med-") as staging:
        pending = Path(staging) / "archive.partial"
        with tempfile.TemporaryDirectory(dir=profile, prefix=".t3med-snapshot-") as tmp:
            folder = Path(tmp)
            snapshot(path(profile / DATA), folder)
            with tempfile.TemporaryFile(dir=profile) as raw:
                with zipfile.ZipFile(raw, "w") as bundle:
                    for file in folder.rglob("*"):
                        if file.is_file():
                            bundle.write(file, file.relative_to(folder))
                with pending.open("xb") as out:
                    encrypt(raw, out, password)
        restore(profile, pending, None, password)
        publish(pending, archive)
        try:
            prune(directory, series, archive, keep)
        except OSError:
            raise RecoveryError("Backup verified and saved. Could not remove older copies.") from None
    return archive


def restore(profile, archive, destination, password):
    if destination is not None:
        separate(profile, destination)
        if destination.exists():
            raise RecoveryError("Choose a new profile name. Existing folders are never replaced.")
    parent = destination.parent if destination else profile.parent
    with tempfile.TemporaryDirectory(dir=parent, prefix=".t3med-restore-") as tmp:
        stage = Path(tmp)
        folder = stage / DATA
        folder.mkdir(parents=True)
        with regular(archive).open("rb") as source, tempfile.TemporaryFile(dir=stage) as raw:
            decrypt(source, raw, password)
            with zipfile.ZipFile(raw) as bundle:
                for member in bundle.infolist():
                    if member.compress_type != zipfile.ZIP_STORED or member.file_size != member.compress_size:
                        raise RecoveryError("Unsupported backup entry.")
                    name = member.filename
                    if name not in (MED, CHAT, *SETTINGS):
                        if name != "attachments/" + Path(name).name:
                            raise RecoveryError("Unexpected backup entry.")
                        (folder / "attachments").mkdir(exist_ok=True)
                    with bundle.open(member) as src, (folder / name).open("xb") as out:
                        shutil.copyfileobj(src, out, BLOCK)
        for name in (MED, CHAT):
            with closing(sqlite3.connect(regular(folder / name))) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                check_database(db, name)
                if destination and name == CHAT:
                    with db:
                        for workspace in relocate(db, "workspace", destination):
                            (stage / workspace).mkdir()
        if destination:
            (stage / "workspace").mkdir(exist_ok=True)
            write_config(stage / LINUX_PROFILE, {"app": "com.arthamegayasa.t3med", "release": None})
            publish(stage, destination)


def export_table(db, name, file):
    rows = db.execute(f"SELECT * FROM {quote(name)}")
    columns = [col[0] for col in rows.description]
    count = 0
    with file.open("x", encoding="utf-8") as output:
        for row in rows:
            record = dict(zip(columns, row))
            for field, value in record.items():
                if isinstance(value, bytes):
                    record[field] = {"base64": base64.b64encode(value).decode("ascii")}
                elif field.endswith("_json") and isinstance(value, str):
                    record[field] = json.loads(value)
            output.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            count += 1
    return {"columns": columns, "rows": count}


def export(profile, destination):
    separate(profile, destination)
    if destination.exists():
        raise RecoveryError("Export requires a new directory.")
    with tempfile.TemporaryDirectory(dir=profile) as tmp, \
            tempfile.TemporaryDirectory(dir=destination.parent, prefix=".t3med-export-") as pending:
        folder, stage = Path(tmp), Path(pending)
        snapshot(path(profile / DATA), folder)
        manifest = {"schema": "t3med.export/1", "createdAt": datetime.now(timezone.utc).isoformat(),
                    "tables": {}}
        for subdir in ("clinical", "chat", "settings"):
            (stage / subdir).mkdir()
        with closing(sqlite3.connect(folder / MED)) as db:
            for table in sorted(tables(db)):
                if portable_table(MED, table) and table != "t3med_migrations":
                    name = f"clinical/{table}.jsonl"
                    manifest["tables"][name] = export_table(db, table, stage / name)
        with closing(sqlite3.connect(folder / CHAT)) as db:
            for group in ("threads", "messages"):
                table = "orchestration_v2_projection_" + group
                if table in tables(db):
                    name = f"chat/{group}.jsonl"
                    manifest["tables"][name] = export_table(db, table, stage / name)
        for name in SETTINGS:
            if (folder / name).exists():
                shutil.copyfile(folder / name, stage / "settings" / name)
        if (folder / "attachments").exists():
            shutil.copytree(folder / "attachments", stage / "attachments")
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        publish(stage, destination)


def secret_tool(profile, operation, value=b""):
    args = ["/usr/bin/secret-tool", operation]
    if operation == "store":
        args.append("--label=T3 Med automatic backup")
    args.extend(["application", "t3-med", "purpose", "automatic-backup",
                 "profile", hashlib.sha256(os.fsencode(profile)).hexdigest()])
    try:
        result = subprocess.run(args, input=value, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=30, check=True)
    except (OSError, subprocess.SubprocessError):
        raise RecoveryError("Keyring unavailable. Use manual encrypted backup or unlock Secret Service and retry.") from None
    return result.stdout


def write_config(file, data):
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as tmp:
        partial = Path(tmp.name)
        try:
            tmp.write(json.dumps(data).encode())
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(partial, file)
            sync(file.parent)
        finally:
            partial.unlink(missing_ok=True)


def automatic_backup(args, profile, supplied=None):
    file = path(profile / ".t3med-recovery.json")
    config = None
    if file.exists():
        config = json.loads(regular(file).read_bytes())
        if not isinstance(config, dict) or type(config.get("enabled")) is not bool:
            raise RecoveryError("Automatic backup settings are invalid.")
    enabled = config is not None and config["enabled"]
    if args.command == "status":
        if enabled:
            return f"Automatic backup on exit is on. Keep {retention(config['keep'])} copies."
        return "Manual encrypted backup mode. Automatic backup on exit is off."
    if args.command == "disable":
        if config is not None:
            write_config(file, {"enabled": False})
            secret_tool(profile, "clear")
            file.unlink()
            sync(profile)
        return "Automatic backup disabled."
    if args.command == "enable":
        if enabled:
            raise RecoveryError("Disable automatic backup before changing its settings.")
        directory = path(args.directory)
        check_directory(profile, directory, create=True)
        settings = {"enabled": True, "directory": str(directory), "keep": retention(args.keep)}
        password = passphrase(args, supplied)
        secret_tool(profile, "store", password)
        try:
            if secret_tool(profile, "lookup") != password:
                raise RecoveryError("Could not confirm the keyring entry.")
            write_config(file, settings)
        except (Exception, KeyboardInterrupt):
            secret_tool(profile, "clear")
            raise
        return "Automatic backup enabled for the next full exit."
    if enabled:
        password = validate_password(secret_tool(profile, "lookup"))
        backup(profile, path(config["directory"]), password, config["keep"], automatic=True)
        return "Automatic backup saved and verified."
    return ""


def validate_password(value):
    if len(value) > 4096 or len(value.decode().strip()) < 12 or b"\n" in value:
        raise RecoveryError("Use a passphrase of at least 12 characters.")
    return value


def new_profile_lock(first, repeated):
    """Use the same vetted KDF parameters as offline recovery, with an independent salt."""
    if not secrets.compare_digest(validate_password(first), repeated):
        raise RecoveryError("Profile passphrases do not match.")
    salt = secrets.token_bytes(16)
    return {"format": "argon2id-v1", "salt": salt.hex(), "verifier": key(first, salt).hex()}


def prompt_profile(label="Unlock T3 Med profile"):
    if not sys.stdin.isatty():
        raise RecoveryError("Enter the profile passphrase in a private terminal.")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            return getpass.getpass(label + ": ").encode()
        except (getpass.GetPassWarning, EOFError, KeyboardInterrupt):
            raise RecoveryError("Profile passphrase entry cancelled or unavailable.") from None


def unlock_profile(state, supplied=None):
    if state is None or "profileLock" not in state:
        return
    lock = state["profileLock"]
    if not (isinstance(lock, dict) and lock.get("format") == "argon2id-v1"
            and isinstance(lock.get("salt"), str) and re.fullmatch(r"[a-f0-9]{32}", lock["salt"])
            and isinstance(lock.get("verifier"), str) and re.fullmatch(r"[a-f0-9]{64}", lock["verifier"])):
        raise RecoveryError("Invalid profile lock. Use a verified backup in a new location.")
    password = prompt_profile() if supplied is None else supplied
    derived = key(validate_password(password), bytes.fromhex(lock["salt"]))
    if not secrets.compare_digest(derived, bytes.fromhex(lock["verifier"])):
        raise RecoveryError("Profile unlock failed.")


def passphrase(args, supplied):
    if supplied is not None:
        return validate_password(supplied)
    if args.passphrase_fd is not None:
        if not stat.S_ISFIFO(os.fstat(args.passphrase_fd).st_mode):
            raise RecoveryError("Supply the passphrase over a private pipe.")
        with os.fdopen(os.dup(args.passphrase_fd), "rb") as stream:
            value = stream.readline(4097).rstrip(b"\n")
    else:
        if not sys.stdin.isatty():
            raise RecoveryError("Enter the passphrase in a terminal or use a protected pipe.")
        value = getpass.getpass("Backup passphrase: ").encode()
        if args.command in ("backup", "enable") and value != getpass.getpass("Repeat passphrase: ").encode():
            raise RecoveryError("Passphrases do not match.")
    return validate_password(value)


def run(args, supplied, profile_secret=None):
    profile = path(args.profile)
    if args.command in ("restore", "verify"):
        target = path(args.destination) if args.command == "restore" else None
        restore(profile, path(args.archive), target, passphrase(args, supplied))
        return "Restored into a new profile." if target else "Backup verified."
    if args.command == "status":
        state = linux_state(profile)
        warning = " Last exit backup failed. Make a manual encrypted backup." if state and state.get("backupFailed") else ""
        return automatic_backup(args, profile) + warning
    with locked(profile):
        unlock_profile(linux_state(profile), profile_secret)
        if args.command == "export":
            if not args.plaintext:
                raise RecoveryError("Export is unencrypted. Use --plaintext on a private volume.")
            export(profile, path(args.destination))
            return "Private, unencrypted export created."
        if args.command == "backup":
            archive = backup(profile, path(args.directory), passphrase(args, supplied), args.keep)
            state = linux_state(profile)
            if state and state.get("backupFailed"):
                write_config(profile / LINUX_PROFILE, {**state, "backupFailed": False})
            return f"Backup verified and saved. {archive.name}"
        return automatic_backup(args, profile, supplied)


def execute(args, supplied=None, profile_secret=None):
    try:
        return True, run(args, supplied, profile_secret)
    except RecoveryError as error:
        return False, str(error)
    except InvalidTag:
        return False, "Incorrect passphrase or damaged backup."
    except (OSError, ValueError, sqlite3.Error, zipfile.BadZipFile, KeyError, TypeError, KeyboardInterrupt):
        return False, "Operation stopped. Check the source, destination, permissions and free space."


def gui_profile_prompt(profile, command):
    """None blocks profile actions, without preventing recovery from a separate archive."""
    if command in ("verify", "restore"):
        return False
    try:
        return "profileLock" in (linux_state(profile) or {})
    except (RecoveryError, OSError, ValueError):
        return None


def gui(profile):
    import threading

    try:
        import gi
        gi.require_version("Gtk", "4.0")
        from gi.repository import GLib, Gtk
    except (ImportError, ValueError):
        raise RecoveryError("Install GTK 4 and Python GObject, or use the terminal commands.") from None
    if not Gtk.init_check():
        raise RecoveryError("Open Recovery from a Linux desktop session.")

    actions = {
        "backup": ("Back up now", "Save an encrypted copy. Keep the passphrase separately."),
        "verify": ("Verify a backup", "Test the passphrase, archive and databases without restoring."),
        "restore": ("Restore a backup", "Restores into a new folder without a profile lock. Set a new lock before opening it."),
        "export": ("Export readable records", "Save JSON Lines, settings and attachments on a private encrypted volume."),
        "enable": ("Enable backup on exit", "Store this passphrase in your desktop keyring. Keep a separate copy for recovery."),
        "disable": ("Disable backup on exit", "Remove the passphrase from the keyring. Existing archives stay on disk."),
    }
    loop = GLib.MainLoop()
    window = Gtk.Window(title="T3 Med Recovery", default_width=540)
    scroll = Gtk.ScrolledWindow(propagate_natural_height=True, max_content_height=680)
    window.set_child(scroll)
    panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=20,
                    margin_start=24, margin_end=24, margin_bottom=20)
    scroll.set_child(panel)

    def add(widget, name=None):
        if name:
            widget.set_name("recovery-" + name)
        panel.append(widget)
        return widget

    add(Gtk.Label(label="Backup and recovery", css_classes=["title-2"], xalign=0))
    add(Gtk.Label(label="Quit T3 Med and its background server before making a copy.", wrap=True, xalign=0))
    status = add(Gtk.Label(css_classes=["dim-label"], xalign=0, wrap=True))
    action = add(Gtk.DropDown.new_from_strings([title for title, _ in actions.values()]), "action")
    help_text = add(Gtk.Label(wrap=True, xalign=0))

    def default_name():
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        return f"T3-Med-{command}-{stamp}"

    def choose(_, entry, is_file):
        dialog = Gtk.FileDialog(title="Choose a backup" if is_file else "Choose a folder")

        def selected(dialog, result):
            try:
                chosen = (dialog.open_finish(result) if is_file
                          else dialog.select_folder_finish(result)).get_path()
            except GLib.Error:
                return
            if chosen:
                target = Path(chosen)
                if not is_file and command in ("restore", "export"):
                    target /= default_name()
                entry.set_text(str(target))

        (dialog.open if is_file else dialog.select_folder)(window, None, selected)

    def field(name, title, is_file=False, password=False):
        group = add(Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4))
        label = Gtk.Label(label=title, xalign=0)
        group.append(label)
        row = Gtk.Box(spacing=6)
        group.append(row)
        entry = Gtk.PasswordEntry(show_peek_icon=True) if password else Gtk.Entry()
        entry.set_name("recovery-" + name)
        entry.set_hexpand(True)
        label.set_mnemonic_widget(entry)
        row.append(entry)
        if not password:
            browse = Gtk.Button(label="Browse…")
            browse.connect("clicked", choose, entry, is_file)
            row.append(browse)
        return group, label, entry

    archive_row, _, archive = field("archive", "Backup file", is_file=True)
    folder_row, folder_label, folder = field("folder", "Backup folder")
    pass_row, _, password = field("password", "Passphrase (at least 12 characters)", password=True)
    confirm_row, _, confirm = field("confirm", "Repeat passphrase", password=True)
    unlock_row, _, unlock = field("unlock", "Current profile passphrase", password=True)
    limit = add(Gtk.Box(spacing=8))
    prune = Gtk.CheckButton(label="Limit older copies in this folder")
    count = Gtk.SpinButton.new_with_range(1, 3650, 1)
    count.set_value(7)
    limit.append(prune)
    limit.append(Gtk.Label(label="Keep"))
    limit.append(count)
    prune.connect("toggled", lambda checkbox: count.set_sensitive(checkbox.get_active()))
    consent = add(Gtk.CheckButton(label="I understand the export contains unencrypted patient data."))
    result = add(Gtk.Label(xalign=0, wrap=True, selectable=True), "result")
    submit = add(Gtk.Button(css_classes=["suggested-action"]), "submit")
    command = "backup"

    def refresh_status():
        active = argparse.Namespace(profile=profile, command="status")
        status.set_text(execute(active)[1])

    def selected(*_):
        nonlocal command
        command = list(actions)[action.get_selected()]
        title, detail = actions[command]
        copying = command in ("backup", "enable")
        help_text.set_text(detail)
        submit.set_label(title)
        archive_row.set_visible(command in ("restore", "verify"))
        folder_row.set_visible(command not in ("verify", "disable"))
        folder_label.set_text("Backup folder" if copying else "New folder name")
        folder.set_text(str(profile.parent / ("T3-Med-Backups" if copying else default_name())))
        pass_row.set_visible(command not in ("export", "disable"))
        confirm_row.set_visible(copying)
        prompt = gui_profile_prompt(profile, command)
        unlock_row.set_visible(prompt is True)
        submit.set_sensitive(prompt is not None)
        if prompt is None:
            help_text.set_text("Cannot read the profile. Verify a backup or restore it to a new folder.")
        unlock.set_text("")
        password.set_text("")
        confirm.set_text("")
        limit.set_visible(copying)
        prune.set_active(command == "enable")
        prune.set_sensitive(command != "enable")
        count.set_sensitive(prune.get_active())
        consent.set_active(False)
        consent.set_visible(command == "export")
        result.set_text("")

    def completed(success, message):
        panel.set_sensitive(True)
        submit.set_label(actions[command][0])
        (result.remove_css_class if success else result.add_css_class)("error")
        result.set_text(message)
        refresh_status()
        return False

    def start(_):
        supplied = password.get_text().encode()
        if confirm_row.is_visible() and supplied != confirm.get_text().encode():
            return completed(False, "Passphrases do not match.")
        if folder_row.is_visible() and not folder.get_text().strip():
            return completed(False, "Choose a folder first.")
        if archive_row.is_visible() and not archive.get_text().strip():
            return completed(False, "Choose a backup file first.")
        args = argparse.Namespace(profile=profile, command=command, archive=archive.get_text(),
                                  directory=folder.get_text(), destination=folder.get_text(),
                                  keep=count.get_value_as_int() if prune.get_active() else None,
                                  plaintext=consent.get_active())
        profile_secret = unlock.get_text().encode()
        unlock.set_text("")
        password.set_text("")
        confirm.set_text("")
        panel.set_sensitive(False)
        submit.set_label("Working…")
        result.set_text("")

        def worker():
            GLib.idle_add(completed, *execute(args, supplied, profile_secret))

        threading.Thread(target=worker).start()

    def close(_):
        if not panel.get_sensitive():
            return True
        loop.quit()
        return False

    refresh_status()
    selected()
    action.connect("notify::selected", selected)
    submit.connect("clicked", start)
    window.connect("close-request", close)
    window.present()
    loop.run()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--passphrase-fd", type=int, help="Read from a private pipe.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("gui", help="Open the local recovery window.")
    save = commands.add_parser("backup")
    save.add_argument("directory")
    save.add_argument("--keep", type=int, help="Keep this many manual backups. Default: keep all.")
    commands.add_parser("verify").add_argument("archive")
    auto = commands.add_parser("enable", help="Save the passphrase in the desktop keyring.")
    auto.add_argument("directory")
    auto.add_argument("--keep", default=7, type=int, help="Number of automatic backups to keep.")
    commands.add_parser("disable", help="Disable automatic backup and clear the keyring entry.")
    commands.add_parser("on-close", help="Called only by the launcher after the server exits.")
    commands.add_parser("status", help="Show automatic backup status.")
    plain = commands.add_parser("export", help="Unencrypted records in JSON Lines format.")
    plain.add_argument("destination")
    plain.add_argument("--plaintext", action="store_true", help="Acknowledge the privacy risk.")
    load = commands.add_parser("restore")
    load.add_argument("archive")
    load.add_argument("destination")
    args = parser.parse_args()
    if args.command == "gui":
        try:
            gui(path(args.profile))
            return 0
        except RecoveryError as error:
            print(error, file=sys.stderr)
            return 1
    success, message = execute(args)
    if message:
        print(message, file=sys.stdout if success else sys.stderr)
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
