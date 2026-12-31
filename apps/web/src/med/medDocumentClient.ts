import {
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MedHttpApi,
  MedDocumentConflictError,
  MedDocumentInvalidError,
} from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Atom from "effect/reactivity/Atom";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readEnvironmentScope } from "../state/session";

const isDocumentError = Schema.is(
  Schema.Union([MedDocumentConflictError, MedDocumentInvalidError]),
);

const client = Effect.suspend(() =>
  HttpApiClient.make(MedHttpApi, { baseUrl: resolvePrimaryEnvironmentHttpUrl("/") }),
);
type Documents = Effect.Success<typeof client>["documents"];
type Send<A> = (
  documents: Documents,
) => Effect.Effect<A, Effect.Error<ReturnType<Documents[keyof Documents]>>>;

// Keep originals out of the query cache, including when a read is interrupted by navigation.
const command = createRuntimeCommand(Atom.runtime(PrimaryEnvironmentHttpLayer.layer), {
  label: "med:documents",
  execute: (send: Send<unknown>) => client.pipe(Effect.flatMap(({ documents }) => send(documents))),
});

export async function requestDocument<A>(
  environmentId: EnvironmentId,
  signal: AbortSignal,
  operation: "source" | "inspect" | "save",
  send: Send<A>,
): Promise<A> {
  const allowed = () =>
    !signal.aborted &&
    readPrimaryEnvironmentId() === environmentId &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
    (operation === "source" || readEnvironmentScope(environmentId, AuthOrchestrationOperateScope));
  if (!allowed()) throw new Error("Access changed. Reopen the report.");
  const result = await runAtomCommand(appAtomRegistry, command, send, {
    signal,
    reportFailure: false,
    reportDefect: false,
  });
  if (!allowed()) throw new Error("Access changed. Reopen the report.");
  if (result._tag === "Success") return result.value as A;
  const failure = squashAtomCommandFailure(result);
  if (isDocumentError(failure)) throw new Error(failure.reason);
  throw new Error(
    operation === "save"
      ? "Save could not be confirmed. Check the record before retrying."
      : "The report could not be read. Check your connection and retry.",
  );
}
