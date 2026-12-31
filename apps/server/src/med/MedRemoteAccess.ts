/**
 * T3 Med: remote access (docs/t3-med/REMOTE.md). The public address a tunnel answers at, kept as
 * `remote` in the desktop app's settings file, and the one-time link that pairs another
 * computer's browser. The server stays on loopback; nothing here listens anywhere.
 */
import {
  MED_DESKTOP_SETTINGS_FILE,
  MED_REMOTE_ADDRESS_RULE,
  MED_REMOTE_CLIENT_SCOPES,
  MedRefusedError,
  type MedRemoteAccess as MedRemoteAccessState,
  type MedRemotePairingLink,
  type MedRemoteSetting,
  medRemotePairingUrl,
  normalizeMedRemoteAddress,
  parseMedDesktopSettings,
  parseMedRemoteSetting,
} from "@t3tools/contracts/med";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { privateDesktop } from "./privateDesktop.ts";

const MED_UNREADABLE_SETTINGS = `The address was not saved: ${MED_DESKTOP_SETTINGS_FILE} in T3 Med's data folder is not valid JSON. Correct that file, or delete it, then save the address again.`;

export class MedRemoteSettingsFileError extends Schema.TaggedError<MedRemoteSettingsFileError>()(
  "MedRemoteSettingsFileError",
  { step: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `T3 Med could not ${this.step} its remote access setting.`;
  }
}

export class MedRemoteAccess extends Context.Service<
  MedRemoteAccess,
  {
    readonly read: Effect.Effect<MedRemoteAccessState, MedRemoteSettingsFileError>;
    /**
     * Sets the public address. With null, turns remote access off: every session paired through
     * a remote link ends, every unused link is void, and the address is taken out.
     */
    readonly setAddress: (
      address: string | null,
    ) => Effect.Effect<
      MedRemoteAccessState,
      MedRefusedError | MedRemoteSettingsFileError | EnvironmentAuth.ServerAuthInternalError
    >;
    readonly createPairingLink: Effect.Effect<
      MedRemotePairingLink,
      MedRefusedError | MedRemoteSettingsFileError | EnvironmentAuth.ServerAuthInternalError
    >;
  }
>()("t3/med/MedRemoteAccess") {}

// Indented, so the doctor's helper can read and edit the file by hand.
const settingsText = (settings: Record<string, unknown>): string =>
  `${JSON.stringify(settings, null, 2)}\n`;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const localOnly = yield* privateDesktop;
  const disabled = () =>
    new MedRefusedError({ reason: "Remote access is disabled for this private desktop." });
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = path.join(config.stateDir, MED_DESKTOP_SETTINGS_FILE);

  // Only the step is logged: the file holds a folder path and the doctor's own hostname.
  const failFile = (step: "read" | "write") => (cause: unknown) =>
    Effect.logError("T3 Med remote access setting failed", { step }).pipe(
      Effect.andThen(Effect.fail(new MedRemoteSettingsFileError({ step, cause }))),
    );

  /** The file's text, or undefined while there is no file. */
  const readText = fs.readFileString(settingsPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : failFile("read")(error),
    }),
  );

  // Beside the file, then moved onto it: a write that stops halfway leaves the old file whole.
  const temporaryPath = `${settingsPath}.tmp`;
  const writeText = (text: string) =>
    fs.makeDirectory(config.stateDir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(temporaryPath, text)),
      Effect.andThen(fs.rename(temporaryPath, settingsPath)),
      Effect.onError(() => Effect.ignore(fs.remove(temporaryPath, { force: true }))),
      Effect.catchTags({ PlatformError: failFile("write") }),
    );

  const describe = (remote: MedRemoteSetting): MedRemoteAccessState => ({
    address: localOnly ? null : remote.address,
    port: config.port,
    keptPort: localOnly || remote.address === null ? null : remote.port,
  });

  const read: MedRemoteAccess["Service"]["read"] = readText.pipe(
    Effect.map((text) => describe(parseMedRemoteSetting(text ?? ""))),
    Effect.withSpan("MedRemoteAccess.read"),
  );

  // Runs under the public setAddress span and the shared Med lock.
  const updateAddress = Effect.fnUntraced(function* (
    input: string | null,
    revoke: Effect.Effect<void, EnvironmentAuth.ServerAuthInternalError>,
  ) {
    if (localOnly && input !== null) return yield* disabled();
    const address = input === null ? null : normalizeMedRemoteAddress(input);
    if (address === undefined) {
      return yield* new MedRefusedError({ reason: MED_REMOTE_ADDRESS_RULE });
    }
    // Before the file: a failure here leaves remote access visibly on, to be turned off again.
    if (address === null) yield* revoke;
    const text = yield* readText;
    const settings = text === undefined ? {} : parseMedDesktopSettings(text);
    if (settings === undefined) {
      // Nothing is set in a file that cannot be read, so turning off has nothing to take out.
      if (address === null) return describe({ address: null, port: null });
      // Writing would drop whatever else the file holds, the workspace folder among it.
      return yield* new MedRefusedError({ reason: MED_UNREADABLE_SETTINGS });
    }
    const previous = parseMedRemoteSetting(text ?? "");
    if (address !== null && address !== previous.address) yield* revoke;
    const { remote: _previous, ...rest } = settings;
    // A port once kept stays kept, through turning off and through a start that fell back to
    // another: the tunnel points at it. Only the desktop app picks a port at each start, so
    // only under it is this server's port one to keep.
    const port =
      previous.port ?? (address !== null && config.mode === "desktop" ? config.port : null);
    const remote = {
      ...(address === null ? {} : { address }),
      ...(port === null ? {} : { port }),
    };
    const kept = address !== null || port !== null;
    if (kept || "remote" in settings) {
      yield* writeText(settingsText(kept ? { ...rest, remote } : rest));
    }
    return describe({ address, port });
  });

  const createPairingLink = serverAuth
    .withMedRemoteLock(({ issue }) =>
      Effect.gen(function* () {
        if (localOnly) return yield* disabled();
        const { address } = parseMedRemoteSetting((yield* readText) ?? "");
        if (address === null) {
          return yield* new MedRefusedError({
            reason: "Set the public address before making a link.",
          });
        }
        const issued = yield* issue.pipe(
          Effect.catchTags({
            ServerAuthInvalidCredentialError: () =>
              Effect.fail(
                new MedRefusedError({ reason: "Cannot create a link for this session." }),
              ),
            ManagedPolicyRefusedError: (error) =>
              Effect.fail(new MedRefusedError({ reason: error.message })),
          }),
        );
        return {
          id: issued.id,
          url: medRemotePairingUrl(address, issued.credential),
          expiresAt: issued.expiresAt,
          scopes: [...MED_REMOTE_CLIENT_SCOPES],
        };
      }),
    )
    .pipe(Effect.withSpan("MedRemoteAccess.createPairingLink"));

  return MedRemoteAccess.of({
    read: serverAuth.withMedRemoteLock(() => read),
    setAddress: Effect.fn("MedRemoteAccess.setAddress")((input: string | null) =>
      serverAuth.withMedRemoteLock(({ revoke }) => updateAddress(input, revoke)),
    ),
    createPairingLink,
  });
});

export const layer = Layer.effect(MedRemoteAccess, make);
