import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import { MedTimelineDay, MedTimelinePatient, MedTimelinePlan } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Audit from "./clinicalAudit.ts";
import { layerAuth } from "./httpAuth.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";
import { layerTimeline, TimelineApi } from "./timelineHttp.ts";

const decodePlan = Schema.decodeUnknownEffect(MedTimelinePlan);
const decodeDay = Schema.decodeUnknownEffect(MedTimelineDay);
const decodePatient = Schema.decodeUnknownEffect(MedTimelinePatient);

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-timeline-http-" });
    return PatientStore.layer.pipe(
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(dir, "test.sqlite"))),
    );
  }),
);

it.layer(database.pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))))(
  "Timeline HTTP",
  (it) => {
    it.effect("rechecks the session on every read and change and rejects stale writes", () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const patient = yield* store.createPatient({ name: "Synthetic patient" });
        let scopes: ReadonlyArray<AuthEnvironmentScope> | null = null;
        const { handler, dispose } = HttpRouter.toWebHandler(
          HttpApiBuilder.layer(TimelineApi).pipe(
            Layer.provide(layerTimeline),
            Layer.provide(layerAuth),
            Layer.provide(Layer.succeed(MedDatabase.MedDatabase, yield* MedDatabase.MedDatabase)),
            Layer.provide(Layer.succeed(PatientStore.PatientStore, store)),
            Layer.provide(
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
                authenticateHttpRequest: () =>
                  scopes === null
                    ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
                    : Effect.succeed({
                        sessionId: AuthSessionId.make("test"),
                        subject: "test",
                        method: "browser-session-cookie",
                        scopes,
                      }),
              } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
            ),
            Layer.provide(HttpPlatform.layer),
            Layer.provide(Etag.layerWeak),
            Layer.provide(NodeServices.layer),
          ),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const call = (path: string, status: number, method = "GET", body?: unknown) =>
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://t3med.test/api/med/timeline/${path}`, {
                method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
            assert.strictEqual(response.status, status);
            assert.strictEqual(response.headers.get("cache-control"), "no-store");
            return (await response.json()) as unknown;
          });
        const day = "day/2028-03-01";
        const history = `patients/${patient.id}`;
        const create = `${history}/plans`;
        const input = {
          requestId: "0d5c577c-e26d-4054-b99d-56e79124902a",
          patientVersion: patient.reviewVersion,
          title: "Test plan",
          due: "2028-03-02",
          type: "follow_up",
          reminderDays: 1,
        };
        const read = AuthOrchestrationReadScope;
        const operate = AuthOrchestrationOperateScope;
        for (const grants of [null, [operate], [read]]) {
          scopes = grants;
          const status = grants === null ? 401 : 403;
          yield* call(day, grants?.[0] === read ? 200 : status);
          yield* call(history, grants?.[0] === read ? 200 : status);
          yield* call(create, status, "POST", input);
        }
        scopes = [read, operate];
        const plan = yield* decodePlan(yield* call(create, 200, "POST", input));
        yield* call(create, 409, "POST", input);
        const patch = `plans/${plan.id}`;
        const finish = {
          patientId: patient.id,
          patientVersion: plan.patientVersion,
          reviewVersion: plan.reviewVersion,
          status: "done",
          doneOn: "2028-03-01",
        };
        for (const grants of [null, [read], [operate]]) {
          scopes = grants;
          yield* call(patch, grants === null ? 401 : 403, "PATCH", finish);
        }
        scopes = [read, operate];
        const agenda = yield* decodeDay(yield* call(day, 200));
        assert.deepInclude(agenda.plans[0], { id: plan.id, timing: "reminder" });
        yield* call(patch, 200, "PATCH", finish);
        yield* call(patch, 409, "PATCH", finish);
        const snapshot = yield* decodePatient(yield* call(history, 200));
        assert.deepInclude(snapshot.plans[0], {
          id: plan.id,
          status: "done",
          doneOn: "2028-03-01",
        });
        scopes = null;
        yield* call(history, 401);
        const events = yield* Audit.readClinicalAudit(yield* MedDatabase.MedDatabase).pipe(
          Audit.withClinicalAuditActor("doctor"),
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make("test-auditor"),
            subject: "test",
            method: "browser-session-cookie",
            scopes: new Set<AuthEnvironmentScope>([read, operate, "access:write"]),
          }),
        );
        assert.deepStrictEqual(
          events
            .filter((event) => event.entity === "plan")
            .map((event) => [event.action, event.actor]),
          [
            ["insert", "doctor"],
            ["verify", "doctor"],
            ["complete", "doctor"],
          ],
        );
      }),
    );
  },
);
