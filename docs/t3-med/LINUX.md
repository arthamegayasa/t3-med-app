# Private Linux application directory

Synthetic validation only. No installation, autostart registration, public access, real profile migration or clinical readiness is implied. Keep the Alpha checkout and all active installations separate.

## Desktop integration

The launcher supervises one Electron process and its local backend. The packer checks four literal environment keys to catch stale desktop bundles. A successful inventory check alone cannot prove runtime behavior.

- `T3MED_LINUX_PRIVATE=1` selects the production Med desktop ID, local patient route and launcher workspace. The desktop skips login shell discovery, CLI installation, OS protocol registration and direct relaunch. Quit fully and reopen with the launcher when a restart is needed.
- Private Linux implies `T3MED_LOOPBACK_ONLY=1`. Port probes and the desktop bootstrap on fd 3 use `127.0.0.1`. The exposure service ignores saved LAN and Serve settings, runtime attempts to enable them and extra advertised endpoints. The preload omits build-time connection configuration. The private server rejects remote grants, pairing, relays, unrestricted RPC and live provider operations. Do not attach a tunnel, reverse proxy or public interface.
- `T3MED_BACKGROUND=1` in private mode keeps the backend running on last-window close. The scoped stdin listener accepts only newline-delimited `show` and `quit`. These use normal window activation and shutdown. The default foreground session quits on last-window close.
- `T3MED_SESSION_LOCK=1` is set by the launcher for a profile with a passphrase. Foreground only. After 15 minutes without application input, suspend/resume or a supported session-lock signal, the desktop hides the windows and exits. Reopening requires authentication. Confirm the actual system session signals before relying on them. A desktop lock is still necessary.
- Use the profile supervisor through shutdown. It reaps adopted children and holds the profile lock until the whole process family has exited. The profile lock is independent of the archive passphrase. Neither feature encrypts the live SQLite files.
- The application controls do not create a network namespace. The synthetic Linux smoke tests run in a separate loopback-only namespace. Chromium may create short-lived UDP sockets for an [IPv6 route check](https://chromium.googlesource.com/chromium/src/+/HEAD/net/dns/host_resolver_manager.cc#1623). Distinguish a failed route lookup without a datagram from a listening endpoint. Check TCP, UDP, child processes and actual traffic during startup and shutdown. Do not infer zero network activity on a connected machine.

## Offline checks

Use a non-root Linux x64 desktop account, Python 3.12+, SQLite with FTS5, cryptography with Argon2id, and a private, executable scratch directory in the isolated checkout. Tests use only synthetic files and inert processes. From the repository root, set `TMPDIR` to the **existing** absolute scratch directory.

```bash
export TEMP="$TMPDIR" TMP="$TMPDIR" PYTHONDONTWRITEBYTECODE=1
python3 -I -B scripts/med/linux/test_linux.py -v
python3 -I -B scripts/med/linux/test_runtime.py -v
python3 -I -B scripts/med/recovery/test_profile_lock.py -v
python3 -I -B scripts/med/recovery/test_document_integrity.py -v
python3 -I -B scripts/med/recovery/test_recovery.py -v
python3 -B -m unittest discover -s scripts/med/recovery -p test_launcher.py -v
```

## Prepare a candidate after authorization

Use a trusted Linux production build with Node 26.15.1, the pnpm 12.26.0 lockfile installation, Electron 44.13.3, `apps/desktop/dist-electron` and `apps/server/dist/client`. Leave `VITE_T3MED_ALPHA`, development URLs and remote build configuration unset. Set `APP_VERSION=0.1.18` for the desktop, server, web and packer. The upstream tag is newer than the four checked-in application version fields. Do not edit those fields in the source or reuse Alpha output. The local packer never runs a build, installs dependencies or downloads components. It copies the Electron distribution without the default app, both compiled bundles, runtime dependencies selected by the upstream helpers, Med icons and offline tooling. Rust capture helpers, the standalone resource monitor, browser-secret import and system integration are outside this path.

Choose new sibling paths beneath a trusted private parent. Use simple absolute paths. The launcher and desktop entry refer to the final directory. Moving a release invalidates its entry. Keep incomplete directories out of use and choose a fresh destination on retry.

```bash
export APP_VERSION=0.1.18
python3 -I -B scripts/med/linux/package.py "$release" --profile "$profile"
"$release/t3-med" --verify
"$release/t3-med" --version
"$release/t3-med" --init
"$release/t3-med"
```

The inventory records file modes and SHA-256 hashes. This detects accidental changes, without authenticating a publisher. Pin the source independently. The release must be private, outside both the profile and build inputs. Check package self-containment from a directory without ancestor `node_modules` before trusting a smoke test. The runtime uses the platform sandbox. Do not disable it to work around launch failures.

The package includes `com.arthamegayasa.t3med.desktop`. After separate approval, register that file in the user's applications directory. For an unprotected test profile only, after separate approval for login startup, use the desktop session's own mechanism to invoke the same absolute launcher with `--background` once. Sway may require a session-specific startup entry. No system service, login entry, PATH modification or tunnel is created by these tools. Never invoke the inner executable directly.

## Operate and recover

- `--init` requires a nonexistent path. The launcher isolates HOME, XDG storage, temporary files, workspace and both databases. Live providers stay disabled for this build. Filesystem separation alone does not protect data against a process running as the same account.
- `--set-lock` prompts in a private terminal for an initial or replacement profile passphrase (12 or more characters). A replacement requires the old passphrase. Open a protected profile in a terminal or use the GTK unlock dialog. After restoring to a new profile, set a new lock before reopening it.
- On an unprotected test profile only, `--background` keeps the supervised session after the last window closes. Use `--show` or `--quit` from another terminal or the desktop actions. The process stays attached to its supervisor. The private FIFO carries requests only. Wait for the original process to finish before offline operations.
- The directory lock covers startup, Electron, adopted descendants and optional verified exit backup. A hung descendant can delay shutdown. An interrupted supervisor leaves a boot marker. Restart Linux before reusing that profile. Never erase a lock or marker to force entry.
- Use [encrypted recovery](RECOVERY.md). Manual mode is the default. GTK and Secret Service are optional. Check `--recovery status` after exit. A failed automatic backup leaves a warning until a successful backup. Preserve the passphrase separately. Restore into a fresh profile and use `--profile "$restored"` before any other options. An explicit profile keeps recovery usable if the release metadata or Electron is damaged.
- For an upgrade, quit completely. Prepare and verify a new, strictly newer stable release beside the old one. Run `"$new_release/t3-med" --profile "$profile" --upgrade "$dedicated_backup_dir"` in a terminal. It obtains the profile lock, prompts for a passphrase and verifies a fresh encrypted archive before atomically selecting the new release. Use a dedicated archive folder outside scheduled retention. First launch is separate. Update any authorized shortcuts only after the new version works. For rollback restore the pre-upgrade archive to a **new** path and open that path with the prior release. Never downgrade a migrated profile in place.
- For removal, quit and verify a separate restorable backup. Unregister only this release's desktop and optional login entries, then retire only its versioned application directory after authorization. Keep profiles, archives and recovery keys separate.

## Required Linux evidence

Verify native modules and the packaged server version without resolving checkout dependencies. Start via the desktop entry in an isolated Wayland session. Check the app ID, icon, empty unseeded profile, second launch refusal, synthetic persistence after restart, and actual listener ownership and loopback addresses. Exercise window close, show, full quit and contention during background writes. Confirm manual backup, wrong-key refusal, restore, upgrade and rollback with synthetic data. Test optional automatic backup separately with an authorized disposable keyring. A synthetic executable cannot establish Electron behavior or credential isolation.
