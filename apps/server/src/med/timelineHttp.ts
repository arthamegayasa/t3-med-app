import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { MedTimelineHttpApi } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { failEnvironmentInternal } from "../auth/http.ts";
import { requireChangeScopes, requireReadScope } from "./httpScopes.ts";
import * as Timeline from "./timeline.ts";

export class TimelineApi extends HttpApi.make("med").add(MedTimelineHttpApi) {}

const failStorage = () => failEnvironmentInternal("internal_error");

export const layerTimeline = HttpApiBuilder.group(
  TimelineApi,
  "timeline",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* Timeline.Timeline;
    return handlers
      .handle(
        "day",
        Effect.fn("med.timeline.day")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          return yield* service
            .day(args.params.day)
            .pipe(Effect.catchTags({ TimelineStorageError: failStorage }));
        }),
      )
      .handle(
        "patient",
        Effect.fn("med.timeline.patient")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          return yield* service
            .patient(args.params.patientId)
            .pipe(Effect.catchTags({ TimelineStorageError: failStorage }));
        }),
      )
      .handle(
        "create",
        Effect.fn("med.timeline.create")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* service
            .create(args.params.patientId, args.payload)
            .pipe(Effect.catchTags({ TimelineStorageError: failStorage }));
        }),
      )
      .handle(
        "update",
        Effect.fn("med.timeline.update")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* service
            .update(args.params.planId, args.payload)
            .pipe(Effect.catchTags({ TimelineStorageError: failStorage }));
        }),
      );
  }),
).pipe(Layer.provide(Timeline.layer), Layer.provide(NodeCrypto.layer));
