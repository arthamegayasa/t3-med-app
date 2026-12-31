import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export const privateProviderReason = "AI providers are unavailable on the private desktop.";

// Installer services start independently of the driver registry. Even discovery can run a CLI.
export function privateInstallation<E>(
  driver: ProviderDriverKind,
  managedDirectory: string,
  error: (operation: string, detail: string) => E,
) {
  const state: ProviderInstallState = {
    driver,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: privateProviderReason,
  };
  const deny = (operation: string) => Effect.fail(error(operation, privateProviderReason));
  return {
    managedDirectory,
    resolve: () => deny("resolve"),
    acquire: () => deny("acquire"),
    compatibility: () => Effect.undefined,
    start: deny("install"),
    cancel: () => deny("cancel"),
    state: Effect.succeed(state),
    changes: Stream.make(state),
    checkForUpdate: Effect.void,
    remove: () => deny("remove"),
  };
}
