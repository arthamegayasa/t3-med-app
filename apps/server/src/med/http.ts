/**
 * T3 Med: the routes the patient pages read and the doctor's changes go through. Each handler
 * checks the session's scopes, calls one `PatientStore` method and maps its failure; the
 * contract's schemas drop every store field the pages do not show. Only the identity actions
 * can change a chat's patient after an explicit review.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MedChangedSinceError,
  MedHttpApi,
  MedIdentityConflictError,
  MedPatientNotFoundError,
  MedRefusedError,
  MedRowNotFoundError,
  MedUrnTakenError,
} from "@t3tools/contracts/med";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { failEnvironmentInternal } from "../auth/http.ts";
import { requireReadScope, requireChangeScopes } from "./httpScopes.ts";
import * as MedForwardedHost from "./forwardedHost.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { layerAuth } from "./httpAuth.ts";
import { layerDocuments } from "./documentHttp.ts";
import { layerTimeline } from "./timelineHttp.ts";
import { layerLabViews } from "./labViews.ts";
import { testDisplayName } from "./labs.ts";
import * as PatientStore from "./PatientStore.ts";
import * as MedRemote from "./remote.ts";

export class ThreadLookup extends Context.Service<
  ThreadLookup,
  {
    readonly exists: (
      id: string,
    ) => Effect.Effect<boolean, Effect.Error<ReturnType<typeof failEnvironmentInternal>>>;
  }
>()("t3/med/http/ThreadLookup") {}

export const layerThreadLookup = Layer.effect(
  ThreadLookup,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    return ThreadLookup.of({
      exists: Effect.fn("ThreadLookup.exists")((id: string) =>
        threads.getThreadShell(ThreadId.make(id)).pipe(
          Effect.map((shell) => shell !== null),
          Effect.catch(() => failEnvironmentInternal("internal_error")),
        ),
      ),
    });
  }),
);

const failIdentity = (error: PatientStore.PatientIdentityConflictError) =>
  Effect.fail(new MedIdentityConflictError({ reason: error.message }));

// Only the step is logged: the cause of a failed statement can carry what it was given.
const failStore = Effect.fnUntraced(function* (error: PatientStore.PatientStoreError) {
  yield* Effect.logError("patient store failed for a med route", { operation: error.operation });
  return yield* failEnvironmentInternal("internal_error");
});

const failMissingPatient = (error: PatientStore.PatientNotFoundError) =>
  Effect.fail(new MedPatientNotFoundError({ patientId: error.patientId }));

// The store's own sentence: it names the field or the row's id, never what was sent.
const refuse = (error: { readonly message: string }) =>
  Effect.fail(new MedRefusedError({ reason: error.message }));

const failMissingLab = (error: PatientStore.LabNotFoundError) =>
  Effect.fail(new MedRowNotFoundError({ row: "lab", id: error.labId }));

const failMissingPlan = (error: PatientStore.PlanNotFoundError) =>
  Effect.fail(new MedRowNotFoundError({ row: "plan", id: error.planId }));

const failMissingNote = (error: PatientStore.NoteNotFoundError) =>
  Effect.fail(new MedRowNotFoundError({ row: "note", id: error.noteId }));

const failChanged = (error: PatientStore.RowChangedError) =>
  Effect.fail(new MedChangedSinceError({ row: error.row, id: error.id }));

// No handler passes a thread, so no row is out of reach.
const dieOutOfReach = (
  error: PatientStore.RowOutOfReachError | PatientStore.ThreadNotLinkedError,
) => Effect.die(error);

const labForPage = <Row extends Pick<PatientStore.Lab, "testId" | "testName" | "sourceNoteId">>(
  lab: Row,
) => ({
  ...lab,
  testName: testDisplayName(lab.testId) ?? lab.testName,
  noteId: lab.sourceNoteId,
});

const planForPage = <Row extends PatientStore.Plan>(plan: Row) => ({
  ...plan,
  noteId: plan.sourceNoteId,
});

// A note's drafts are named by the test's display name, as the Labs surface names them.
const noteForPage = (note: PatientStore.WaitingNote) => ({
  ...note,
  hasDocument: note.documentStored === 1,
  draftLabRows: note.draftLabRows.map(labForPage),
  draftPlanRows: note.draftPlanRows.map(planForPage),
});

type Store = PatientStore.PatientStore["Service"];
const makeIdentity = Effect.gen(function* () {
  const store = yield* PatientStore.PatientStore;
  const threads = yield* ThreadLookup;
  const checkThread = Effect.fnUntraced(function* (id: string) {
    if (!id || id !== id.trim() || !(yield* threads.exists(id))) {
      return yield* new MedRefusedError({
        reason: "Open an existing conversation before confirming.",
      });
    }
  });
  return {
    read: Effect.fn("MedIdentity.read")(function* (id: string) {
      yield* checkThread(id);
      return yield* store.getThreadIdentity(id);
    }),
    confirm: Effect.fn("MedIdentity.confirm")(function* (
      input: Parameters<Store["confirmIdentity"]>[0],
    ) {
      if (input.threadId !== null) yield* checkThread(input.threadId);
      return yield* store.confirmIdentity(input);
    }),
    unlink: Effect.fn("MedIdentity.unlink")(function* (
      input: Parameters<Store["unlinkThread"]>[0],
    ) {
      yield* checkThread(input.threadId);
      yield* store.unlinkThread(input);
    }),
  };
});

const layerHandlers = HttpApiBuilder.group(
  MedHttpApi,
  "patients",
  Effect.fnUntraced(function* (handlers) {
    const store = yield* PatientStore.PatientStore;
    const identity = yield* makeIdentity;
    return handlers
      .handle(
        "identity",
        Effect.fn("med.patients.identity")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          return yield* identity
            .read(args.params.threadId)
            .pipe(Effect.catchTags({ PatientStoreError: failStore }));
        }),
      )
      .handle(
        "confirmIdentity",
        Effect.fn("med.patients.confirmIdentity")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const result = yield* identity.confirm(args.payload).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientNotFoundError: failMissingPatient,
              PatientIdentityConflictError: failIdentity,
              PatientUrnTakenError: ({ patientId, patientName }) =>
                Effect.fail(new MedUrnTakenError({ patientId, patientName })),
              NoteNotFoundError: failMissingNote,
              NoteNotInInboxError: refuse,
              BlankFieldError: refuse,
              InvalidChoiceError: refuse,
              InvalidDateError: refuse,
            }),
          );
          return { patientId: result.patient.id, noteId: result.noteId };
        }),
      )
      .handle(
        "unlinkIdentity",
        Effect.fn("med.patients.unlinkIdentity")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          yield* identity.unlink(args.payload).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientIdentityConflictError: failIdentity,
            }),
          );
          return { unlinked: true as const };
        }),
      )
      .handle(
        "list",
        Effect.fn("med.patients.list")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const patients = yield* store
            .listPatients()
            .pipe(Effect.catchTags({ PatientStoreError: failStore }));
          return { patients };
        }),
      )
      .handle(
        "home",
        Effect.fn("med.patients.home")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const home = yield* store.getPatientHome(args.params.patientId).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientNotFoundError: failMissingPatient,
            }),
          );
          return {
            ...home,
            notes: home.notes.map(noteForPage),
            verifiedLabs: home.verifiedLabs.map(labForPage),
            upcomingPlans: home.upcomingPlans.map(planForPage),
          };
        }),
      )
      .handle(
        "removed",
        Effect.fn("med.patients.removed")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const removed = yield* store.listRemoved(args.params.patientId).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientNotFoundError: failMissingPatient,
            }),
          );
          return { labs: removed.labs.map(labForPage), plans: removed.plans.map(planForPage) };
        }),
      )
      .handle(
        "record",
        Effect.fn("med.patients.record")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const record = yield* store.getPatientRecord({ patientId: args.params.patientId }).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientNotFoundError: failMissingPatient,
            }),
          );
          return {
            ...record,
            notes: record.notes.map((note) => ({
              ...note,
              hasDocument: note.documentStored === 1,
            })),
            labs: record.labs.map(labForPage),
            plans: record.plans.map(planForPage),
          };
        }),
      )
      .handle(
        "needsYou",
        Effect.fn("med.patients.needsYou")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const waiting = yield* store
            .listNeedsYou()
            .pipe(Effect.catchTags({ PatientStoreError: failStore }));
          return {
            inbox: waiting.inbox.map(noteForPage),
            patients: waiting.patients.map((entry) => ({
              ...entry,
              notes: entry.notes.map(noteForPage),
            })),
          };
        }),
      )
      .handle(
        "upcoming",
        Effect.fn("med.patients.upcoming")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const plans = yield* store.listUpcomingPlans().pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              // No range is given, so neither can be refused.
              InvalidDateError: (error) => Effect.die(error),
              DateRangeError: (error) => Effect.die(error),
            }),
          );
          return { plans: plans.map(planForPage) };
        }),
      )
      .handle(
        "counts",
        Effect.fn("med.patients.counts")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          return yield* store.getCounts().pipe(Effect.catchTags({ PatientStoreError: failStore }));
        }),
      )
      .handle(
        "threadPatients",
        Effect.fn("med.patients.threadPatients")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const links = yield* store
            .listThreadPatients()
            .pipe(Effect.catchTags({ PatientStoreError: failStore }));
          return { links };
        }),
      )
      .handle(
        "threadPatient",
        Effect.fn("med.patients.threadPatient")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          const patient = yield* store
            .getThreadPatient(args.params.threadId)
            .pipe(Effect.catchTags({ PatientStoreError: failStore }));
          return { patient: Option.getOrNull(patient) };
        }),
      )
      .handle(
        "updatePatient",
        Effect.fn("med.patients.updatePatient")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* store.updatePatient(args.params.patientId, args.payload).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              PatientNotFoundError: failMissingPatient,
              PatientIdentityConflictError: failIdentity,
              // The holder's name goes to the doctor in the answer; the error's message has none.
              PatientUrnTakenError: ({ patientId, patientName }) =>
                Effect.fail(new MedUrnTakenError({ patientId, patientName })),
              InvalidDateError: refuse,
              BlankFieldError: refuse,
              InvalidChoiceError: refuse,
              InvalidLabValueError: refuse,
            }),
          );
        }),
      )
      .handle(
        "correctLab",
        Effect.fn("med.patients.correctLab")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* store.correctLab({ ...args.payload, labId: args.params.labId }).pipe(
            Effect.map(labForPage),
            Effect.catchTags({
              PatientStoreError: failStore,
              LabNotFoundError: failMissingLab,
              RowOutOfReachError: dieOutOfReach,
              RowChangedError: failChanged,
              LabValueMismatchError: refuse,
              InvalidDateError: refuse,
              BlankFieldError: refuse,
              InvalidChoiceError: refuse,
              InvalidLabValueError: refuse,
            }),
          );
        }),
      )
      .handle(
        "undoLabCorrection",
        Effect.fn("med.patients.undoLabCorrection")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* store.undoLabCorrection({ ...args.payload, labId: args.params.labId }).pipe(
            Effect.map(labForPage),
            Effect.catchTags({
              PatientStoreError: failStore,
              LabNotFoundError: failMissingLab,
              RowChangedError: failChanged,
              NoLabCorrectionError: refuse,
            }),
          );
        }),
      )
      .handle(
        "setLabRemoved",
        Effect.fn("med.patients.setLabRemoved")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const { removed } = args.payload;
          const stamp = yield* store
            .setLabRemoved({ ...args.payload, labId: args.params.labId })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                LabNotFoundError: failMissingLab,
                RowChangedError: failChanged,
                RowOutOfReachError: dieOutOfReach,
              }),
            );
          return { removed, ...stamp };
        }),
      )
      .handle(
        "setLabVerified",
        Effect.fn("med.patients.setLabVerified")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const { verified } = args.payload;
          const stamp = yield* store
            .setLabVerified({ ...args.payload, labId: args.params.labId })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                LabNotFoundError: failMissingLab,
                RowChangedError: failChanged,
                NoteInInboxError: refuse,
              }),
            );
          return { verified, ...stamp };
        }),
      )
      .handle(
        "updatePlan",
        Effect.fn("med.patients.updatePlan")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* store.updatePlan({ ...args.payload, planId: args.params.planId }).pipe(
            Effect.map(planForPage),
            Effect.catchTags({
              PatientStoreError: failStore,
              PlanNotFoundError: failMissingPlan,
              RowChangedError: failChanged,
              RowOutOfReachError: dieOutOfReach,
              PlanNotDoneError: refuse,
              InvalidDateError: refuse,
              BlankFieldError: refuse,
              InvalidChoiceError: refuse,
            }),
          );
        }),
      )
      .handle(
        "setPlanRemoved",
        Effect.fn("med.patients.setPlanRemoved")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const { removed } = args.payload;
          const stamp = yield* store
            .setPlanRemoved({ ...args.payload, planId: args.params.planId })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                PlanNotFoundError: failMissingPlan,
                RowChangedError: failChanged,
                RowOutOfReachError: dieOutOfReach,
              }),
            );
          return { removed, ...stamp };
        }),
      )
      .handle(
        "setPlanVerified",
        Effect.fn("med.patients.setPlanVerified")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const { verified } = args.payload;
          const stamp = yield* store
            .setPlanVerified({ ...args.payload, planId: args.params.planId })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                PlanNotFoundError: failMissingPlan,
                RowChangedError: failChanged,
                NoteInInboxError: refuse,
              }),
            );
          return { verified, ...stamp };
        }),
      )
      .handle(
        "verifyNote",
        Effect.fn("med.patients.verifyNote")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          // Always the rows the page showed: a draft filed since is not among them.
          return yield* store.verifyNote(args.params.noteId, args.payload).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              NoteNotFoundError: failMissingNote,
              NoteInInboxError: refuse,
              RowChangedError: failChanged,
            }),
          );
        }),
      )
      .handle(
        "unverifyNote",
        Effect.fn("med.patients.unverifyNote")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* store.returnNoteRowsToDraft(args.params.noteId, args.payload).pipe(
            Effect.catchTags({
              PatientStoreError: failStore,
              NoteNotFoundError: failMissingNote,
              RowChangedError: failChanged,
            }),
          );
        }),
      )
      .handle(
        "setQuestionHandled",
        Effect.fn("med.patients.setQuestionHandled")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const reviewVersion = yield* store
            .setQuestionHandled({ ...args.payload, noteId: args.params.noteId })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                NoteNotFoundError: failMissingNote,
                RowChangedError: failChanged,
              }),
            );
          return { handled: args.payload.handled, reviewVersion };
        }),
      )
      .handle(
        "moveNoteToInbox",
        Effect.fn("med.patients.moveNoteToInbox")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          const note = yield* store
            .moveNoteToInbox({
              noteId: args.params.noteId,
              reviewVersion: args.payload.reviewVersion,
            })
            .pipe(
              Effect.catchTags({
                PatientStoreError: failStore,
                NoteNotFoundError: failMissingNote,
                NoteAlreadyInInboxError: refuse,
                PatientIdentityConflictError: failIdentity,
              }),
            );
          return { noteId: note.id };
        }),
      );
  }),
);

/**
 * The routes, signed in by the middleware that guards upstream's own HTTP API. No answer may
 * be kept by a cache: each one is patient data.
 */
export const layerPatients = HttpApiBuilder.layer(MedHttpApi).pipe(
  Layer.provide([layerHandlers, layerLabViews, layerDocuments, layerTimeline]),
  Layer.provide(layerAuth),
);

/**
 * What `server.ts` mounts: the patient routes and remote access under `/api/med`, and the
 * forwarded-host check, which guards every route of the server.
 */
export const layer = Layer.mergeAll(layerPatients, MedRemote.layer, MedForwardedHost.layer);
