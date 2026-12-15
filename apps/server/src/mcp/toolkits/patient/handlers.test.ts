import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as MedDatabase from "../../../med/MedDatabase.ts";
import * as PatientStore from "../../../med/PatientStore.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { PatientToolkit } from "./tools.ts";

type Tools = typeof PatientToolkit.tools;

// The tools as the server registers them, so a call is decoded and refused as an agent's is.
const layerPatientTools = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-tools-test-" });
    return McpHttpServer.layerPatientToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        Layer.mergeAll(
          PatientStore.layer.pipe(
            Layer.provide(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
          ),
          liveThreadsLayer,
          McpProviderSessions.layer,
        ),
      ),
    );
  }),
);

const scope = (
  thread: McpInvocationContext.McpInvocationScope["thread"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:patients"),
  requestNamespace: "provider:patients",
  thread,
  client:
    thread === undefined
      ? { sessionId: "session-1", label: "Outside client", access: "full-access" }
      : undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const from = (threadId: string) =>
  scope({
    threadId: ThreadId.make(threadId),
    providerSessionId: "provider:patients",
    providerInstanceId: ProviderInstanceId.make("codex"),
  });

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "patient-tools-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "patient-tools-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const approvalClient = (elicit: McpSchema.McpReverseClient["elicit"]) =>
  McpSchema.McpServerClient.of({
    ...client,
    clientCapabilities: { elicitation: {} },
    initializePayload: { ...client.initializePayload, capabilities: { elicitation: {} } },
    getClient: Effect.succeed({
      listRoots: () => Effect.die("unused"),
      createMessage: () => Effect.die("unused"),
      elicit,
    }),
  });

interface Refusal {
  readonly code?: string;
  readonly message?: string;
}

/** What the agent of a thread reads back from one call: the result, or a refusal's text. */
const callWith = (
  name: string,
  params: Record<string, unknown>,
  caller: McpInvocationContext.McpInvocationScope,
  session = client,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name, arguments: params })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, session),
      );
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { isError: result.isError === true, text };
  });

const call = <Name extends keyof Tools & string>(
  name: Name,
  params: Tool.Parameters<Tools[Name]>,
  caller = from("thread-1"),
  session = client,
) =>
  callWith(name, params, caller, session).pipe(
    Effect.map(({ text }) => JSON.parse(text) as Tool.SuccessEncoded<Tools[Name]> & Refusal),
  );

const approvingDoctor = Effect.gen(function* () {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
  const questions: string[] = [];
  const session = approvalClient(({ message }) => {
    questions.push(message);
    return sessions
      .answerApprovalRequests(ThreadId.make("thread-1"), message, true)
      .pipe(Effect.as({ action: "accept" as const }));
  });
  return {
    questions,
    verify: (reviewRef?: string | null) =>
      call("patient_verify", reviewRef ? { reviewRef } : {}, from("thread-1"), session),
  };
});

/** What the protocol answers a call whose arguments do not fit the tool, before any handler runs. */
const invalidParams = (
  name: keyof Tools & string,
  params: Record<string, unknown>,
  caller = from("thread-1"),
) =>
  callWith(name, params, caller).pipe(
    Effect.match({ onFailure: (error) => error.message, onSuccess: () => "accepted" }),
  );

const linkedPatient = (threadId: string) =>
  PatientStore.PatientStore.pipe(
    Effect.flatMap((store) => store.getThreadPatient(threadId)),
    Effect.map(Option.map((patient) => patient.id)),
    Effect.map(Option.getOrNull),
  );

