import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { MED_NOTE_KINDS } from "@t3tools/contracts/med";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as PatientStore from "../../../med/PatientStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** What `patient_file` takes as `patientId` to file to the Inbox. */
export const INBOX = "inbox";

const IsoDate = Schema.String.annotate({ description: "YYYY-MM-DD" });

const patientSummary = {
  patientId: Schema.String,
  name: Schema.String,
  urn: Schema.NullOr(Schema.String),
  status: Schema.Literals(["new", "active", "archived"]),
};
const PatientSummary = Schema.Struct(patientSummary);
const sex = Schema.Literals(["female", "male"]);
const patient = {
  ...patientSummary,
  sex: Schema.NullOr(sex),
  dateOfBirth: Schema.NullOr(Schema.String),
  diagnoses: Schema.String,
  alsoWrittenAs: Schema.Array(Schema.String),
};
// Legacy response field. No patient tool may rebind a conversation.
const relinkedFrom = Schema.Null;

const flag = Schema.Literals(["low", "normal", "high"]);
const Lab = Schema.Struct({
  reviewVersion: Schema.String,
  labId: Schema.String,
  testName: Schema.String,
  testId: Schema.NullOr(Schema.String),
  testAsWritten: Schema.String,
  value: Schema.NullOr(Schema.Number),
  valueText: Schema.String,
  unit: Schema.String,
  referenceRange: Schema.String,
  flag: Schema.NullOr(flag),
  collected: Schema.String,
  lab: Schema.String,
  drawRef: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["draft", "verified"]),
  isBaseline: Schema.Boolean,
  baseline: Schema.NullOr(
    Schema.Struct({ value: Schema.Number, unit: Schema.String, collected: Schema.String }),
  ),
  valueInBaselineUnit: Schema.NullOr(Schema.Number),
  changeFromBaseline: Schema.NullOr(Schema.Number),
  changeUnit: Schema.NullOr(Schema.String),
  changePercent: Schema.NullOr(Schema.Number),
  notCompared: Schema.NullOr(
    Schema.Literals([
      "first_result",
      "in_inbox",
      "result_has_no_number",
      "result_has_no_unit",
      "baseline_has_no_unit",
      "no_verified_conversion",
    ]),
  ),
  noteId: Schema.String,
});

const planType = Schema.Literals(["follow_up", "lab", "imaging", "procedure", "other"]);
const plan = {
  planId: Schema.String,
  reviewVersion: Schema.String,
  title: Schema.String,
  due: Schema.String,
  type: planType,
  status: Schema.Literals(["draft", "planned", "done", "cancelled"]),
  doneOn: Schema.NullOr(Schema.String),
  noteId: Schema.String,
};
const Plan = Schema.Struct(plan);

const noteKind = Schema.Literals(MED_NOTE_KINDS);
const note = {
  noteId: Schema.String,
  noteVersion: Schema.String,
  patientId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  title: Schema.String,
  date: Schema.String,
  kind: noteKind,
  summary: Schema.String,
  needsYou: Schema.String,
};
const noteFile = Schema.Struct({ name: Schema.String, path: Schema.String });
const WaitingNote = Schema.Struct({
  ...note,
  draftLabs: Schema.Number,
  draftPlans: Schema.Number,
});

const reading = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, PatientStore.PatientStore],
};
const writing = {
  ...reading,
  dependencies: [...reading.dependencies, ThreadManagementService.ThreadManagementService],
};

