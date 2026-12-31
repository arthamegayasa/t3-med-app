import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { MedHttpApi } from "@t3tools/contracts/med";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as MedHttp from "./http.ts";
import * as PatientStore from "./PatientStore.ts";

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-http-test-" });
    return PatientStore.layer.pipe(
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
    );
  }),
);

type Store = PatientStore.PatientStore["Service"];

// The routes as the server mounts them, over the test's store and a session with these scopes.
// `null` is a request that carries no credential.
const serve = Effect.fn("test.serveMedRoutes")(function* (
  store: Store,
  scopes: ReadonlyArray<AuthEnvironmentScope> | null,
  tracer?: Tracer.Tracer,
) {
  const { handler, dispose } = HttpRouter.toWebHandler(
    MedHttp.layerPatients.pipe(
      Layer.provide(
        Layer.succeed(MedHttp.ThreadLookup, {
          exists: (id) => Effect.succeed(/^thread-[1-4]$/.test(id)),
        }),
      ),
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
      Layer.provide(tracer === undefined ? Layer.empty : Layer.succeed(Tracer.Tracer, tracer)),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const call = (path: string, write?: { readonly method: string; readonly body: unknown }) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(
          `http://t3med.test${path}`,
          write === undefined
            ? undefined
            : {
                method: write.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(write.body),
              },
        ),
      );
      const text = await response.text();
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        body: text === "" ? null : JSON.parse(text),
      };
    });
  return call;
});

const BOTH_SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

const seed = Effect.fn("test.seedPatients")(function* (store: Store) {
  const wayan = yield* store.createPatient({
    name: "I Wayan Sudarma",
    urn: "00-45-67-89",
    sex: "male",
    dateOfBirth: "1968-03-02",
    diagnoses: "Ischemic stroke",
    alsoWrittenAs: ["Pak Yan"],
  });
  const made = yield* store.createPatient({ name: "Ni Made Ayu" });
  const ketut = yield* store.createPatient({ name: "Ketut Rai" });
  yield* TestClock.adjust(Duration.minutes(1));
  yield* store.confirmIdentity({
    threadId: "thread-1",
    threadVersion: null,
    target: { patientId: wayan.id, patientVersion: wayan.reviewVersion },
  });
  const filed = yield* store.fileFromThread({
    threadId: "thread-1",
    patientId: wayan.id,
    title: "Labs 6 Nov",
    date: "2026-11-06",
    summary: "LDL saved as a draft",
    needsYou: "Is the unit mg/dL?",
    labs: [
      {
        testAsWritten: "LDL",
        value: 78,
        unit: "mg/dL",
        collected: "2026-11-06",
        lab: "Example Lab",
      },
    ],
    files: [{ name: "sheet.pdf", path: "private/never-expose-this-path.pdf" }],
    plans: [{ title: "Clinic visit", due: "2026-11-14", type: "follow_up" }],
  });
  const inbox = yield* store.fileFromThread({
    threadId: "thread-2",
    patientId: null,
    title: "Unknown patient",
    date: "2026-11-10",
    needsYou: "Named only as Ketut.",
    plans: [{ title: "EEG", due: "2026-11-12", type: "procedure" }],
  });
  // Made's chat is the latest, so the directory's order is not the order of the names.
  yield* TestClock.adjust(Duration.minutes(1));
  yield* store.confirmIdentity({
    threadId: "thread-3",
    threadVersion: null,
    target: { patientId: made.id, patientVersion: made.reviewVersion },
  });
  return { wayan, made, ketut, note: filed.note, inboxNote: inbox.note };
});

const READ_ROUTES = [
  "/api/med/lab-views",
  "/api/med/patients",
  "/api/med/patients/some-patient",
  "/api/med/patients/some-patient/record",
  "/api/med/patients/some-patient/removed",
  "/api/med/needs-you",
  "/api/med/upcoming",
  "/api/med/counts",
  "/api/med/threads/thread-1/patient",
  "/api/med/threads/thread-1/identity",
  "/api/med/thread-patients",
];