const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
const notLinkedTo = (patientId: string) =>
  `This thread is not linked to patient ${patientId}; find the patient by URN, create them from a URN, or file to the Inbox.`;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("patient tools", (it) => {
  it.effect("patient_find links the thread on a URN match only, and says when it relinks", () =>
    Effect.gen(function* () {
      const wayan = yield* call(
        "patient_create",
        { name: "I Wayan Sudarma", urn: "00-12-34-56", sex: "male" },
        from("thread-0"),
      );
      const made = yield* call(
        "patient_create",
        { name: "Ni Made Ayu", urn: "00-77-88-99" },
        from("thread-0"),
      );
      const summary = {
        patientId: wayan.patientId,
        name: "I Wayan Sudarma",
        urn: "00-12-34-56",
        status: "new",
      };

      const unlinked = { match: null, candidates: [], relinkedFrom: null, linked: null };
      expect(yield* call("patient_find", {})).toEqual(unlinked);
      expect(yield* call("patient_find", { name: "wayan" })).toEqual({
        ...unlinked,
        candidates: [summary],
      });
      expect(yield* call("patient_find", { urn: "99-99" })).toEqual(unlinked);
      expect(yield* linkedPatient("thread-1")).toBeNull();

      const matched = { match: summary, candidates: [], relinkedFrom: null, linked: summary };
      expect(yield* call("patient_find", { urn: "00123456" })).toEqual(matched);
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect(yield* call("patient_find", { urn: "00 12 34 56" })).toEqual(matched);
      // A name never links, and the reply still says whom the thread is linked to.
      expect(yield* call("patient_find", { name: "made" })).toEqual({
        match: null,
        candidates: [
          { ...summary, patientId: made.patientId, name: "Ni Made Ayu", urn: "00-77-88-99" },
        ],
        relinkedFrom: null,
        linked: summary,
      });
      expect(yield* call("patient_find", { urn: "99-99" })).toEqual({
        ...unlinked,
        linked: summary,
      });

      const conflict = { urn: "00-77-88-99", name: "I Wayan Sudarma" };
      const refused = yield* call("patient_find", conflict);
      expect(refused.code).toBe("invalid_request");
      expect(refused.message).toContain("Inbox");
      expect(refused.message).not.toContain(conflict.name);
      expect(refused.message).not.toContain(conflict.urn);
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect(
        yield* call("patient_file", {
          patientId: "inbox",
          title: "Unknown patient",
          needsYou: "The name and URN disagree.",
        }),
      ).toMatchObject({ patientId: null });
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect((yield* call("patient_find", conflict, from("thread-7"))).code).toBe(
        "invalid_request",
      );
      expect(yield* linkedPatient("thread-7")).toBeNull();

      expect(yield* call("patient_find", { urn: "00-77-88-99" })).toMatchObject({
        match: { patientId: made.patientId },
        relinkedFrom: { patientId: wayan.patientId, name: "I Wayan Sudarma" },
        linked: { patientId: made.patientId },
      });
      expect(yield* linkedPatient("thread-1")).toBe(made.patientId);
      // No arguments: only whom this thread is linked to, and another thread's link is its own.
      const linkedToMade = {
        ...unlinked,
        linked: { ...summary, patientId: made.patientId, name: "Ni Made Ayu", urn: "00-77-88-99" },
      };
      expect(yield* call("patient_find", {})).toEqual(linkedToMade);
      expect(yield* call("patient_find", { urn: " ", name: "" })).toEqual(linkedToMade);
      expect(yield* call("patient_find", {}, from("thread-7"))).toEqual(unlinked);
      expect(yield* linkedPatient("thread-1")).toBe(made.patientId);
      yield* call("patient_update", { patientId: made.patientId, addSpelling: "Made A." });
      expect(
        yield* call("patient_find", { urn: "00778899", name: " made   A. " }, from("thread-7")),
      ).toMatchObject({
        linked: { patientId: made.patientId },
      });
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_create needs a new URN and links the thread to the patient it creates", () =>
    Effect.gen(function* () {
      const wayan = yield* call("patient_create", { name: "Wayan Sudarma", urn: "00-12-34-56" });
      expect(wayan).toMatchObject({
        name: "Wayan Sudarma",
        urn: "00-12-34-56",
        status: "new",
        alsoWrittenAs: [],
        relinkedFrom: null,
      });
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);

      expect(yield* invalidParams("patient_create", { name: "Made" })).toContain("urn");
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect(yield* call("patient_create", { name: "Made", urn: " - " })).toMatchObject({
        code: "invalid_request",
        message: "urn must not be blank.",
      });

      const made = yield* call("patient_create", { name: "Made", urn: "00-77-88-99" });
      expect(made.relinkedFrom).toEqual({ patientId: wayan.patientId, name: "Wayan Sudarma" });
      expect(yield* linkedPatient("thread-1")).toBe(made.patientId);

      const taken = {
        code: "invalid_request",
        message: `URN 00-12-34-56 belongs to patient ${wayan.patientId} (Wayan Sudarma, new). Nothing was changed; find that patient by this URN to file for them.`,
      };
      expect(yield* call("patient_create", { name: "Someone", urn: "00 12 34 56" })).toMatchObject(
        taken,
      );
      expect(
        yield* call("patient_update", { patientId: made.patientId, urn: "00123456" }),
      ).toMatchObject(taken);
      expect(yield* linkedPatient("thread-1")).toBe(made.patientId);
      expect(
        yield* call("patient_update", {
          patientId: made.patientId,
          name: "Ni Made Ayu",
          diagnoses: "Migraine",
          addSpelling: "Bu Made",
        }),
      ).toMatchObject({
        patientId: made.patientId,
        name: "Ni Made Ayu",
        diagnoses: "Migraine",
        alsoWrittenAs: ["Made", "Bu Made"],
      });
      expect(yield* call("patient_update", { patientId: "missing", name: "X" })).toMatchObject({
        code: "invalid_request",
        message: "No patient has the id missing.",
      });
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_file files to a patient only from a thread linked to that patient", () =>
    Effect.gen(function* () {
      const wayan = yield* call(
        "patient_create",
        { name: "Wayan Sudarma", urn: "00-12-34-56" },
        from("thread-0"),
      );
      const made = yield* call(
        "patient_create",
        { name: "Made Sudarma", urn: "00-77-88-99" },
        from("thread-0"),
      );
      const file = (patientId: string) =>
        call("patient_file", { patientId, title: "Visit", labs: [ldl] });

      // A name search only offers candidates; filing to one of their ids is refused.
      const { candidates } = yield* call("patient_find", { name: "sudarma" });
      expect(candidates).toHaveLength(2);
      expect(yield* file(wayan.patientId)).toMatchObject({
        code: "invalid_request",
        message: notLinkedTo(wayan.patientId),
      });
      expect(yield* linkedPatient("thread-1")).toBeNull();

      const edit = () =>
        call("patient_update", { patientId: made.patientId, diagnoses: "Unexpected" });
      expect(yield* edit()).toMatchObject({ code: "invalid_request" });
      // Linked to Wayan by URN, the thread files to Wayan, and filing to Made is refused.
      yield* call("patient_find", { urn: "00-12-34-56" });
      expect(yield* edit()).toMatchObject({ code: "invalid_request" });
      expect(yield* file(wayan.patientId)).toMatchObject({ patientId: wayan.patientId });
      expect(yield* file(made.patientId)).toMatchObject({
        code: "invalid_request",
        message: notLinkedTo(made.patientId),
      });
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect(yield* call("patient_record", { patientId: made.patientId })).toMatchObject({
        patient: { diagnoses: "" },
        labs: [],
        notes: [],
      });

      // The Inbox takes a filing from any thread, and leaves the link as it is.
      expect(yield* file("inbox")).toMatchObject({ patientId: null });
      expect(yield* linkedPatient("thread-1")).toBe(wayan.patientId);
      expect(
        yield* call(
          "patient_file",
          { patientId: "inbox", title: "Unknown patient" },
          from("thread-9"),
        ),
      ).toMatchObject({ patientId: null });
      expect(yield* linkedPatient("thread-9")).toBeNull();
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_file files drafts and says what each lab was compared with", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const sheet = { name: "lipid-panel.pdf", path: "patient-files/lipid-panel.pdf" };
      const message = {
        patientId,
        title: "Lipid follow-up",
        summary: "LDL down on statin.",
        needsYou: "Is the second LDL fasting?",
        date: "2026-11-11",
        labs: [
          { testAsWritten: "LDL", value: 190, unit: "mg/dL", collected: "2026-01-10" },
          {
            testAsWritten: "LDL",
            value: 2.6,
            valueText: "2,6",
            unit: "mmol/L",
            referenceRange: "< 2,6",
            flag: "normal" as const,
            collected: "2026-04-10",
            lab: "Prodia",
          },
          { testAsWritten: "Anti-dsDNA", valueText: "negative", collected: "2026-04-10" },
        ],
        plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab" as const }],
        files: [sheet],
      };

      const filed = yield* call("patient_file", message);

      expect(filed).toMatchObject({
        patientId,
        labs: [
          {
            testName: "LDL",
            value: 190,
            status: "draft",
            isBaseline: true,
            changePercent: null,
            baseline: null,
            changeUnit: null,
            notCompared: "first_result",
          },
          {
            testId: "ldl",
            value: 2.6,
            valueText: "2,6",
            unit: "mmol/L",
            referenceRange: "< 2,6",
            flag: "normal",
            lab: "Prodia",
            status: "draft",
            isBaseline: false,
            baseline: { value: 190, unit: "mg/dL", collected: "2026-01-10" },
            changeUnit: "mg/dL",
            notCompared: null,
          },
          {
            value: null,
            valueText: "negative",
            baseline: null,
            notCompared: "result_has_no_number",
          },
        ],
        plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab", status: "draft" }],
      });
      // Published pair: 2.6 mmol/L is 100 mg/dL; 100 - 190 = -90; -90 / 190 = -47.4 %.
      const later = filed.labs[1];
      expect(Math.abs((later?.valueInBaselineUnit ?? 0) - 100)).toBeLessThan(1);
      expect(Math.abs((later?.changeFromBaseline ?? 0) + 90)).toBeLessThan(1);
      expect(Math.abs((later?.changePercent ?? 0) + 47.4)).toBeLessThan(0.6);

      // The same call again, as after a timeout, files nothing twice.
      const retry = yield* call("patient_file", message);
      expect(retry).toEqual(filed);
      // A later message needs no title; its question is added, until the doctor's answer clears it.
      yield* call("patient_file", { patientId, needsYou: "Confirm the LDL unit." });
      const record = yield* call("patient_record", { patientId });
      expect(record).toMatchObject({
        patient: { patientId, name: "Wayan", status: "new" },
        labs: [{ collected: "2026-01-10" }, { collected: "2026-04-10" }, { value: null }],
        plans: [{ title: "Repeat lipid panel", noteId: filed.noteId }],
        notes: [
          {
            noteId: filed.noteId,
            threadId: "thread-1",
            kind: "chat",
            title: "Lipid follow-up",
            summary: "LDL down on statin.",
            needsYou: "Is the second LDL fasting?\nConfirm the LDL unit.",
            date: "2026-11-11",
            files: [sheet],
          },
        ],
      });
      expect(record.labs).toHaveLength(3);
      expect(record.plans).toHaveLength(1);
      expect((yield* call("patient_record", { patientId, test: "LDL-C" })).labs).toHaveLength(2);
      expect((yield* call("patient_record", { patientId, test: "HbA1c" })).labs).toEqual([]);

      yield* call("patient_file", { patientId, clearNeedsYou: true });
      expect((yield* call("patient_record", { patientId })).notes[0]?.needsYou).toBe("");
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_move_note moves only the calling thread's Inbox note, and links it", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call(
        "patient_create",
        { name: "Wayan Sudarma", urn: "00-12-34-56" },
        from("thread-0"),
      );
      yield* call("patient_file", { patientId, title: "Visit", labs: [ldl] }, from("thread-0"));
      const other = yield* call(
        "patient_file",
        { patientId: "inbox", title: "Another thread's sheet", labs: [ldl] },
        from("thread-2"),
      );

      // Another thread's Inbox note cannot be named, and this thread has none of its own yet.
      expect(
        yield* invalidParams("patient_move_note", { patientId, noteId: other.noteId }),
      ).toContain("noteId");
      expect(yield* call("patient_move_note", { patientId })).toMatchObject({
        code: "invalid_request",
        message: "This thread has no note in the Inbox.",
      });
      expect((yield* call("patient_review", {})).inbox).toMatchObject([{ noteId: other.noteId }]);
      expect(yield* linkedPatient("thread-2")).toBeNull();
      expect(yield* linkedPatient("thread-1")).toBeNull();

      const inbox = yield* call("patient_file", {
        patientId: "inbox",
        title: "Lipid sheet, patient unclear",
        kind: "lab_sheet",
        needsYou: `Named only as Wayan. Candidate: Wayan Sudarma (${patientId}).`,
        labs: [{ ...ldl, value: 200, collected: "2026-01-10" }],
      });
      expect(inbox).toMatchObject({
        patientId: null,
        reviewRef: null,
        labs: [{ isBaseline: false, changeFromBaseline: null, notCompared: "in_inbox" }],
      });
      expect(yield* call("patient_review", {})).toMatchObject({
        inbox: [
          {
            noteId: inbox.noteId,
            kind: "lab_sheet",
            needsYou: `Named only as Wayan. Candidate: Wayan Sudarma (${patientId}).`,
            draftLabs: 1,
            draftPlans: 0,
          },
          { noteId: other.noteId },
        ],
        patients: [{ patientId, name: "Wayan Sudarma", draftLabs: 1, draftPlans: 0 }],
      });
      expect(yield* call("patient_verify", {})).toMatchObject({
        code: "invalid_request",
        message:
          "This thread is not linked to a patient; find the patient by URN, or move this thread's Inbox note to a patient, before verifying.",
      });

      expect(yield* call("patient_move_note", { patientId })).toMatchObject({
        noteId: inbox.noteId,
        patientId,
        labs: [{ collected: "2026-01-10", isBaseline: true }],
        relinkedFrom: null,
      });
      expect((yield* call("patient_record", { patientId, test: "ldl" })).labs).toMatchObject([
        { collected: "2026-01-10", value: 200, isBaseline: true, changeFromBaseline: null },
        // Worked by hand: 100 - 200 = -100; -100 / 200 = -50 %.
        { collected: "2026-04-10", value: 100, changeFromBaseline: -100, changePercent: -50 },
      ]);
      expect(yield* linkedPatient("thread-1")).toBe(patientId);
      expect((yield* call("patient_review", {})).inbox).toMatchObject([{ noteId: other.noteId }]);
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect(
    "patient_verify leaves drafts for Needs you without in-app approval, even in Full access",
    () =>
      Effect.gen(function* () {
        const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "02-17" });
        const { reviewRef } = yield* call("patient_file", {
          patientId,
          title: "Visit",
          labs: [ldl],
        });
        const refused = {
          code: "invalid_request",
          message: expect.stringContaining("Needs you"),
        };
        const questions: string[] = [];
        const forged = approvalClient(({ message }) => {
          questions.push(message);
          return Effect.succeed({ action: "accept" });
        });
        const verify = (session: McpSchema.McpServerClient["Service"]) =>
          call("patient_verify", { reviewRef: reviewRef! }, from("thread-1"), session);
        expect(yield* verify(forged)).toMatchObject(refused);
        expect(questions).toEqual([]);
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
        expect(yield* verify(client)).toMatchObject(refused);
        expect(yield* verify(forged)).toMatchObject(refused);
        expect(questions).toHaveLength(1);
        const declined = approvalClient(({ message }) =>
          sessions
            .answerApprovalRequests(ThreadId.make("thread-1"), message, false)
            .pipe(Effect.as({ action: "decline" as const })),
        );
        expect(yield* verify(declined)).toMatchObject(refused);
        expect(yield* call("patient_record", { patientId })).toMatchObject({
          patient: { status: "new" },
          labs: [{ status: "draft" }],
        });
      }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_verify rechecks the exact drafts after the doctor answers in the app", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "02-17" });
      const { reviewRef, labs } = yield* call("patient_file", {
        patientId,
        title: "Visit",
        labs: [ldl],
      });
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
      const threadId = ThreadId.make("thread-1");
      const asked = yield* Deferred.make<string>();
      const answer = yield* Deferred.make<void>();
      const session = approvalClient(({ message }) =>
        Deferred.succeed(asked, message).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.as({ action: "accept" as const }),
        ),
      );
      const pending = yield* call(
        "patient_verify",
        { reviewRef: reviewRef! },
        from(threadId),
        session,
      ).pipe(Effect.forkChild);
      const question = yield* Deferred.await(asked);
      expect((yield* sessions.findApprovalRequest(threadId, question))?.state).toContain(reviewRef);
      expect(yield* call("patient_record", { patientId })).toMatchObject({
        patient: { status: "new" },
        labs: [{ status: "draft" }],
      });
      // The doctor accepts the first question while a second call claims the same approval.
      const duplicate = approvalClient(() =>
        sessions
          .answerApprovalRequests(threadId, question, true)
          .pipe(Effect.as({ action: "accept" as const })),
      );
      expect(
        (yield* call("patient_verify", { reviewRef: reviewRef! }, from(threadId), duplicate))
          .message,
      ).toContain("Needs you");
      yield* call("patient_correct_lab", { labId: labs[0]!.labId, value: 109 });
      yield* Deferred.succeed(answer, undefined);
      expect((yield* Fiber.join(pending)).message).toContain("patient_record");
      expect(yield* sessions.findApprovalRequest(threadId, question)).toBeUndefined();
      const changed = yield* call("patient_record", { patientId });
      expect(changed).toMatchObject({
        patient: { status: "new" },
        labs: [{ status: "draft", value: 109 }],
      });
      const { verify, questions } = yield* approvingDoctor;
      expect((yield* verify(changed.notes[0]!.reviewRef)).labsVerified).toBe(1);
      expect(questions[0]).not.toEqual(question);
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_verify verifies only the calling thread's note for its linked patient", () =>
    Effect.gen(function* () {
      const wayan = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const made = yield* call(
        "patient_create",
        { name: "Made", urn: "00-77-88-99" },
        from("thread-2"),
      );
      const filed = yield* call("patient_file", {
        patientId: wayan.patientId,
        title: "Visit",
        labs: [ldl],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      const other = yield* call(
        "patient_file",
        { patientId: made.patientId, title: "Another chat", labs: [ldl] },
        from("thread-2"),
      );
      const madeIsDraft = { patient: { status: "new" }, labs: [{ status: "draft" }] };

      // Another thread's note for another patient cannot be named, by its id or by its patient.
      expect(yield* invalidParams("patient_verify", { noteId: other.noteId })).toContain("noteId");
      expect(yield* invalidParams("patient_verify", { patientId: made.patientId })).toContain(
        "patientId",
      );
      expect(yield* call("patient_record", { patientId: made.patientId })).toMatchObject(
        madeIsDraft,
      );
      expect(yield* call("patient_record", { patientId: wayan.patientId })).toMatchObject({
        patient: { status: "new" },
        labs: [{ status: "draft" }],
      });

      expect(yield* call("patient_verify", {}, from("thread-9"))).toMatchObject({
        code: "invalid_request",
        message:
          "This thread is not linked to a patient; find the patient by URN, or move this thread's Inbox note to a patient, before verifying.",
      });
      const { questions, verify } = yield* approvingDoctor;
      const missing = yield* verify();
      expect(missing.code).toBe("invalid_request");
      expect(missing.message).toContain("patient_record");
      expect(missing.message).toContain("doctor");
      expect(filed.reviewRef).toBeTruthy();
      expect((yield* verify(other.reviewRef)).code).toBe("invalid_request");
      expect((yield* verify("invalid review")).code).toBe("invalid_request");
      expect(questions).toEqual([]);
      expect(yield* verify(filed.reviewRef)).toEqual({
        labsVerified: 1,
        plansPlanned: 1,
        patientActivated: true,
      });
      expect(questions).toHaveLength(1);
      expect(questions[0]).toContain(filed.reviewRef!.slice(0, 12));
      expect(questions[0]).toContain("Needs you");
      expect(questions[0]).not.toContain(filed.reviewRef);
      expect(questions[0]).not.toMatch(/Wayan|00-12-34-56|Clinic visit|2026-11-25/);
      expect(questions[0]).not.toContain(wayan.patientId);
      expect(questions[0]).not.toContain(filed.noteId);
      expect(yield* call("patient_record", { patientId: wayan.patientId })).toMatchObject({
        patient: { status: "active" },
        labs: [{ testName: "LDL", status: "verified", noteId: filed.noteId }],
        plans: [{ status: "planned" }],
      });
      expect(yield* call("patient_record", { patientId: made.patientId })).toMatchObject(
        madeIsDraft,
      );

      // Linked to Made by URN, this thread has filed nothing for Made, so it verifies nothing.
      yield* call("patient_find", { urn: "00-77-88-99" });
      expect(yield* call("patient_verify", {})).toMatchObject({
        code: "invalid_request",
        message: `This thread has filed no note for patient ${made.patientId}.`,
      });
      expect(yield* call("patient_record", { patientId: made.patientId })).toMatchObject(
        madeIsDraft,
      );
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect(
    "requires the doctor to review the current thread's complete draft set again after changes",
    () =>
      Effect.gen(function* () {
        const first = yield* call("patient_create", { name: "Wayan", urn: "02-17" });
        const patientId = first.patientId;
        const initial = yield* call("patient_file", { patientId, title: "Visit", labs: [ldl] });
        const later = yield* call("patient_file", {
          patientId,
          plans: [{ title: "Visit", due: "2026-12-01", type: "follow_up" }],
        });
        const { verify, questions } = yield* approvingDoctor;
        const record = () => call("patient_record", { patientId });
        // Neither reply showed both rows. Reading a newer record cannot refresh an old approval.
        const both = yield* record();
        expect((yield* verify(initial.reviewRef)).code).toBe("invalid_request");
        expect((yield* verify(later.reviewRef)).code).toBe("invalid_request");
        const filtered = yield* call("patient_record", { patientId, test: "HDL" });
        expect(filtered.notes[0]!.reviewRef).toBeNull();
        const anotherThread = yield* call("patient_record", { patientId }, from("thread-2"));
        expect(anotherThread.notes[0]!.reviewRef).toBeNull();
        expect(both.notes[0]!.reviewRef).toBeTruthy();
        expect(both.notes[0]!.reviewRef).not.toContain(patientId);
        expect(both.notes[0]!.reviewRef).not.toContain(initial.noteId);
        yield* call("patient_correct_lab", { labId: initial.labs[0]!.labId, value: 109 });
        const afterLab = yield* record();
        const stale = yield* verify(both.notes[0]!.reviewRef);
        expect(stale.code).toBe("invalid_request");
        expect(stale.message).toContain("patient_record");
        yield* call("patient_update_plan", { planId: later.plans[0]!.planId, due: "2026-12-02" });
        expect((yield* verify(afterLab.notes[0]!.reviewRef)).code).toBe("invalid_request");
        const current = yield* record();
        expect(current).toMatchObject({
          patient: { status: "new" },
          labs: [{ status: "draft", value: 109 }],
          plans: [{ status: "draft", due: "2026-12-02" }],
        });

        // The same thread now has a different patient and a note of its own for them.
        const second = yield* call("patient_create", { name: "Made", urn: "03-18" });
        const other = yield* call("patient_file", {
          patientId: second.patientId,
          title: "Visit",
          labs: [ldl],
        });
        expect((yield* verify(current.notes[0]!.reviewRef)).code).toBe("invalid_request");
        expect(yield* call("patient_record", { patientId: second.patientId })).toMatchObject({
          patient: { status: "new" },
          labs: [{ status: "draft" }],
        });
        yield* call("patient_find", { urn: "02-17" });
        expect((yield* verify(other.reviewRef)).code).toBe("invalid_request");
        expect((yield* verify(current.notes[0]!.reviewRef)).code).toBe("invalid_request");
        expect(questions).toEqual([]);
        const refreshed = yield* record();
        expect(yield* verify(refreshed.notes[0]!.reviewRef)).toEqual({
          labsVerified: 1,
          plansPlanned: 1,
          patientActivated: true,
        });
        expect((yield* verify(refreshed.notes[0]!.reviewRef)).code).toBe("invalid_request");
        expect(questions).toHaveLength(1);
        expect((yield* record()).notes[0]!.reviewRef).toBeNull();
      }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("corrects, removes and closes only what the thread's patient or own notes hold", () =>
    Effect.gen(function* () {
      const wayan = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const made = yield* call(
        "patient_create",
        { name: "Made", urn: "00-77-88-99" },
        from("thread-2"),
      );
      const visit = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const filed = yield* call("patient_file", {
        patientId: wayan.patientId,
        title: "Lipids",
        labs: [
          { ...ldl, value: 190, collected: "2026-01-10" },
          { ...ldl, value: 10 },
        ],
        plans: [visit],
      });
      const other = yield* call(
        "patient_file",
        { patientId: made.patientId, title: "Another chat", labs: [ldl], plans: [visit] },
        from("thread-2"),
      );
      const { verify } = yield* approvingDoctor;
      yield* verify(filed.reviewRef);
      const [first, typo] = filed.labs;
      const plan = filed.plans[0];
      if (first === undefined || typo === undefined || plan === undefined) {
        return expect.unreachable("the filing returns its rows");
      }

      // The sheet says 100, not 10. A corrected result waits for the doctor again.
      expect(
        yield* call("patient_correct_lab", { labId: typo.labId, value: 100, valueText: "100" }),
      ).toMatchObject({
        labId: typo.labId,
        value: 100,
        valueText: "100",
        status: "draft",
        // Worked by hand: 100 - 190 = -90.
        changeFromBaseline: -90,
        baseline: { value: 190, unit: "mg/dL", collected: "2026-01-10" },
      });
      expect(
        yield* call("patient_correct_lab", { labId: typo.labId, collected: "2026-02-30" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "collected must be a calendar date written as YYYY-MM-DD.",
      });
      // A flag filed by mistake is cleared with null; a text that is a number needs its number.
      expect((yield* call("patient_correct_lab", { labId: typo.labId, flag: "high" })).flag).toBe(
        "high",
      );
      expect((yield* call("patient_correct_lab", { labId: typo.labId, flag: null })).flag).toBe(
        null,
      );
      expect(
        yield* call("patient_correct_lab", { labId: typo.labId, valueText: "105" }),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "valueText reads as a number, so send that number in value with it: value and valueText change together.",
      });

      // A question the doctor marked as handled is no longer among what waits for them.
      yield* call("patient_file", { patientId: wayan.patientId, needsYou: "Fasting sample?" });
      const waits = Effect.gen(function* () {
        const review = yield* call("patient_review", {});
        return review.patients.flatMap((patient) =>
          patient.notes.flatMap((note) => (note.noteId === filed.noteId ? [note.needsYou] : [])),
        );
      });
      expect(yield* waits).toEqual(["Fasting sample?"]);
      yield* PatientStore.PatientStore.pipe(
        Effect.flatMap((store) =>
          store.setQuestionHandled({ noteId: filed.noteId, handled: true }),
        ),
      );
      expect(yield* waits).toEqual([""]);
      expect((yield* call("patient_record", { patientId: wayan.patientId })).notes).toContainEqual(
        expect.objectContaining({ noteId: filed.noteId, needsYou: "" }),
      );

      expect(yield* call("patient_remove", { row: "lab", id: first.labId })).toEqual({
        removed: true,
      });
      expect((yield* call("patient_record", { patientId: wayan.patientId })).labs).toMatchObject([
        { labId: typo.labId, isBaseline: true, changeFromBaseline: null },
      ]);
      expect(yield* call("patient_remove", { row: "lab", id: first.labId, restore: true })).toEqual(
        { removed: false },
      );
      yield* call("patient_remove", { row: "plan", id: plan.planId });
      expect((yield* call("patient_record", { patientId: wayan.patientId })).plans).toEqual([]);
      yield* call("patient_remove", { row: "plan", id: plan.planId, restore: true });

      expect(
        yield* call("patient_update_plan", {
          planId: plan.planId,
          status: "done",
          doneOn: "2026-11-20",
        }),
      ).toMatchObject({ planId: plan.planId, status: "done", doneOn: "2026-11-20" });
      expect(
        yield* call("patient_update_plan", { planId: plan.planId, status: "open" }),
      ).toMatchObject({ status: "planned", doneOn: null });
      // An agent's change of a confirmed plan is a draft until the doctor confirms it.
      expect(
        yield* call("patient_update_plan", { planId: plan.planId, due: "2026-12-02" }),
      ).toMatchObject({ due: "2026-12-02", status: "draft" });
      expect(
        yield* call("patient_update_plan", { planId: plan.planId, doneOn: "2026-11-20" }),
      ).toMatchObject({
        code: "invalid_request",
        message: `doneOn is the day a plan was done; plan ${plan.planId} is not done, so send it with status done.`,
      });
      expect(
        yield* invalidParams("patient_update_plan", { planId: plan.planId, status: "planned" }),
      ).toContain("status");
      expect(yield* invalidParams("patient_remove", { row: "note", id: filed.noteId })).toContain(
        "row",
      );

      // Another patient's rows are out of this thread's reach, whatever it is asked to do.
      const theirLab = other.labs[0]?.labId ?? "";
      const theirPlan = other.plans[0]?.planId ?? "";
      const outOfReach = (row: string, id: string) => ({
        code: "invalid_request",
        message: `This thread may change only what is filed for the patient it is linked to or from its own notes; ${row} ${id} is neither.`,
      });
      expect(yield* call("patient_correct_lab", { labId: theirLab, value: 1 })).toMatchObject(
        outOfReach("lab", theirLab),
      );
      expect(yield* call("patient_remove", { row: "lab", id: theirLab })).toMatchObject(
        outOfReach("lab", theirLab),
      );
      expect(yield* call("patient_remove", { row: "plan", id: theirPlan })).toMatchObject(
        outOfReach("plan", theirPlan),
      );
      expect(
        yield* call("patient_update_plan", { planId: theirPlan, status: "cancelled" }),
      ).toMatchObject(outOfReach("plan", theirPlan));
      expect(yield* call("patient_record", { patientId: made.patientId })).toMatchObject({
        labs: [{ labId: theirLab, value: 100, status: "draft" }],
        plans: [{ planId: theirPlan, status: "draft", due: "2026-11-25" }],
      });
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_return_note returns the thread's own note to the Inbox, link untouched", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const filed = yield* call("patient_file", { patientId, title: "Lipids", labs: [ldl] });
      const { verify } = yield* approvingDoctor;
      yield* verify(filed.reviewRef);
      yield* call("patient_find", { urn: "00-12-34-56" }, from("thread-2"));

      expect(yield* invalidParams("patient_return_note", { noteId: filed.noteId })).toContain(
        "noteId",
      );
      expect(yield* call("patient_return_note", {}, from("thread-9"))).toMatchObject({
        code: "invalid_request",
        message:
          "This thread is not linked to a patient; find the patient by URN, or move this thread's Inbox note to a patient, before returning its note.",
      });
      // Linked to the same patient, another thread has no note of its own to return.
      expect(yield* call("patient_return_note", {}, from("thread-2"))).toMatchObject({
        code: "invalid_request",
        message: `This thread has filed no note for patient ${patientId}.`,
      });

      expect(yield* call("patient_return_note", {})).toMatchObject({
        noteId: filed.noteId,
        labs: [{ status: "draft", isBaseline: false, notCompared: "in_inbox" }],
      });
      expect(yield* call("patient_record", { patientId })).toMatchObject({ labs: [], notes: [] });
      expect((yield* call("patient_review", {})).inbox).toMatchObject([{ noteId: filed.noteId }]);
      expect(yield* linkedPatient("thread-1")).toBe(patientId);
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("patient_upcoming lists plans soonest first, without archived patients", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const made = yield* call(
        "patient_create",
        { name: "Made", urn: "00-77-88-99" },
        from("thread-2"),
      );
      const filed = yield* call("patient_file", {
        patientId: wayan.patientId,
        title: "Visit",
        plans: [
          { title: "Repeat lipid panel", due: "2026-12-01", type: "lab" },
          { title: "MRI brain", due: "2026-11-20", type: "imaging" },
        ],
      });
      const { verify } = yield* approvingDoctor;
      yield* verify(filed.reviewRef);
      yield* call(
        "patient_file",
        {
          patientId: made.patientId,
          title: "Visit",
          plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
        },
        from("thread-2"),
      );
      yield* call(
        "patient_file",
        {
          patientId: "inbox",
          title: "Unknown patient",
          plans: [{ title: "EEG", due: "2026-11-22", type: "procedure" }],
        },
        from("thread-3"),
      );
      const mri = { due: "2026-11-20", title: "MRI brain", patientName: "Wayan" };
      const eeg = { due: "2026-11-22", title: "EEG", patientId: null, patientName: null };
      const visit = { due: "2026-11-25", title: "Clinic visit", patientName: "Made" };
      const lipids = { due: "2026-12-01", title: "Repeat lipid panel", patientName: "Wayan" };

      expect(yield* call("patient_upcoming", {})).toMatchObject({
        plans: [
          { ...mri, status: "planned", type: "imaging", patientId: wayan.patientId },
          { ...eeg, status: "draft" },
          { ...visit, status: "draft" },
          { ...lipids, status: "planned" },
        ],
      });
      const ranged = yield* call("patient_upcoming", { from: "2026-11-21", to: "2026-11-25" });
      expect(ranged.plans).toHaveLength(2);
      expect(ranged).toMatchObject({ plans: [eeg, visit] });
      expect(yield* call("patient_upcoming", { from: "next week" })).toMatchObject({
        code: "invalid_request",
        message: "from must be a calendar date written as YYYY-MM-DD.",
      });
      expect(
        yield* call("patient_upcoming", { from: "2026-12-01", to: "2026-11-01" }),
      ).toMatchObject({ code: "invalid_request", message: "from must not be later than to." });

      yield* store.updatePatient(wayan.patientId, { status: "archived" });
      expect((yield* call("patient_upcoming", {})).plans).toMatchObject([eeg, visit]);
      expect((yield* call("patient_review", {})).patients).toMatchObject([{ name: "Made" }]);
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("a refused filing is a readable tool error, and nothing of it is filed", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const filing = { patientId, title: "Visit" };

      expect(
        yield* call("patient_file", {
          ...filing,
          labs: [ldl, { ...ldl, testAsWritten: " " }],
          plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
        }),
      ).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: "labs[1].testAsWritten must not be blank.",
      });
      expect(
        yield* call("patient_file", {
          ...filing,
          labs: [{ testAsWritten: "LDL", unit: "mg/dL", collected: "2026-04-10" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "labs[0].value must be a finite number, or null with the result as written in valueText.",
      });
      expect(yield* call("patient_file", { patientId, labs: [ldl] })).toMatchObject({
        code: "invalid_request",
        message: "title must not be blank.",
      });
      expect(
        yield* call("patient_file", { ...filing, patientId: "missing", labs: [ldl] }),
      ).toMatchObject({ code: "invalid_request", message: notLinkedTo("missing") });
      expect(yield* call("patient_record", { patientId })).toMatchObject({
        labs: [],
        plans: [],
        notes: [],
      });
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("every tool refuses a field it does not take, and none serves an outside client", () =>
    Effect.gen(function* () {
      const { patientId } = yield* call("patient_create", { name: "Wayan", urn: "00-12-34-56" });
      const unknownField: ReadonlyArray<readonly [keyof Tools & string, Record<string, unknown>]> =
        [
          ["patient_find", { name: "wayan", nama: "wayan" }],
          ["patient_record", { patientId, tests: "LDL" }],
          ["patient_review", { patientId }],
          ["patient_upcoming", { since: "2026-11-01" }],
          ["patient_file", { patientId, title: "Visit", lab: [ldl] }],
          ["patient_correct_lab", { labId: "lab-1", patientId }],
          ["patient_remove", { row: "lab", id: "lab-1", noteId: "note-1" }],
          ["patient_update_plan", { planId: "plan-1", threadId: "thread-2" }],
          ["patient_return_note", { patientId }],
        ];
      for (const [name, params] of unknownField) {
        const extra = Object.keys(params).at(-1) ?? "";
        expect(yield* invalidParams(name, params), name).toContain(extra);
      }
      expect(yield* call("patient_record", { patientId })).toMatchObject({ notes: [] });

      // An outside client is not offered the tools at all: to it they do not exist.
      const outside = scope(undefined);
      const hidden: ReadonlyArray<readonly [keyof Tools & string, Record<string, unknown>]> = [
        ["patient_find", { name: "wayan" }],
        ["patient_review", {}],
        ["patient_create", { name: "Made", urn: "00-77-88-99" }],
        ["patient_file", { patientId: "inbox", title: "Visit" }],
        ["patient_correct_lab", { labId: "lab-1", value: 1 }],
        ["patient_remove", { row: "lab", id: "lab-1" }],
        ["patient_update_plan", { planId: "plan-1", status: "done" }],
        ["patient_return_note", {}],
      ];
      for (const [name, params] of hidden) {
        expect(yield* invalidParams(name, params, outside), name).toBe(`Tool '${name}' not found`);
      }
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it.effect("keeps a call's arguments and a refusal's patient out of every span", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const secret = "Ni Luh Sekarwangi";

      // The request span stands in for the HTTP server's, which is the current span of a real call.
      const result = yield* Effect.gen(function* () {
        const created = yield* call("patient_create", { name: secret, urn: "00-55-66-77" });
        yield* call("patient_find", { urn: "00-55-66-77", name: `Other ${secret}` });
        yield* call("patient_file", {
          patientId: created.patientId,
          title: "Labs",
          labs: [{ ...ldl, valueText: `100 (${secret})` }],
        });
        const filed = yield* call("patient_file", {
          patientId: created.patientId,
          title: `Visit of ${secret}`,
          summary: `${secret} reports headaches.`,
          labs: [{ ...ldl, valueText: "100", lab: secret }],
          plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
        });
        // The ways back carry what the doctor said too, and a refusal of one names no value.
        const labId = filed.labs[0]?.labId ?? "";
        const planId = filed.plans[0]?.planId ?? "";
        const { verify } = yield* approvingDoctor;
        yield* verify(secret);
        const record = yield* call("patient_record", { patientId: created.patientId });
        yield* verify(record.notes[0]!.reviewRef);
        yield* call("patient_correct_lab", { labId, value: 101, valueText: `101 (${secret})` });
        yield* call("patient_correct_lab", { labId, testAsWritten: ` (${secret}) ` });
        yield* call("patient_update_plan", { planId, title: `Visit of ${secret}` });
        yield* call("patient_update_plan", { planId, doneOn: `the day ${secret} came` });
        yield* call("patient_remove", { row: "plan", id: planId });
        yield* call("patient_return_note", {});
        // Arguments the protocol refuses never reach a handler, and are still not recorded.
        yield* invalidParams("patient_find", { name: secret, nama: secret });
        yield* invalidParams("patient_file", {
          patientId: created.patientId,
          labs: [{ ...ldl, value: `high, says ${secret}` }],
        });
        return yield* call("patient_create", { name: secret, urn: "00556677" }, from("thread-2"));
      }).pipe(Effect.withSpan("http.server POST /mcp"), Effect.withTracer(tracer));

      expect(result.message).toContain(secret);
      const recorded = spans.map((span) => ({
        name: span.name,
        attributes: Object.fromEntries(span.attributes),
        events: span.events,
        exit:
          span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
            ? Cause.pretty(span.status.exit.cause)
            : "",
      }));
      const names = recorded.map((span) => span.name);
      expect(names).toContain("mcp.tool.patient_file");
      expect(names).toContain("PatientStore.fileFromThread");
      expect(names).toContain("PatientStore.checkThreadReview");
      expect(names).toContain("McpClientInput.askApproval");
      expect(names).toContain("PatientStore.verifyThreadNote");
      expect(names).toContain("PatientStore.correctLab");
      expect(names).toContain("PatientStore.updatePlan");
      expect(names.filter((name) => /^PatientStore\.set(Lab|Plan)Removed$/.test(name))).not.toEqual(
        [],
      );
      expect(names).toContain("PatientStore.returnThreadNoteToInbox");
      expect(JSON.stringify(recorded)).not.toContain("Sekarwangi");
      expect(JSON.stringify(recorded)).not.toContain("00-55-66-77");
      expect(recorded.filter((span) => "parameters" in span.attributes)).toEqual([]);
      // Hidden from annotation, the request span is still the parent the store's spans hang from.
      const request = spans.find((span) => span.name === "http.server POST /mcp");
      const filing = spans.find((span) => span.name === "PatientStore.fileFromThread");
      expect(filing?.traceId).toBe(request?.traceId);
      expect(Option.getOrUndefined(filing?.parent ?? Option.none())?.spanId).toBe(request?.spanId);
    }).pipe(Effect.provide(layerPatientTools)),
  );

  it("tells an agent when to call each tool, and how a date is written", () => {
    const dates = new Map<string, ReadonlyArray<string>>();
    const collect = (tool: string, schema: unknown): void => {
      if (typeof schema !== "object" || schema === null) return;
      if ("properties" in schema && typeof schema.properties === "object") {
        for (const [name, property] of Object.entries(schema.properties ?? {})) {
          const description: unknown =
            typeof property === "object" && property !== null && "description" in property
              ? property.description
              : undefined;
          if (typeof description === "string" && description.includes("YYYY-MM-DD")) {
            dates.set(tool, [...(dates.get(tool) ?? []), name]);
          }
        }
      }
      for (const value of Object.values(schema)) collect(tool, value);
    };

    for (const tool of Object.values(PatientToolkit.tools)) {
      const description = Tool.getDescription(tool) ?? "";
      expect(description, tool.name).toMatch(/^Call this /);
      // One or two plain sentences: at most two full stops that end one.
      expect(description.match(/\.(\s|$)/g)?.length ?? 0, tool.name).toBeLessThanOrEqual(2);
      collect(tool.name, advertisedJsonSchema(tool));
    }
    expect(Object.fromEntries(dates)).toEqual({
      patient_create: ["dateOfBirth"],
      patient_update: ["dateOfBirth"],
      patient_file: ["date", "collected", "due"],
      patient_upcoming: ["from", "to"],
      patient_correct_lab: ["collected"],
      patient_update_plan: ["due", "doneOn"],
    });
  });
});
