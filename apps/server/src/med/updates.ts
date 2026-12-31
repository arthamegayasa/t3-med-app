/**
 * T3 Med: no upstream release is ever installed over the fork, and the server never replaces
 * itself. The desktop app updates as a whole from T3 Med's own releases, through its own updater;
 * the browser version is the source checkout. So every path that would download a server build
 * and switch this machine to it is refused here with one message, which says how T3 Med updates.
 */
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerSelfUpdate } from "../cloud/selfUpdate.ts";

import { MED_UPDATE_REFUSAL } from "./updateMessage.ts";
export { MED_UPDATE_REFUSAL } from "./updateMessage.ts";

const refuse = () => Effect.fail(new ServerSelfUpdateError({ reason: MED_UPDATE_REFUSAL }));

/** A `ServerSelfUpdate` that tells every client that asks for an update no. */
export const layerNoSelfUpdate = Layer.succeed(
  ServerSelfUpdate,
  ServerSelfUpdate.of({ update: refuse, commitDesktopUpdate: refuse }),
);

/** What `server.ts` provides in place of upstream's self-update layer, which it is handed. */
export const medSelfUpdate = <E, R>(
  upstream: Layer.Layer<ServerSelfUpdate, E, R>,
): Layer.Layer<ServerSelfUpdate, E, R> =>
  MED_UPDATE_REFUSAL === "" ? upstream : layerNoSelfUpdate;
