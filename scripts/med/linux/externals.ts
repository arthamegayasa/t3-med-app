// Reuse the same dependency roots as the upstream builder, without installing packages.
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import desktop from "../../../apps/desktop/package.json" with { type: "json" };
import server from "../../../apps/server/package.json" with { type: "json" };
import { MED_UPSTREAM_VERSION } from "../../../packages/shared/src/medRelease.ts";
import { selectCliRuntimeExternalDependencies } from "../../lib/cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "../../lib/desktop-external-packages.ts";

if (import.meta.main) {
  Effect.runSync(
    Console.log(
      JSON.stringify({
        upstream: MED_UPSTREAM_VERSION,
        desktop: Object.keys(selectDesktopRuntimeExternalDependencies(desktop.dependencies)),
        server: Object.keys(selectCliRuntimeExternalDependencies(server.dependencies)),
      }),
    ),
  );
}
