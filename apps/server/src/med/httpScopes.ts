import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";

import * as Effect from "effect/Effect";

export const requireReadScope = Effect.fnUntraced(function* (endpoint: string) {
  yield* annotateEnvironmentRequest(endpoint);
  yield* requireEnvironmentScope(AuthOrchestrationReadScope);
});

// A change needs what a read needs, and the scope to operate on top of it.
export const requireChangeScopes = Effect.fnUntraced(function* (endpoint: string) {
  yield* requireReadScope(endpoint);
  yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
});
