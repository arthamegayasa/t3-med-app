import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import {
  AcpRegistryCatalog,
  AcpRegistryError,
} from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  OpenCodeRuntime,
  OpenCodeRuntimeError,
} from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { privateProviderReason } from "../med/privateProviders.ts";

// The live catalog prunes installs and the OpenCode ledger reaps processes on construction.
// Keep the RPC services available without building either live dependency.
const unavailable = Effect.fn("AcpRegistryCatalog.unavailable")(() =>
  Effect.fail(
    new AcpRegistryError({ reason: "registry_unavailable", detail: privateProviderReason }),
  ),
);

export const layerAcp = Layer.merge(
  AcpRegistryRuntimeCoordinator.layer,
  Layer.succeed(
    AcpRegistryCatalog,
    AcpRegistryCatalog.of({
      search: unavailable,
      prepare: unavailable,
      refreshIndex: unavailable,
      invalidateIndex: Effect.fn("AcpRegistryCatalog.invalidateIndex")(() => Effect.void),
      inspect: unavailable,
      resolve: unavailable,
      uninstallManagedBinary: unavailable,
    }),
  ),
);

const disabled = Effect.fn("OpenCodeRuntime.disabled")(() =>
  Effect.fail(new OpenCodeRuntimeError({ operation: "disabled", detail: privateProviderReason })),
);

export const layerOpenCode = Layer.succeed(
  OpenCodeRuntime,
  OpenCodeRuntime.of({
    startOpenCodeServerProcess: disabled,
    connectToOpenCodeServer: disabled,
    runOpenCodeCommand: disabled,
    createOpenCodeSdkClient: disabled,
    loadOpenCodeInventory: disabled,
    loadOpenCodeSkills: disabled,
  }),
);
