import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import { withClinicalAuditActor } from "../../../med/clinicalAudit.ts";
import * as PatientStore from "../../../med/PatientStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { INBOX, PatientToolkit } from "./tools.ts";
import * as PatientVerification from "./verification.ts";

/**
 * `Toolkit.handle` writes a call's raw arguments on the current span, and so into the trace
 * file. Under this the current span is a copy that takes no attributes and has the same ids, so
 * the spans of the call still hang from the request's.
 */
export const withoutArgumentsOnSpan = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.matchEffect(Effect.currentSpan, {
    onFailure: () => effect,
    onSuccess: ({ spanId, traceId, sampled, annotations }) =>
      Effect.withParentSpan(effect, Tracer.externalSpan({ spanId, traceId, sampled, annotations })),
  });

// A refusal says what the agent must change, so its text goes through; a store failure says
// only the step it failed in.
const refused = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: error._tag === "PatientStoreError" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

// Keep older agents' calls intelligible without accepting model-provided identity approvals.
const manualIdentity = () =>
  Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Only the doctor can create, edit or assign a patient in T3 Med. Nothing was changed. Use the Inbox for unassigned drafts.",
    }),
  );

const threadScope = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);
const callingThread = threadScope.pipe(Effect.map((scope) => scope.thread.threadId));

const patientSummary = (patient: PatientStore.Patient) => ({
  patientId: patient.id,
  name: patient.name,
  urn: patient.urn,
  status: patient.status,
});

const patientDetails = (patient: PatientStore.Patient) => ({
  ...patientSummary(patient),
  sex: patient.sex,
  dateOfBirth: patient.dateOfBirth,
  diagnoses: patient.diagnoses,
  alsoWrittenAs: patient.alsoWrittenAs,
});

const labResult = (lab: PatientStore.Lab) => ({
  labId: lab.id,
  reviewVersion: lab.reviewVersion,
  testName: lab.testName,
  testId: lab.testId,
  testAsWritten: lab.testAsWritten,
  value: lab.value,
  valueText: lab.valueText,
  unit: lab.unit,
  referenceRange: lab.referenceRange,
  flag: lab.flag,
  collected: lab.collected,
  lab: lab.lab,
  ...(lab.drawRef ? { drawRef: lab.drawRef } : {}),
  status: lab.status,
  isBaseline: lab.isBaseline,
  baseline: lab.baseline,
  valueInBaselineUnit: lab.valueInBaselineUnit,
  changeFromBaseline: lab.changeFromBaseline,
  changeUnit: lab.changeUnit,
  changePercent: lab.changePercent,
  notCompared: lab.notCompared,
  noteId: lab.sourceNoteId,
});

const planResult = (plan: PatientStore.Plan) => ({
  planId: plan.id,
  reviewVersion: plan.reviewVersion,
  title: plan.title,
  due: plan.due,
  type: plan.type,
  status: plan.status,
  doneOn: plan.doneOn,
  noteId: plan.sourceNoteId,
});

const noteResult = (note: PatientStore.Note) => ({
  noteId: note.id,
  noteVersion: note.reviewVersion,
  patientId: note.patientId,
  threadId: note.threadId,
  title: note.title,
  date: note.date,
  kind: note.kind,
  summary: note.summary,
  needsYou: note.needsYouHandledAt === null ? note.needsYou : "",
});

const waitingNote = (note: PatientStore.WaitingNote) => ({
  ...noteResult(note),
  draftLabs: note.draftLabs,
  draftPlans: note.draftPlans,
});