const WRITE_ROUTES = [
  ["PATCH", "/api/med/patients/some-patient", { reviewVersion: "missing", diagnoses: "Migraine" }],
  ["PATCH", "/api/med/labs/some-lab", { reviewVersion: "missing", unit: "mg/dL" }],
  [
    "POST",
    "/api/med/labs/some-lab/undo-correction",
    { revisionId: "missing", reviewVersion: "missing" },
  ],
  ["PUT", "/api/med/labs/some-lab/verified", { verified: true, reviewVersion: "missing" }],
  ["PUT", "/api/med/labs/some-lab/removed", { removed: true, reviewVersion: "missing" }],
  ["PATCH", "/api/med/plans/some-plan", { status: "done", reviewVersion: "missing" }],
  ["PUT", "/api/med/plans/some-plan/verified", { verified: true, reviewVersion: "missing" }],
  ["PUT", "/api/med/plans/some-plan/removed", { removed: true, reviewVersion: "missing" }],
  ["POST", "/api/med/notes/some-note/verify", { labs: [], plans: [] }],
  ["POST", "/api/med/notes/some-note/unverify", { labs: [], plans: [] }],
  ["PUT", "/api/med/notes/some-note/question-handled", { handled: true, reviewVersion: "missing" }],
  ["POST", "/api/med/notes/some-note/inbox", { reviewVersion: "missing" }],
] as const;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("med HTTP routes", (it) => {
  it.effect(
    "shares Lab presets across authorized sessions and refuses stale or unauthorized edits",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const path = "/api/med/lab-views";
        const anonymous = yield* serve(store, null);
        const reader = yield* serve(store, [AuthOrchestrationReadScope]);
        const operator = yield* serve(store, [AuthOrchestrationOperateScope]);
        const editor = yield* serve(store, BOTH_SCOPES);
        assert.strictEqual((yield* anonymous(path)).status, 401);
        assert.strictEqual((yield* operator(path)).status, 403);
        const first = yield* reader(path);
        assert.strictEqual(first.status, 200);
        assert.strictEqual(first.cacheControl, "no-store");
        const save = { method: "PUT", body: { ...first.body.views, defaultId: "lipids" } };
        for (const [call, expected] of [
          [anonymous, 401],
          [reader, 403],
          [operator, 403],
        ] as const) {
          const response = yield* call(path, save);
          assert.strictEqual(response.status, expected);
          assert.strictEqual(response.cacheControl, "no-store");
        }
        assert.strictEqual((yield* editor(path, save)).status, 200);
        assert.strictEqual((yield* editor(path, save)).status, 409);
        const reloaded = yield* reader(path);
        assert.strictEqual(reloaded.body.views.version, 1);
        assert.strictEqual(reloaded.body.views.defaultId, "lipids");
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect("answers no route without a credential, and no route the session's scopes miss", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      yield* seed(store);

      // Patient data is never kept by a cache, whatever the answer.
      const anonymous = yield* serve(store, null);
      for (const path of READ_ROUTES) {
        const response = yield* anonymous(path);
        assert.deepStrictEqual(
          [path, response.status, response.body?.reason, response.cacheControl],
          [path, 401, "missing_credential", "no-store"],
        );
      }

      const unscoped = yield* serve(store, []);
      for (const path of READ_ROUTES) {
        const response = yield* unscoped(path);
        assert.deepStrictEqual(
          [path, response.status, response.cacheControl],
          [path, 403, "no-store"],
        );
      }

      const reader = yield* serve(store, [AuthOrchestrationReadScope]);
      for (const path of READ_ROUTES) {
        const response = yield* reader(path);
        assert.deepStrictEqual(
          [path, response.status, response.cacheControl],
          [path, path.includes("some-patient") ? 404 : 200, "no-store"],
        );
      }
      assert.deepStrictEqual((yield* reader("/api/med/threads/thread-9/patient")).body, {
        patient: null,
      });

      // A change needs the operate scope on top of what a read needs, and a credential first.
      const statuses = Effect.fn("test.writeStatuses")(function* (
        scopes: ReadonlyArray<AuthEnvironmentScope> | null,
      ) {
        const call = yield* serve(store, scopes);
        const answers = yield* Effect.forEach(WRITE_ROUTES, ([method, path, body]) =>
          call(path, { method, body }),
        );
        assert.deepStrictEqual(
          answers.map((answer) => answer.cacheControl),
          WRITE_ROUTES.map(() => "no-store"),
        );
        return [...new Set(answers.map((answer) => answer.status))];
      });
      assert.deepStrictEqual(yield* statuses(null), [401]);
      assert.deepStrictEqual(yield* statuses([]), [403]);
      assert.deepStrictEqual(yield* statuses([AuthOrchestrationReadScope]), [403]);
      assert.deepStrictEqual(yield* statuses([AuthOrchestrationOperateScope]), [403]);
      assert.deepStrictEqual(yield* statuses(BOTH_SCOPES), [404]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "keeps original documents in the correct review, timeline and patient across reassignment",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const alice = yield* store.createPatient({ name: "Synthetic Alice" });
        const bob = yield* store.createPatient({ name: "Synthetic Bob" });
        const edit = yield* serve(store, BOTH_SCOPES);
        const post = (path: string, body: unknown) => edit(path, { method: "POST", body });
        const path = "/api/med/documents";
        const files = [
          {
            name: "example.txt",
            mediaType: "text/plain",
            dataBase64: Base64.encode("LDL 103 mg/dL"),
          },
        ];
        const date = "2026-12-15";
        const inspected = yield* post(path + "/inspect", { files });
        assert.strictEqual(inspected.status, 200);
        assert.lengthOf(inspected.body.labs, 1);
        const pending = yield* post(path, {
          files,
          title: "Synthetic lab",
          kind: "lab_sheet",
          summary: "",
          date,
          sourceVersion: inspected.body.sourceVersion,
          patientId: null,
          patientVersion: null,
          confirmed: true,
          labs: [{ ...inspected.body.labs[0], collected: date }],
        });
        assert.strictEqual(pending.status, 200);
        const { noteId, noteVersion } = pending.body;
        const inbox = (yield* edit("/api/med/needs-you")).body.inbox;
        assert.deepInclude(inbox[0], {
          id: noteId,
          hasDocument: true,
          kind: "lab_sheet",
          reviewVersion: noteVersion,
        });
        assert.notInclude(JSON.stringify(inbox), files[0]!.dataBase64);
        const assigned = yield* post("/api/med/identity/confirm", {
          threadId: null,
          threadVersion: null,
          noteId,
          noteVersion,
          confirmed: true,
          target: { patientId: alice.id, patientVersion: alice.reviewVersion },
        });
        assert.strictEqual(assigned.status, 200);
        const source = path + "/" + noteId + "/source";
        assert.strictEqual((yield* post(source, { patientId: null, noteVersion })).status, 409);
        const record = (yield* edit("/api/med/patients/" + alice.id + "/record")).body;
        const current = record.notes[0];
        assert.isTrue(current.hasDocument);
        assert.strictEqual(record.labs[0].status, "draft");
        assert.isEmpty((yield* edit("/api/med/patients/" + bob.id + "/record")).body.notes);
        const timeline = (yield* edit("/api/med/timeline/patients/" + alice.id)).body;
        assert.deepInclude(timeline.attachments[0], { noteId, reportFiles: 1 });
        const readOnly = yield* serve(store, [AuthOrchestrationReadScope]);
        const preview = yield* readOnly(source, {
          method: "POST",
          body: { patientId: alice.id, noteVersion: current.reviewVersion },
        });
        assert.strictEqual(preview.cacheControl, "no-store");
        assert.deepStrictEqual(preview.body.files, files);
        assert.strictEqual(
          (yield* post(source, { patientId: bob.id, noteVersion: current.reviewVersion })).status,
          409,
        );
        const sql = yield* MedDatabase.MedDatabase;
        const entries = yield* sql<{ entity: string; actor: string }>`SELECT * FROM clinical_audit`;
        assert.isTrue(entries.some((row) => row.entity === "document" && row.actor === "doctor"));
        assert.notMatch(JSON.stringify(entries), /Synthetic|example\.txt|LDL|mg\/dL/);
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect("requires explicit confirmation and fresh identities, including after unlinking", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, made, inboxNote } = yield* seed(store);
      const editor = yield* serve(store, BOTH_SCOPES);
      const path = "/api/med/identity/confirm";
      const identity = "/api/med/threads/thread-2/identity";
      const payload = {
        confirmed: true,
        threadId: "thread-2",
        threadVersion: null,
        noteId: inboxNote.id,
        noteVersion: inboxNote.reviewVersion,
        target: { patientId: wayan.id, patientVersion: wayan.reviewVersion },
      };
      const send = (body: unknown) => editor(path, { method: "POST", body });
      for (const scopes of [null, [AuthOrchestrationReadScope], [AuthOrchestrationOperateScope]]) {
        const denied = yield* serve(store, scopes);
        assert.strictEqual(
          (yield* denied(path, { method: "POST", body: payload })).status,
          scopes ? 403 : 401,
        );
      }
      assert.strictEqual((yield* send({ ...payload, confirmed: false })).status, 400);
      assert.strictEqual((yield* send({ ...payload, threadId: "missing" })).status, 422);
      assert.strictEqual((yield* send({ ...payload, noteVersion: "old" })).status, 409);
      assert.isNull((yield* editor(identity)).body.patient);
      const response = yield* send(payload);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.cacheControl, "no-store");
      assert.strictEqual(response.body.patientId, wayan.id);
      const sql = yield* MedDatabase.MedDatabase;
      const actors = yield* sql<{
        actor: string;
      }>`SELECT DISTINCT actor FROM clinical_audit WHERE entity = 'thread' AND actor <> 'system'`;
      assert.deepStrictEqual(actors, [{ actor: "doctor" }]);
      const linked = (yield* editor(identity)).body;
      assert.strictEqual(linked.patient.id, wayan.id);
      const unlink = {
        confirmed: true,
        threadId: "thread-2",
        threadVersion: linked.threadVersion,
        patientVersion: wayan.reviewVersion,
        patientId: wayan.id,
      };
      const detach = () => editor("/api/med/identity/unlink", { method: "POST", body: unlink });
      assert.strictEqual((yield* detach()).status, 200);
      assert.strictEqual((yield* detach()).status, 409);
      const detached = (yield* editor(identity)).body;
      assert.isNull(detached.patient);
      assert.strictEqual(
        (yield* send({
          confirmed: true,
          threadId: "thread-2",
          threadVersion: detached.threadVersion,
          target: { patientId: made.id, patientVersion: made.reviewVersion },
        })).status,
        409,
      );
      assert.isNull((yield* editor(identity)).body.patient);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps implicit linking out of all ordinary patient and note changes", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, made } = yield* seed(store);
      const routes: Array<string> = [];
      HttpApi.reflect(MedHttpApi, {
        onGroup: () => {},
        onEndpoint: ({ endpoint }) => routes.push(`${endpoint.method} ${endpoint.path}`),
      });
      assert.deepStrictEqual(routes.toSorted(), [
        "GET /api/med/counts",
        "GET /api/med/lab-views",
        "GET /api/med/needs-you",
        "GET /api/med/patients",
        "GET /api/med/patients/:patientId",
        "GET /api/med/patients/:patientId/record",
        "GET /api/med/patients/:patientId/removed",
        "GET /api/med/thread-patients",
        "GET /api/med/threads/:threadId/identity",
        "GET /api/med/threads/:threadId/patient",
        "GET /api/med/timeline/day/:day",
        "GET /api/med/timeline/patients/:patientId",
        "GET /api/med/upcoming",
        "PATCH /api/med/labs/:labId",
        "PATCH /api/med/patients/:patientId",
        "PATCH /api/med/plans/:planId",
        "PATCH /api/med/timeline/plans/:planId",
        "POST /api/med/documents",
        "POST /api/med/documents/:noteId/drafts",
        "POST /api/med/documents/:noteId/source",
        "POST /api/med/documents/inspect",
        "POST /api/med/identity/confirm",
        "POST /api/med/identity/unlink",
        "POST /api/med/labs/:labId/undo-correction",
        "POST /api/med/notes/:noteId/inbox",
        "POST /api/med/notes/:noteId/unverify",
        "POST /api/med/notes/:noteId/verify",
        "POST /api/med/timeline/patients/:patientId/plans",
        "PUT /api/med/lab-views",
        "PUT /api/med/labs/:labId/removed",
        "PUT /api/med/labs/:labId/verified",
        "PUT /api/med/notes/:noteId/question-handled",
        "PUT /api/med/plans/:planId/removed",
        "PUT /api/med/plans/:planId/verified",
      ]);
      // Every route that changes something is listed with the others that are tried below.
      assert.deepStrictEqual(
        routes.filter((route) => !route.startsWith("GET ")).toSorted(),
        [
          "POST /api/med/identity/confirm",
          "POST /api/med/identity/unlink",
          "PUT /api/med/lab-views",
          // Source is a non-cacheable POST. The two feature suites also test each scope.
          "POST /api/med/timeline/patients/:patientId/plans",
          "PATCH /api/med/timeline/plans/:planId",
          "POST /api/med/documents",
          "POST /api/med/documents/inspect",
          "POST /api/med/documents/:noteId/source",
          "POST /api/med/documents/:noteId/drafts",
          ...WRITE_ROUTES.map(
            ([method, path]) => `${method} ${path.replace(/some-(\w+)/, ":$1Id")}`,
          ),
        ].toSorted(),
      );

      // The request the patient pages once sent, and its neighbours, from a session that may do all.
      const call = yield* serve(store, BOTH_SCOPES);
      for (const threadId of ["thread-1", "thread-9"]) {
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const response = yield* call(`/api/med/threads/${threadId}/patient`, {
            method,
            body: { patientId: made.id },
          });
          assert.deepStrictEqual([method, threadId, response.status], [method, threadId, 404]);
        }
      }
      const linked = (threadId: string) =>
        store
          .getThreadPatient(threadId)
          .pipe(Effect.map((patient) => Option.getOrNull(patient)?.id ?? null));
      assert.deepStrictEqual(
        [yield* linked("thread-1"), yield* linked("thread-9")],
        [wayan.id, null],
      );

      // Nor does any change the routes do make: a note sent back to the Inbox leaves its
      // thread linked, and a thread no agent linked stays unlinked.
      const lab = (yield* store.listLabs({ patientId: wayan.id }))[0];
      const plan = (yield* store.listPlans({ patientId: wayan.id }))[0];
      const note = lab?.sourceNoteId ?? "";
      const real = (path: string) =>
        path
          .replace("some-patient", wayan.id)
          .replace("some-lab", lab?.id ?? "")
          .replace("some-plan", plan?.id ?? "")
          .replace("some-note", note);
      for (const [method, path, body] of WRITE_ROUTES) {
        const payload =
          body && "reviewVersion" in body
            ? {
                ...body,
                reviewVersion: path.includes("/patients/")
                  ? wayan.reviewVersion
                  : path.includes("/notes/")
                    ? (yield* store.getPatientHome(wayan.id)).notes.find((item) => item.id === note)
                        ?.reviewVersion
                    : path.includes("/labs/")
                      ? (yield* store.listLabs({ patientId: wayan.id }))[0]?.reviewVersion
                      : (yield* store.listPlans({ patientId: wayan.id }))[0]?.reviewVersion,
              }
            : body;
        const response = yield* call(real(path), { method, body: payload });
        // The one refusal: nothing was corrected, so there is no correction to undo.
        assert.deepStrictEqual(
          [path, response.status],
          [path, path.endsWith("undo-correction") ? 409 : 200],
        );
      }
      assert.strictEqual((yield* store.listNeedsYou()).inbox.length, 2);
      assert.deepStrictEqual(
        [yield* linked("thread-1"), yield* linked("thread-2"), yield* linked("thread-9")],
        [wayan.id, null, null],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects stale removal, plan edits and question handling after reassignment", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, note } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const [lab] = yield* store.listLabs({ patientId: wayan.id });
      const [plan] = yield* store.listPlans({ patientId: wayan.id });
      const current = (yield* store.getPatientHome(wayan.id)).notes[0]!;
      const requests = [
        ["PUT", `/api/med/labs/${lab!.id}/removed`, { removed: true }, lab!.reviewVersion],
        ["PUT", `/api/med/plans/${plan!.id}/removed`, { removed: true }, plan!.reviewVersion],
        ["PATCH", `/api/med/plans/${plan!.id}`, { title: "Older edit" }, plan!.reviewVersion],
        [
          "PUT",
          `/api/med/notes/${note.id}/question-handled`,
          { handled: true },
          current.reviewVersion,
        ],
      ] as const;
      yield* store.moveNoteToInbox({ noteId: note.id, reviewVersion: current.reviewVersion });
      for (const [method, path, body, reviewVersion] of requests) {
        const stale = yield* call(path, { method, body: { ...body, reviewVersion } });
        assert.deepStrictEqual(
          [path, stale.status, stale.body._tag],
          [path, 409, "MedChangedSinceError"],
        );
        assert.strictEqual((yield* call(path, { method, body })).status, 400);
      }
      const inbox = (yield* store.listNeedsYou()).inbox.find((item) => item.id === note.id)!;
      assert.strictEqual(inbox.needsYouHandledAt, null);
      assert.strictEqual(inbox.draftLabRows.length, 1);
      assert.strictEqual(inbox.draftPlanRows[0]?.title, "Clinic visit");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps a newly verified result when a correction toast is stale", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const lab = (yield* store.listLabs({ patientId: wayan.id }))[0]!;
      const path = `/api/med/labs/${lab.id}`;
      const edit = yield* call(path, {
        method: "PATCH",
        body: { reviewVersion: lab.reviewVersion, valueText: "83", value: 83 },
      });
      const { reviewVersion, revisions } = edit.body;
      const verified = yield* call(path + "/verified", {
        method: "PUT",
        body: { reviewVersion, verified: true },
      });
      assert.strictEqual(verified.status, 200);
      const undo = (body: unknown) => call(path + "/undo-correction", { method: "POST", body });
      assert.strictEqual((yield* undo({ revisionId: revisions[0].id, reviewVersion })).status, 409);
      assert.strictEqual((yield* undo({ revisionId: revisions[0].id })).status, 400);
      assert.strictEqual((yield* undo({ reviewVersion: verified.body.reviewVersion })).status, 400);
      assert.deepInclude((yield* store.listLabs({ patientId: wayan.id }))[0]!, {
        valueText: "83",
        status: "verified",
        reviewVersion: verified.body.reviewVersion,
      });
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses an old question or undo after a new question arrives", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, note } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const read = store.getPatientHome(wayan.id).pipe(Effect.map((home) => home.notes[0]!));
      const act = (handled: boolean, reviewVersion: string) =>
        call(`/api/med/notes/${note.id}/question-handled`, {
          method: "PUT",
          body: { handled, reviewVersion },
        });
      const before = yield* read;
      const handled = yield* act(true, before.reviewVersion);
      assert.strictEqual(handled.status, 200);
      yield* store.fileFromThread({
        patientId: wayan.id,
        threadId: "thread-1",
        title: note.title,
        date: note.date,
        needsYou: "Please review this additional question.",
      });
      assert.strictEqual((yield* act(true, before.reviewVersion)).status, 409);
      assert.strictEqual((yield* act(false, handled.body.reviewVersion)).status, 409);
      const next = yield* read;
      assert.isNull(next.needsYouHandledAt);
      assert.include(next.needsYou, "additional question");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("corrects, verifies, removes and restores a result, with what it said before", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, note } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const lab = (yield* store.listLabs({ patientId: wayan.id }))[0]!;
      const path = `/api/med/labs/${lab.id}`;
      const stored = store
        .listLabs({ patientId: wayan.id })
        .pipe(Effect.map((labs) => labs.map((row) => [row.valueText, row.status])));

      const corrected = yield* call(path, {
        method: "PATCH",
        body: { reviewVersion: lab.reviewVersion, value: 87, valueText: "87", flag: "normal" },
      });
      assert.strictEqual(corrected.status, 200);
      assert.deepInclude(corrected.body, {
        id: lab.id,
        testName: "LDL cholesterol",
        value: 87,
        valueText: "87",
        flag: "normal",
        status: "draft",
        noteId: note.id,
      });
      const revision = {
        correctedBy: "doctor",
        testAsWritten: "LDL",
        value: 78,
        valueText: "78",
        unit: "mg/dL",
        referenceRange: "",
        flag: null,
        collected: "2026-11-06",
        status: "draft",
      };
      assert.deepInclude(corrected.body.revisions[0], revision);
      const record = (yield* call(`/api/med/patients/${wayan.id}/record`)).body;
      assert.deepInclude(record.labs[0].revisions[0], revision);
      assert.strictEqual(record.labs[0].lab, "Example Lab");
      assert.notInclude(JSON.stringify(record), "never-expose-this-path");

      assert.strictEqual(
        (yield* call(`${path}/verified`, { method: "PUT", body: { verified: true } })).status,
        400,
      );
      const stale = yield* call(`${path}/verified`, {
        method: "PUT",
        body: { verified: true, reviewVersion: lab.reviewVersion },
      });
      assert.deepStrictEqual(
        [stale.status, stale.body],
        [409, { _tag: "MedChangedSinceError", row: "lab", id: lab.id }],
      );
      const verified = yield* call(`${path}/verified`, {
        method: "PUT",
        body: { verified: true, reviewVersion: corrected.body.reviewVersion },
      });
      assert.deepStrictEqual(
        [verified.status, verified.body.verified, typeof verified.body.updatedAt],
        [200, true, "string"],
      );
      assert.deepStrictEqual(yield* stored, [["87", "verified"]]);
      assert.strictEqual((yield* store.getPatient(wayan.id)).status, "active");
      const unverified = yield* call(`${path}/verified`, {
        method: "PUT",
        body: { verified: false, reviewVersion: verified.body.reviewVersion },
      });
      assert.deepStrictEqual(yield* stored, [["87", "draft"]]);

      const removed = yield* call(`${path}/removed`, {
        method: "PUT",
        body: { removed: true, reviewVersion: unverified.body.reviewVersion },
      });
      assert.deepStrictEqual([removed.status, removed.body.removed], [200, true]);
      assert.deepStrictEqual(yield* stored, []);
      assert.strictEqual(
        (yield* call(path, {
          method: "PATCH",
          body: { reviewVersion: lab.reviewVersion, unit: "mg/dl" },
        })).status,
        404,
      );
      // The list that puts a removed row back names it as the Labs surface does.
      const removedLab = (yield* store.listRemoved(wayan.id)).labs[0]!;
      assert.deepStrictEqual((yield* call(`/api/med/patients/${wayan.id}/removed`)).body, {
        labs: [
          {
            id: lab.id,
            reviewVersion: removedLab.reviewVersion,
            noteId: note.id,
            testName: "LDL cholesterol",
            testAsWritten: "LDL",
            value: 87,
            referenceRange: "",
            flag: "normal",
            lab: "Example Lab",
            valueText: "87",
            unit: "mg/dL",
            collected: "2026-11-06",
            removedAt: removed.body.updatedAt,
          },
        ],
        plans: [],
      });
      assert.strictEqual((yield* call("/api/med/patients/nobody/removed")).status, 404);
      const putBack = yield* call(`${path}/removed`, {
        method: "PUT",
        body: {
          removed: false,
          reviewVersion: removed.body.reviewVersion,
          ifUpdatedAt: removed.body.updatedAt,
        },
      });
      assert.deepStrictEqual(yield* stored, [["87", "draft"]]);

      // An undo that names a row as it no longer is, or a correction that is not the latest,
      // is answered as a conflict and changes nothing.
      const late = { _tag: "MedChangedSinceError", row: "lab", id: lab.id };
      const lateRemoval = yield* call(`${path}/removed`, {
        method: "PUT",
        body: {
          removed: true,
          reviewVersion: putBack.body.reviewVersion,
          ifUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      assert.deepStrictEqual([lateRemoval.status, lateRemoval.body], [409, late]);
      const lateUndo = yield* call(`${path}/undo-correction`, {
        method: "POST",
        body: { revisionId: "another-correction", reviewVersion: putBack.body.reviewVersion },
      });
      assert.deepStrictEqual([lateUndo.status, lateUndo.body], [409, late]);
      const [restored] = yield* store.listLabs({ patientId: wayan.id });
      const mismatch = yield* call(path, {
        method: "PATCH",
        body: { reviewVersion: restored!.reviewVersion, valueText: "165" },
      });
      assert.deepStrictEqual([mismatch.status, mismatch.body.reason.includes("165")], [422, false]);
      assert.deepStrictEqual(yield* stored, [["87", "draft"]]);

      const undone = yield* call(`${path}/undo-correction`, {
        method: "POST",
        body: {
          revisionId: corrected.body.revisions[0].id,
          reviewVersion: putBack.body.reviewVersion,
        },
      });
      assert.deepInclude(undone.body, { value: 78, valueText: "78", flag: null, revisions: [] });
      const nothingToUndo = yield* call(`${path}/undo-correction`, {
        method: "POST",
        body: {
          revisionId: corrected.body.revisions[0].id,
          reviewVersion: undone.body.reviewVersion,
        },
      });
      assert.deepStrictEqual([nothingToUndo.status, nothingToUndo.body], [409, late]);

      // A refusal names the field, and a value of the wrong kind never reaches the store.
      const badDate = yield* call(path, {
        method: "PATCH",
        body: { reviewVersion: undone.body.reviewVersion, collected: "6 Nov" },
      });
      assert.deepStrictEqual(
        [badDate.status, badDate.body.reason],
        [422, "collected must be a calendar date written as YYYY-MM-DD."],
      );
      assert.strictEqual(
        (yield* call(path, {
          method: "PATCH",
          body: { reviewVersion: undone.body.reviewVersion, value: "high" },
        })).status,
        400,
      );
      const missing = yield* call("/api/med/labs/no-such-lab", {
        method: "PATCH",
        body: { reviewVersion: "missing", unit: "mg/dL" },
      });
      assert.deepStrictEqual(
        [missing.status, missing.body],
        [404, { _tag: "MedRowNotFoundError", row: "lab", id: "no-such-lab" }],
      );
      assert.deepStrictEqual(yield* stored, [["78", "draft"]]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("closes, reopens, changes and verifies a plan, and a whole note", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, note, inboxNote } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const plan = (yield* store.listPlans({ patientId: wayan.id }))[0]!;
      const path = `/api/med/plans/${plan.id}`;
      const change = (body: Record<string, unknown>) =>
        Effect.gen(function* () {
          const [current] = yield* store.listPlans({ patientId: wayan.id });
          return yield* call(path, {
            method: "PATCH",
            body: { reviewVersion: current!.reviewVersion, ...body },
          });
        });

      const done = yield* change({ status: "done", doneOn: "2026-11-13" });
      assert.deepStrictEqual(
        [done.status, done.body],
        [
          200,
          {
            id: plan.id,
            noteId: note.id,
            reviewVersion: done.body.reviewVersion,
            patientId: wayan.id,
            title: "Clinic visit",
            due: "2026-11-14",
            type: "follow_up",
            status: "done",
            doneOn: "2026-11-13",
            updatedAt: done.body.updatedAt,
          },
        ],
      );
      const lateReopen = yield* change({ status: "open", ifUpdatedAt: "2026-01-01T00:00:00.000Z" });
      assert.deepStrictEqual(
        [lateReopen.status, lateReopen.body],
        [409, { _tag: "MedChangedSinceError", row: "plan", id: plan.id }],
      );
      assert.deepInclude((yield* change({ status: "open" })).body, {
        status: "draft",
        doneOn: null,
      });
      assert.deepInclude(
        (yield* change({ title: "Clinic visit and MRI", due: "2026-11-21" })).body,
        { title: "Clinic visit and MRI", due: "2026-11-21", status: "draft" },
      );
      const notDone = yield* change({ doneOn: "2026-11-13" });
      assert.deepStrictEqual(
        [notDone.status, notDone.body.reason],
        [
          422,
          `doneOn is the day a plan was done; plan ${plan.id} is not done, so send it with status done.`,
        ],
      );
      assert.strictEqual((yield* change({ status: "planned" })).status, 400);

      const verify = (reviewVersion: string) =>
        call(`${path}/verified`, { method: "PUT", body: { verified: true, reviewVersion } });
      assert.strictEqual((yield* verify(plan.reviewVersion)).status, 409);
      const home = (yield* call(`/api/med/patients/${wayan.id}`)).body;
      const verified = yield* verify(home.upcomingPlans[0].reviewVersion);
      assert.deepStrictEqual([verified.status, verified.body.verified], [200, true]);
      assert.strictEqual((yield* store.listPlans({ patientId: wayan.id }))[0]?.status, "planned");

      const removed = yield* call(`${path}/removed`, {
        method: "PUT",
        body: { removed: true, reviewVersion: verified.body.reviewVersion },
      });
      assert.deepStrictEqual((yield* call(`/api/med/patients/${wayan.id}`)).body.upcomingPlans, []);
      yield* call(`${path}/removed`, {
        method: "PUT",
        body: { removed: false, reviewVersion: removed.body.reviewVersion },
      });
      assert.lengthOf((yield* call(`/api/med/patients/${wayan.id}`)).body.upcomingPlans, 1);

      // The patient's page says how many drafts each note still holds, which is what it offers to verify.
      assert.deepInclude((yield* call(`/api/med/patients/${wayan.id}`)).body.notes[0], {
        id: note.id,
        draftLabs: 1,
        draftPlans: 0,
      });
      // Verifying a note needs the rows the page showed; none named is none verified.
      const verifyNote = (noteId: string, body: unknown) =>
        call(`/api/med/notes/${noteId}/verify`, { method: "POST", body });
      assert.strictEqual((yield* verifyNote(note.id, undefined)).status, 400);
      assert.strictEqual((yield* verifyNote(note.id, { labIds: [], planIds: [] })).status, 400);
      assert.deepInclude((yield* verifyNote(note.id, { labs: [], plans: [] })).body, {
        labsVerified: 0,
      });
      const shown = (yield* call(`/api/med/patients/${wayan.id}`)).body.notes[0].draftLabRows;
      const selection = {
        labs: [{ id: shown[0].id, reviewVersion: shown[0].reviewVersion }],
        plans: [],
      };
      const rows = { labIds: [shown[0].id], planIds: [] };
      const whole = yield* verifyNote(note.id, selection);
      assert.strictEqual(whole.status, 200);
      assert.deepInclude(whole.body, {
        labsVerified: 1,
        plansPlanned: 0,
        patientActivated: false,
        ...rows,
      });
      const back = yield* call(`/api/med/notes/${note.id}/unverify`, {
        method: "POST",
        body: whole.body.reviewed,
      });
      assert.deepStrictEqual([back.status, back.body], [200, rows]);
      assert.strictEqual((yield* store.listLabs({ patientId: wayan.id }))[0]?.status, "draft");
      assert.strictEqual((yield* verifyNote(note.id, selection)).status, 409);

      // A question marked as handled leaves Needs you and stays on the note.
      const handle = (handled: boolean, reviewVersion: string) =>
        call(`/api/med/notes/${note.id}/question-handled`, {
          method: "PUT",
          body: { handled, reviewVersion },
        });
      const refreshed = (yield* call(`/api/med/patients/${wayan.id}`)).body.notes[0].draftLabRows;
      const againVerified = yield* verifyNote(note.id, {
        labs: [{ id: refreshed[0].id, reviewVersion: refreshed[0].reviewVersion }],
        plans: [],
      });
      assert.strictEqual(againVerified.status, 200);
      const oldUndo = yield* call(`/api/med/notes/${note.id}/unverify`, {
        method: "POST",
        body: whole.body.reviewed,
      });
      assert.strictEqual(oldUndo.status, 409);
      assert.strictEqual((yield* call("/api/med/counts")).body.needsYou, 1);
      const latest = (yield* store.getPatientHome(wayan.id)).notes[0]!;
      const answered = yield* handle(true, latest.reviewVersion);
      assert.isTrue(answered.body.handled);
      assert.strictEqual((yield* call("/api/med/counts")).body.needsYou, 0);
      const handledNote = (yield* call(`/api/med/patients/${wayan.id}`)).body.notes[0];
      assert.strictEqual(handledNote.needsYou, "Is the unit mg/dL?");
      assert.isString(handledNote.needsYouHandledAt);
      yield* handle(false, answered.body.reviewVersion);
      assert.strictEqual((yield* call("/api/med/counts")).body.needsYou, 1);

      const inInbox = yield* verifyNote(inboxNote.id, { labs: [], plans: [] });
      assert.deepStrictEqual(
        [inInbox.status, inInbox.body.reason],
        [422, `Note ${inboxNote.id} is in the Inbox; move it to a patient before verifying it.`],
      );

      const stale = yield* call(`/api/med/notes/${note.id}/inbox`, {
        method: "POST",
        body: { reviewVersion: note.reviewVersion },
      });
      assert.strictEqual(stale.status, 409);
      const fresh = (yield* store.getPatientHome(wayan.id)).notes[0]!;
      const moved = yield* call(`/api/med/notes/${note.id}/inbox`, {
        method: "POST",
        body: { reviewVersion: fresh.reviewVersion },
      });
      assert.deepStrictEqual([moved.status, moved.body], [200, { noteId: note.id }]);
      assert.deepStrictEqual(
        (yield* store.listLabs({ inbox: true })).map((lab) => [lab.valueText, lab.status]),
        [["78", "draft"]],
      );
      const again = yield* call(`/api/med/notes/${note.id}/inbox`, {
        method: "POST",
        body: {
          reviewVersion: (yield* store.listNeedsYou()).inbox.find((item) => item.id === note.id)!
            .reviewVersion,
        },
      });
      assert.deepStrictEqual(
        [again.status, again.body.reason],
        [422, `Note ${note.id} is already in the Inbox.`],
      );
      const missing = yield* call("/api/med/notes/no-such-note/inbox", {
        method: "POST",
        body: { reviewVersion: "missing" },
      });
      assert.deepStrictEqual(
        [missing.status, missing.body],
        [404, { _tag: "MedRowNotFoundError", row: "note", id: "no-such-note" }],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects stale or missing reviews before archiving, unlinking or correcting", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const patient = "/api/med/patients/" + wayan.id;
      const link = yield* store.getThreadIdentity("thread-1");
      const [lab] = yield* store.listLabs({ patientId: wayan.id });
      const patch = (path: string, body: object) => call(path, { method: "PATCH", body });
      const path = "/api/med/labs/" + lab!.id;
      const change = { reviewVersion: lab!.reviewVersion, value: 87 };
      assert.strictEqual((yield* patch(path, change)).status, 200);
      assert.strictEqual((yield* patch(path, { ...change, value: 90 })).status, 409);
      assert.strictEqual((yield* patch(path, { value: 91 })).status, 400);
      assert.strictEqual((yield* store.listLabs({ patientId: wayan.id }))[0]!.value, 87);
      const reviewVersion = wayan.reviewVersion;
      assert.strictEqual((yield* patch(patient, { reviewVersion, name: "Example B" })).status, 200);
      assert.strictEqual((yield* patch(patient, { reviewVersion, archived: true })).status, 409);
      assert.strictEqual((yield* patch(patient, { archived: true })).status, 400);
      const unlink = {
        confirmed: true,
        threadId: "thread-1",
        threadVersion: link.threadVersion,
        patientId: wayan.id,
      };
      assert.strictEqual(
        (yield* call("/api/med/identity/unlink", {
          method: "POST",
          body: { ...unlink, patientVersion: reviewVersion },
        })).status,
        409,
      );
      assert.strictEqual(
        (yield* call("/api/med/identity/unlink", { method: "POST", body: unlink })).status,
        400,
      );
      assert.strictEqual((yield* store.getThreadIdentity("thread-1")).patient?.name, "Example B");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("edits a patient's details, archives and brings back, and keeps URNs apart", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, made } = yield* seed(store);
      const call = yield* serve(store, BOTH_SCOPES);
      const edit = Effect.fnUntraced(function* (patientId: string, body: object) {
        const reviewVersion =
          patientId === "no-such-patient"
            ? "missing"
            : (yield* store.getPatient(patientId)).reviewVersion;
        return yield* call(`/api/med/patients/${patientId}`, {
          method: "PATCH",
          body: { ...body, reviewVersion },
        });
      });

      const edited = yield* edit(wayan.id, {
        name: "I Wayan Sudarma, S.H.",
        urn: "00-45-67-90",
        sex: null,
        dateOfBirth: "1968-03-03",
        diagnoses: "Ischemic stroke\nHypertension",
        alsoWrittenAs: ["Pak Wayan"],
      });
      assert.strictEqual(edited.status, 200);
      assert.deepInclude(edited.body, {
        id: wayan.id,
        name: "I Wayan Sudarma, S.H.",
        urn: "00-45-67-90",
        sex: null,
        dateOfBirth: "1968-03-03",
        diagnoses: "Ischemic stroke\nHypertension",
        alsoWrittenAs: ["Pak Wayan"],
        status: "new",
      });

      assert.strictEqual((yield* edit(wayan.id, { archived: true })).body.status, "archived");
      assert.strictEqual((yield* call("/api/med/counts")).body.patients, 2);
      assert.strictEqual((yield* edit(wayan.id, { archived: false })).body.status, "new");
      assert.strictEqual((yield* call("/api/med/counts")).body.patients, 3);
      // An undo takes off the one spelling its edit added, and leaves the others.
      assert.deepStrictEqual(
        (yield* edit(wayan.id, { addSpellings: ["Wyn"], removeSpellings: ["pak wayan"] })).body
          .alsoWrittenAs,
        ["Wyn"],
      );
      assert.deepStrictEqual(
        (yield* edit(wayan.id, { addSpellings: ["Pak Wayan"], removeSpellings: ["Wyn"] })).body
          .alsoWrittenAs,
        ["Pak Wayan"],
      );
      const noKey = yield* edit(made.id, { urn: "---" });
      assert.deepStrictEqual([noKey.status, noKey.body.reason], [422, "urn must not be blank."]);

      const taken = yield* edit(made.id, { urn: "00 45 67 90" });
      assert.deepStrictEqual(
        [taken.status, taken.body],
        [
          409,
          {
            _tag: "MedUrnTakenError",
            patientId: wayan.id,
            patientName: "I Wayan Sudarma, S.H.",
          },
        ],
      );
      const badDate = yield* edit(made.id, { dateOfBirth: "1968" });
      assert.deepStrictEqual(
        [badDate.status, badDate.body.reason],
        [422, "dateOfBirth must be a calendar date written as YYYY-MM-DD."],
      );
      assert.strictEqual(
        (yield* edit(made.id, { name: " " })).body.reason,
        "name must not be blank.",
      );
      assert.strictEqual((yield* edit(made.id, { archived: "yes" })).status, 400);
      assert.strictEqual((yield* edit("no-such-patient", { name: "Nobody" })).status, 404);
      assert.deepInclude(yield* store.getPatient(made.id), { name: "Ni Made Ayu", urn: null });
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps what a change carries, and whose URN was taken, out of every span", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, made } = yield* seed(store);
      const spans: Array<Tracer.NativeSpan> = [];
      const call = yield* serve(
        store,
        BOTH_SCOPES,
        Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        }),
      );
      const secret = "Sekarwangi";
      const lab = (yield* store.listLabs({ patientId: wayan.id }))[0]!;
      const plan = (yield* store.listPlans({ patientId: wayan.id }))[0]!;

      yield* call(`/api/med/patients/${wayan.id}`, {
        method: "PATCH",
        body: {
          reviewVersion: wayan.reviewVersion,
          name: `Ni Luh ${secret}`,
          urn: "00-55-66-77",
          diagnoses: `${secret}: migraine`,
        },
      });
      const taken = yield* call(`/api/med/patients/${made.id}`, {
        method: "PATCH",
        body: { reviewVersion: made.reviewVersion, urn: "00-55-66-77" },
      });
      assert.strictEqual(taken.body.patientName, `Ni Luh ${secret}`);
      yield* call(`/api/med/labs/${lab.id}`, {
        method: "PATCH",
        body: { reviewVersion: lab.reviewVersion, value: 87, valueText: `87 (${secret})` },
      });
      yield* call(`/api/med/labs/${lab.id}`, {
        method: "PATCH",
        body: {
          reviewVersion: (yield* store.listLabs({ patientId: wayan.id }))[0]!.reviewVersion,
          collected: `when ${secret} came`,
        },
      });
      yield* call(`/api/med/labs/${lab.id}`, {
        method: "PATCH",
        body: { reviewVersion: lab.reviewVersion, value: secret },
      });
      yield* call(`/api/med/plans/${plan.id}`, {
        method: "PATCH",
        body: {
          reviewVersion: plan.reviewVersion,
          title: `Visit of ${secret}`,
          doneOn: `the day ${secret} came`,
        },
      });

      const recorded = JSON.stringify(
        spans.map((span) => ({
          name: span.name,
          attributes: Object.fromEntries(span.attributes),
          events: span.events,
          exit:
            span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
              ? Cause.pretty(span.status.exit.cause)
              : "",
        })),
      );
      const names = spans.map((span) => span.name);
      assert.include(names, "PatientStore.updatePatient");
      assert.include(names, "PatientStore.correctLab");
      assert.include(names, "med.patients.updatePlan");
      assert.notInclude(recorded, secret);
      assert.notInclude(recorded, "00-55-66-77");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "serves the directory, a patient's home and what waits, with the contract's fields",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const { wayan, made, ketut, note, inboxNote } = yield* seed(store);
        const get = yield* serve(store, [AuthOrchestrationReadScope]);
        const wayanSummary = {
          id: wayan.id,
          reviewVersion: wayan.reviewVersion,
          name: "I Wayan Sudarma",
          urn: "00-45-67-89",
          status: "new",
          alsoWrittenAs: ["Pak Yan"],
          lastChatAt: note.updatedAt,
        };
        const waitingNote = {
          id: note.id,
          reviewVersion: note.reviewVersion,
          hasDocument: false,
          kind: "chat",
          threadId: "thread-1",
          title: "Labs 6 Nov",
          date: "2026-11-06",
          summary: "LDL saved as a draft",
          needsYou: "Is the unit mg/dL?",
          needsYouHandledAt: null,
        };
        const stored = (yield* store.listPlans({ patientId: wayan.id }))[0];
        const lab = (yield* store.listLabs({ patientId: wayan.id }))[0]!;
        const inboxPlan = (yield* store.listPlans({ inbox: true }))[0]!;
        const visit = {
          id: stored?.id,
          noteId: note.id,
          reviewVersion: stored?.reviewVersion,
          patientId: wayan.id,
          title: "Clinic visit",
          due: "2026-11-14",
          type: "follow_up",
          status: "draft",
          doneOn: null,
          updatedAt: stored?.updatedAt,
        };
        // A waiting note lists its drafts, each named enough to know which row it is.
        const drafts = {
          draftLabs: 1,
          draftPlans: 1,
          draftLabRows: [
            {
              id: lab.id,
              noteId: note.id,
              reviewVersion: lab.reviewVersion,
              testName: "LDL cholesterol",
              testAsWritten: "LDL",
              value: 78,
              valueText: "78",
              unit: "mg/dL",
              referenceRange: "",
              flag: null,
              lab: "Example Lab",
              collected: "2026-11-06",
            },
          ],
          draftPlanRows: [
            {
              id: stored?.id,
              noteId: note.id,
              reviewVersion: stored?.reviewVersion,
              title: "Clinic visit",
              due: "2026-11-14",
            },
          ],
        };
        const madeLinkedAt = (yield* store.getPatientHome(made.id)).threads[0]?.linkedAt;
        assert.isTrue(madeLinkedAt !== undefined && madeLinkedAt > note.updatedAt);

        // Latest chat first; a patient with no chat has no last chat and comes after them.
        const directory = yield* get("/api/med/patients");
        assert.strictEqual(directory.status, 200);
        assert.deepStrictEqual(directory.body.patients, [
          {
            id: made.id,
            reviewVersion: made.reviewVersion,
            name: "Ni Made Ayu",
            urn: null,
            status: "new",
            alsoWrittenAs: [],
            lastChatAt: madeLinkedAt,
          },
          wayanSummary,
          {
            id: ketut.id,
            reviewVersion: ketut.reviewVersion,
            name: "Ketut Rai",
            urn: null,
            status: "new",
            alsoWrittenAs: [],
            lastChatAt: null,
          },
        ]);

        // The patient home includes diagnoses and links back to a thread, never a local file path.
        assert.deepStrictEqual((yield* get(`/api/med/patients/${wayan.id}`)).body, {
          patient: {
            ...wayanSummary,
            sex: "male",
            dateOfBirth: "1968-03-02",
            diagnoses: "Ischemic stroke",
          },
          notes: [{ ...waitingNote, ...drafts }],
          threads: [{ threadId: "thread-1", linkedAt: note.updatedAt }],
          draftLabs: 1,
          draftPlans: 1,
          verifiedLabs: [],
          upcomingPlans: [visit],
        });
        // A chat that filed nothing is still one of the patient's chats.
        assert.deepInclude((yield* get(`/api/med/patients/${made.id}`)).body, {
          notes: [],
          threads: [{ threadId: "thread-3", linkedAt: madeLinkedAt }],
        });
        const missing = yield* get("/api/med/patients/no-such-patient");
        assert.deepStrictEqual(
          [missing.status, missing.body],
          [404, { _tag: "MedPatientNotFoundError", patientId: "no-such-patient" }],
        );

        assert.deepStrictEqual((yield* get("/api/med/needs-you")).body, {
          inbox: [
            {
              id: inboxNote.id,
              reviewVersion: inboxNote.reviewVersion,
              hasDocument: false,
              kind: "chat",
              threadId: "thread-2",
              title: "Unknown patient",
              date: "2026-11-10",
              summary: "",
              needsYou: "Named only as Ketut.",
              needsYouHandledAt: null,
              draftLabs: 0,
              draftPlans: 1,
              draftLabRows: [],
              draftPlanRows: [
                {
                  id: inboxPlan.id,
                  noteId: inboxNote.id,
                  reviewVersion: inboxPlan.reviewVersion,
                  title: "EEG",
                  due: "2026-11-12",
                },
              ],
            },
          ],
          patients: [
            {
              patient: wayanSummary,
              draftLabs: 1,
              draftPlans: 1,
              notes: [{ ...waitingNote, ...drafts }],
            },
          ],
        });

        const upcoming = yield* get("/api/med/upcoming");
        assert.deepStrictEqual(
          upcoming.body.plans.map((plan: Record<string, unknown>) => [
            plan.due,
            plan.title,
            plan.patientName,
            plan.patientUrn,
            plan.patientId,
            plan.type,
            plan.status,
          ]),
          [
            ["2026-11-12", "EEG", null, null, null, "procedure", "draft"],
            [
              "2026-11-14",
              "Clinic visit",
              "I Wayan Sudarma",
              "00-45-67-89",
              wayan.id,
              "follow_up",
              "draft",
            ],
          ],
        );

        assert.deepStrictEqual((yield* get("/api/med/counts")).body, {
          inbox: 1,
          patients: 3,
          needsYou: 1,
          upcoming: 2,
        });
        assert.deepStrictEqual((yield* get("/api/med/threads/thread-3/patient")).body, {
          patient: { id: made.id, name: "Ni Made Ayu" },
        });
        // Every linked thread in one answer, for the sidebar: the Inbox chat (thread-2) has none.
        assert.deepStrictEqual((yield* get("/api/med/thread-patients")).body, {
          links: [
            {
              threadId: "thread-1",
              patientId: wayan.id,
              name: "I Wayan Sudarma",
              urn: "00-45-67-89",
            },
            { threadId: "thread-3", patientId: made.id, name: "Ni Made Ayu", urn: null },
          ],
        });
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect("serves a patient's record with every lab as stored and an English test name", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { wayan, note } = yield* seed(store);
      const earlier = yield* store.fileFromThread({
        threadId: "thread-4",
        patientId: null,
        title: "Labs 16 Oct",
        date: "2026-10-16",
        labs: [
          {
            testAsWritten: "Anti-dsDNA",
            value: null,
            valueText: "negative",
            collected: "2026-10-16",
          },
          {
            testAsWritten: "Kolesterol LDL",
            value: 2.6,
            unit: "mmol/L",
            referenceRange: "< 2.6",
            flag: "high",
            collected: "2026-10-16",
          },
        ],
      });
      yield* store.confirmIdentity({
        threadId: "thread-4",
        threadVersion: null,
        noteId: earlier.note.id,
        noteVersion: earlier.note.reviewVersion,
        target: { patientId: wayan.id, patientVersion: wayan.reviewVersion },
      });
      yield* store.verifyNote(earlier.note.id);
      const stored = yield* store.getPatientRecord({ patientId: wayan.id });
      const get = yield* serve(store, [AuthOrchestrationReadScope]);

      const record = (yield* get(`/api/med/patients/${wayan.id}/record`)).body;
      const home = (yield* get(`/api/med/patients/${wayan.id}`)).body;
      assert.deepStrictEqual(
        home.verifiedLabs.map((lab: Record<string, unknown>) => [
          lab.testName,
          lab.valueText,
          lab.noteId,
          lab.status,
        ]),
        record.labs
          .filter((lab: Record<string, unknown>) => lab.status === "verified")
          .map((lab: Record<string, unknown>) => [
            lab.testName,
            lab.valueText,
            lab.noteId,
            lab.status,
          ]),
      );
      assert.strictEqual("revisions" in home.verifiedLabs[0], false);
      assert.deepInclude(record.patient, {
        id: wayan.id,
        name: "I Wayan Sudarma",
        sex: "male",
        dateOfBirth: "1968-03-02",
        diagnoses: "Ischemic stroke",
      });
      // Oldest first. The catalogue row was named by the sheet that filed it last here, in
      // Indonesian or English; a known Test ID reads the same either way, an unknown test as written.
      const ldlTest = stored.labs.find((lab) => lab.testId === "ldl")?.labTestId;
      assert.deepStrictEqual(
        record.labs.map((lab: Record<string, unknown>) => [
          lab.collected,
          lab.testName,
          lab.testId,
          lab.labTestId === ldlTest,
          lab.valueText,
          lab.unit,
          lab.referenceRange,
          lab.flag,
          lab.status,
          lab.isBaseline,
          lab.noteId,
        ]),
        [
          [
            "2026-10-16",
            "Anti-dsDNA",
            null,
            false,
            "negative",
            "",
            "",
            null,
            "verified",
            false,
            earlier.note.id,
          ],
          [
            "2026-10-16",
            "LDL cholesterol",
            "ldl",
            true,
            "2.6",
            "mmol/L",
            "< 2.6",
            "high",
            "verified",
            true,
            earlier.note.id,
          ],
          [
            "2026-11-06",
            "LDL cholesterol",
            "ldl",
            true,
            "78",
            "mg/dL",
            "",
            null,
            "draft",
            false,
            note.id,
          ],
        ],
      );
      // A draft is never compared, even if this patient has a verified baseline.
      const draft = stored.labs.at(-1)!;
      assert.deepInclude(record.labs.at(-1), {
        value: 78,
        valueInBaselineUnit: null,
        changeFromBaseline: null,
        changePercent: null,
        changeUnit: null,
        notCompared: null,
      });
      yield* store.setLabVerified({
        labId: draft.id,
        verified: true,
        reviewVersion: draft.reviewVersion,
      });
      const latest = (yield* store.getPatientRecord({ patientId: wayan.id })).labs.at(-1);
      const verified = (yield* get(`/api/med/patients/${wayan.id}/record`)).body;
      // The route passes on the store's comparison and computes none.
      assert.isTrue(latest?.valueInBaselineUnit != null && latest.changeFromBaseline != null);
      assert.deepInclude(verified.labs.at(-1), {
        value: 78,
        valueInBaselineUnit: latest?.valueInBaselineUnit,
        changeFromBaseline: latest?.changeFromBaseline,
        changePercent: latest?.changePercent,
        changeUnit: "mmol/L",
        notCompared: null,
      });
      assert.deepStrictEqual(
        record.plans.map((plan: Record<string, unknown>) => [plan.title, plan.due, plan.status]),
        [["Clinic visit", "2026-11-14", "draft"]],
      );
      assert.deepStrictEqual(
        record.notes.map((entry: Record<string, unknown>) => [entry.date, entry.title]),
        [
          ["2026-11-06", "Labs 6 Nov"],
          ["2026-10-16", "Labs 16 Oct"],
        ],
      );
      assert.notProperty(record.notes[0], "files");
      assert.strictEqual(record.notes[0].kind, stored.notes[0]?.kind);
    }).pipe(Effect.provide(layerStore)),
  );
});