const PatientFindTool = Tool.make("patient_find", {
  ...reading,
  description:
    "Call this first with the supplied URN and name, or without arguments to check the doctor-confirmed patient in `linked`. Even exact matches only suggest patients, never authorize filing.",
  parameters: Schema.Struct({
    urn: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    match: Schema.NullOr(PatientSummary),
    candidates: Schema.Array(PatientSummary),
    relinkedFrom,
    linked: Schema.NullOr(PatientSummary),
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const patientFields = {
  sex: Schema.optional(sex),
  dateOfBirth: Schema.optional(IsoDate),
  diagnoses: Schema.optional(Schema.String),
};

const PatientCreateTool = Tool.make("patient_create", {
  ...writing,
  description: "Do not call this legacy tool. Ask the doctor to create the patient in T3 Med.",
  parameters: Schema.Struct({ name: Schema.String, urn: Schema.String, ...patientFields }),
  success: Schema.Struct({ ...patient, relinkedFrom }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientUpdateTool = Tool.make("patient_update", {
  ...writing,
  description: "Do not call this legacy tool. Ask the doctor to edit patient details in T3 Med.",
  parameters: Schema.Struct({
    patientId: Schema.String,
    name: Schema.optional(Schema.String),
    urn: Schema.optional(Schema.String),
    ...patientFields,
    addSpelling: Schema.optional(Schema.String),
  }),
  success: Schema.Struct(patient),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientFileTool = Tool.make("patient_file", {
  ...writing,
  description:
    "Call this to file drafts only for the confirmed patient when the source agrees, or to the Inbox if unconfirmed or uncertain. A retry files nothing twice.",
  parameters: Schema.Struct({
    patientId: Schema.String.annotate({
      description: "The doctor-confirmed patient in `linked`, or `inbox` for unassigned material.",
    }),
    title: Schema.optional(
      Schema.String.annotate({ description: "Needed for the thread's first filing." }),
    ),
    summary: Schema.optional(
      Schema.String.annotate({ description: "Replaces the note's summary." }),
    ),
    needsYou: Schema.optional(
      Schema.String.annotate({
        description:
          "A question for the doctor, added to those the note has; for the Inbox, the candidates.",
      }),
    ),
    clearNeedsYou: Schema.optional(
      Schema.Boolean.annotate({
        description: "True only after the doctor answered. Supply noteVersion from patient_review.",
      }),
    ),
    noteVersion: Schema.optional(Schema.String),
    kind: Schema.optional(noteKind),
    date: Schema.optional(IsoDate),
    labs: Schema.optional(
      Schema.Array(
        Schema.Struct({
          testAsWritten: Schema.String,
          value: Schema.optional(Schema.Finite),
          valueText: Schema.optional(Schema.String),
          unit: Schema.optional(Schema.String),
          referenceRange: Schema.optional(Schema.String),
          flag: Schema.optional(flag),
          collected: IsoDate,
          lab: Schema.optional(Schema.String),
          drawRef: Schema.optional(Schema.String),
        }),
      ).annotate({
        description:
          "Results as written. Use drawRef only for distinct specimen labels on the source. Drafts have no comparisons. Use only verified comparisons from patient_record. Never calculate missing ones.",
      }),
    ),
    plans: Schema.optional(
      Schema.Array(Schema.Struct({ title: Schema.String, due: IsoDate, type: planType })),
    ),
    files: Schema.optional(Schema.Array(noteFile)),
  }),
  success: Schema.Struct({
    noteId: Schema.String,
    patientId: Schema.NullOr(Schema.String),
    reviewRef: Schema.NullOr(Schema.String),
    labs: Schema.Array(Lab),
    plans: Schema.Array(Plan),
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientRecordTool = Tool.make("patient_record", {
  ...reading,
  description:
    "Call this for the confirmed patient’s record in this thread. Pass `test`, a test name or Test ID, for one test’s labs only.",
  parameters: Schema.Struct({ patientId: Schema.String, test: Schema.optional(Schema.String) }),
  success: Schema.Struct({
    patient: Schema.Struct(patient),
    labs: Schema.Array(Lab),
    plans: Schema.Array(Plan),
    notes: Schema.Array(
      Schema.Struct({
        ...note,
        files: Schema.Array(noteFile),
        reviewRef: Schema.NullOr(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientReviewTool = Tool.make("patient_review", {
  ...reading,
  description:
    "Call this to review this thread’s Inbox note and its confirmed patient’s drafts or questions.",
  success: Schema.Struct({
    inbox: Schema.Array(WaitingNote),
    patients: Schema.Array(
      Schema.Struct({
        ...patientSummary,
        draftLabs: Schema.Number,
        draftPlans: Schema.Number,
        notes: Schema.Array(WaitingNote),
      }),
    ),
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientUpcomingTool = Tool.make("patient_upcoming", {
  ...reading,
  description:
    "Call this for open plans for the confirmed patient and this thread’s own Inbox, soonest first. Pass `from` and `to` for a period.",
  parameters: Schema.Struct({
    from: Schema.optional(IsoDate),
    to: Schema.optional(IsoDate),
  }),
  success: Schema.Struct({
    plans: Schema.Array(
      Schema.Struct({
        ...plan,
        patientId: Schema.NullOr(Schema.String),
        patientName: Schema.NullOr(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientVerifyTool = Tool.make("patient_verify", {
  ...writing,
  description:
    "Call this for in-app approval after showing the doctor this thread's drafts and first 12 characters of reviewRef from patient_file or unfiltered patient_record. If stale, review afresh.",
  parameters: Schema.Struct({ reviewRef: Schema.optional(Schema.String) }),
  success: Schema.Struct({
    labsVerified: Schema.Number,
    plansPlanned: Schema.Number,
    patientActivated: Schema.Boolean,
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientMoveNoteTool = Tool.make("patient_move_note", {
  ...writing,
  description: "Do not call this legacy tool. Ask the doctor to assign the note in the Inbox.",
  parameters: Schema.Struct({ patientId: Schema.String }),
  success: Schema.Struct({
    noteId: Schema.String,
    patientId: Schema.String,
    labs: Schema.Array(Lab),
    relinkedFrom,
  }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientCorrectLabTool = Tool.make("patient_correct_lab", {
  ...writing,
  description:
    "Call this when the doctor says a filed result is wrong, with its `labId` and `reviewVersion` from the reviewed `patient_record` and only the fields that change. The result is a draft again and cannot be compared until the doctor verifies it.",
  parameters: Schema.Struct({
    labId: Schema.String,
    reviewVersion: Schema.String,
    testAsWritten: Schema.optional(Schema.String),
    value: Schema.optional(
      Schema.Finite.annotate({ description: "Sent together with `valueText`, as when filing." }),
    ),
    valueText: Schema.optional(Schema.String),
    unit: Schema.optional(Schema.String),
    referenceRange: Schema.optional(Schema.String),
    flag: Schema.optional(
      Schema.NullOr(flag).annotate({ description: "`null` clears a flag filed by mistake." }),
    ),
    collected: Schema.optional(IsoDate),
  }),
  success: Lab,
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientRemoveTool = Tool.make("patient_remove", {
  ...writing,
  description:
    "Call this at the doctor's request to remove a mistaken lab or plan with its reviewed `id` and `reviewVersion`. To restore, pass `restore: true` and the version returned by removal.",
  parameters: Schema.Struct({
    row: Schema.Literals(["lab", "plan"]),
    id: Schema.String.annotate({ description: "Its `labId` or `planId`." }),
    reviewVersion: Schema.String,
    restore: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({ removed: Schema.Boolean, reviewVersion: Schema.String }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientUpdatePlanTool = Tool.make("patient_update_plan", {
  ...writing,
  description:
    "Call this to complete, cancel, reopen, rename or reschedule a plan at the doctor's request. Use its `planId` and `reviewVersion` from the reviewed record, upcoming plans or last change.",
  parameters: Schema.Struct({
    planId: Schema.String,
    reviewVersion: Schema.String,
    status: Schema.optional(Schema.Literals(["done", "cancelled", "open"])),
    title: Schema.optional(Schema.String),
    due: Schema.optional(IsoDate),
    doneOn: Schema.optional(
      Schema.String.annotate({ description: "YYYY-MM-DD, with `done`; today when left out." }),
    ),
  }),
  success: Plan,
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PatientReturnNoteTool = Tool.make("patient_return_note", {
  ...writing,
  description:
    "Do not call this legacy tool. Ask the doctor to return the note to the Inbox in T3 Med.",
  success: Schema.Struct({ noteId: Schema.String, labs: Schema.Array(Lab) }),
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PatientToolkit = Toolkit.make(
  PatientFindTool,
  PatientCreateTool,
  PatientUpdateTool,
  PatientFileTool,
  PatientRecordTool,
  PatientReviewTool,
  PatientUpcomingTool,
  PatientVerifyTool,
  PatientMoveNoteTool,
  PatientCorrectLabTool,
  PatientRemoveTool,
  PatientUpdatePlanTool,
  PatientReturnNoteTool,
);