// Review references use only the rows the agent received in this reply.
const handlers = {
  patient_find: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const found = yield* store
        .findPatientFromThread({ ...input, threadId: yield* callingThread })
        .pipe(Effect.mapError(refused));
      return {
        match: Option.getOrNull(Option.map(found.match, patientSummary)),
        candidates: found.candidates.map(patientSummary),
        relinkedFrom: null,
        linked: Option.getOrNull(Option.map(found.linked, patientSummary)),
      };
    }),
  ),
  patient_create: McpToolAccess.actsAsCaller(manualIdentity),
  patient_update: McpToolAccess.actsAsCaller(manualIdentity),
  patient_file: McpToolAccess.actsAsCaller(({ patientId, labs, ...message }) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const filed = yield* store
        .fileFromThread({
          ...message,
          threadId: yield* callingThread,
          patientId: patientId === INBOX ? null : patientId,
          labs: labs?.map((lab) => ({ ...lab, value: lab.value ?? null })),
        })
        .pipe(withClinicalAuditActor("agent"), Effect.mapError(refused));
      return {
        noteId: filed.note.id,
        patientId: filed.note.patientId,
        reviewRef: yield* store.threadReviewRef(filed.note, filed),
        labs: filed.labs.map(labResult),
        plans: filed.plans.map(planResult),
      };
    }),
  ),
  patient_record: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const threadId = yield* callingThread;
      const record = yield* store
        .getPatientRecordFromThread({ ...input, threadId })
        .pipe(Effect.mapError(refused));
      const ownNote =
        input.test === undefined
          ? record.notes.find((note) => note.threadId === threadId)
          : undefined;
      const reviewRef = ownNote ? yield* store.threadReviewRef(ownNote, record) : null;
      return {
        patient: patientDetails(record.patient),
        labs: record.labs.map(labResult),
        plans: record.plans.map(planResult),
        notes: record.notes.map((note) => ({
          ...noteResult(note),
          reviewRef: note === ownNote ? reviewRef : null,
          files: note.files.map(({ name, path }) => ({ name, path })),
        })),
      };
    }),
  ),
  patient_review: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const waiting = yield* store
        .listNeedsYou(yield* callingThread)
        .pipe(Effect.mapError(refused));
      return {
        inbox: waiting.inbox.map(waitingNote),
        patients: waiting.patients.map(({ patient, draftLabs, draftPlans, notes }) => ({
          ...patientSummary(patient),
          draftLabs,
          draftPlans,
          notes: notes.map(waitingNote),
        })),
      };
    }),
  ),
  patient_upcoming: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const plans = yield* store
        .listUpcomingPlans(input, yield* callingThread)
        .pipe(Effect.mapError(refused));
      return {
        plans: plans.map((plan) => ({
          ...planResult(plan),
          patientId: plan.patientId,
          patientName: plan.patientName,
        })),
      };
    }),
  ),
  patient_move_note: McpToolAccess.actsAsCaller(manualIdentity),
  patient_correct_lab: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      return yield* store
        .correctLab({ ...input, threadId: yield* callingThread })
        .pipe(withClinicalAuditActor("agent"), Effect.map(labResult), Effect.mapError(refused));
    }),
  ),
  patient_remove: McpToolAccess.actsAsCaller(({ row, id, reviewVersion, restore }) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const removed = restore !== true;
      const threadId = yield* callingThread;
      const stamp = yield* (
        row === "lab"
          ? store.setLabRemoved({ labId: id, removed, threadId, reviewVersion })
          : store.setPlanRemoved({ planId: id, removed, threadId, reviewVersion })
      ).pipe(Effect.mapError(refused));
      return { removed, reviewVersion: stamp.reviewVersion };
    }).pipe(withClinicalAuditActor("agent")),
  ),
  patient_update_plan: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      return yield* store
        .updatePlan({ ...input, threadId: yield* callingThread })
        .pipe(withClinicalAuditActor("agent"), Effect.map(planResult), Effect.mapError(refused));
    }),
  ),
  patient_return_note: McpToolAccess.actsAsCaller(manualIdentity),
} satisfies Omit<McpToolAccess.Handlers<typeof PatientToolkit.tools>, "patient_verify">;

const make = Effect.gen(function* () {
  const verification = yield* PatientVerification.PatientVerification;
  return {
    ...handlers,
    patient_verify: McpToolAccess.actsAsCaller(({ reviewRef }) =>
      threadScope.pipe(
        Effect.flatMap(({ thread }) =>
          verification.verifyThreadDrafts(thread, reviewRef).pipe(Effect.mapError(refused)),
        ),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof PatientToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(PatientToolkit, make);
