import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  MedTimelineConflictError,
  MedTimelineCreate,
  MedTimelineDate,
  type MedTimelineDay,
  MedTimelineInvalidError,
  type MedTimelinePatient,
  type MedTimelinePlan,
  MedTimelineUpdate,
} from "@t3tools/contracts/med";
import * as Audit from "./clinicalAudit.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

export class TimelineStorageError extends Schema.TaggedError<TimelineStorageError>()(
  "TimelineStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

type TimelineError = MedTimelineConflictError | MedTimelineInvalidError | TimelineStorageError;

export class Timeline extends Context.Service<
  Timeline,
  {
    readonly create: (
      patientId: string,
      input: MedTimelineCreate,
    ) => Effect.Effect<MedTimelinePlan, TimelineError>;
    readonly update: (
      planId: string,
      input: MedTimelineUpdate,
    ) => Effect.Effect<MedTimelinePlan, TimelineError>;
    readonly day: (
      day: string,
    ) => Effect.Effect<MedTimelineDay, MedTimelineInvalidError | TimelineStorageError>;
    readonly patient: (
      patientId: string,
    ) => Effect.Effect<MedTimelinePatient, MedTimelineConflictError | TimelineStorageError>;
  }
>()("t3/med/timeline") {}

const isCreate = Schema.is(MedTimelineCreate);
const isUpdate = Schema.is(MedTimelineUpdate);
const isDate = Schema.is(MedTimelineDate);

const storageFailure = (operation: string) => (cause: unknown) =>
  Effect.fail(new TimelineStorageError({ operation, cause }));
const conflict = () => Effect.fail(new MedTimelineConflictError({}));
const invalid = () => Effect.fail(new MedTimelineInvalidError({}));

const make = Effect.gen(function* () {
  const sql = yield* MedDatabase.MedDatabase;
  const store = yield* PatientStore.PatientStore;
  const random = yield* SecureRandom.SecureRandom;

  const columns = sql`
    pl.id, pl.review_version AS "reviewVersion", pl.patient_id AS "patientId",
    p.review_version AS "patientVersion", p.name AS "patientName", p.urn AS "patientUrn",
    pl.source_note_id AS "noteId", pl.title, pl.type, pl.due, pl.at_time AS "atTime",
    pl.reminder_days AS "reminderDays", pl.status, pl.done_on AS "doneOn",
    pl.updated_at AS "updatedAt"
  `;
  const livePlans = sql`
    FROM plans pl JOIN patients p ON p.id = pl.patient_id
    WHERE pl.removed_at IS NULL AND p.status <> 'archived'
      AND pl.status <> 'draft' AND pl.reopens_as IS NOT 'draft'
  `;

  const readPlan = Effect.fn("Timeline.readPlan")(function* (id: string) {
    const [plan] = yield* sql<MedTimelinePlan>`
      SELECT ${columns} ${livePlans} AND pl.id = ${id}
    `;
    return plan ?? (yield* conflict());
  });

  const create = Effect.fn("Timeline.create")(
    function* (patientId: string, input: MedTimelineCreate) {
      if (!isCreate(input)) return yield* invalid();
      const instant = yield* DateTime.now;
      const at = DateTime.formatIso(instant);
      const date = DateTime.formatIsoDate(DateTime.setZone(instant, DateTime.zoneMakeLocal()));
      const noteId = yield* random.uuidV7();
      const id = yield* random.uuidV7();
      const title = input.title.trim();
      const [note] = yield* sql`
        INSERT INTO notes (id, patient_id, title, date, kind, created_at, updated_at)
        SELECT ${noteId}, id, ${title}, ${date}, 'clinical_note', ${at}, ${at}
        FROM patients
        WHERE id = ${patientId} AND review_version = ${input.patientVersion} AND status <> 'archived'
        RETURNING id
      `;
      if (!note) return yield* conflict();
      const [plan] = yield* sql`
        INSERT INTO plans ${sql.insert({
          id,
          request_id: input.requestId,
          source_note_id: noteId,
          patient_id: patientId,
          title,
          type: input.type,
          due: input.due,
          at_time: input.atTime ?? null,
          reminder_days: input.reminderDays ?? 0,
          created_at: at,
          updated_at: at,
        })}
        ON CONFLICT (request_id) DO NOTHING RETURNING id
      `;
      if (!plan) return yield* conflict();
      // This transaction created the note and its only row. Confirmation also activates a new patient.
      yield* store.verifyNote(noteId);
      return yield* readPlan(id);
    },
    Audit.clinicalTransaction(sql),
    Effect.catchTags({
      SqlError: storageFailure("create"),
      PatientStoreError: storageFailure("create"),
      NoteNotFoundError: conflict,
      NoteInInboxError: conflict,
      RowChangedError: conflict,
    }),
  );

  const update = Effect.fn("Timeline.update")(
    function* (planId: string, input: MedTimelineUpdate) {
      if (!isUpdate(input)) return yield* invalid();
      const { title, due, status, doneOn } = input;
      if (doneOn !== undefined && status !== "done") return yield* invalid();
      const plan = yield* readPlan(planId);
      if (
        plan.patientId !== input.patientId ||
        plan.patientVersion !== input.patientVersion ||
        plan.reviewVersion !== input.reviewVersion ||
        (plan.status === "planned" ? status === "open" : status !== "open")
      ) {
        return yield* conflict();
      }

      const atTime = input.atTime === undefined ? plan.atTime : input.atTime;
      const reminderDays = input.reminderDays ?? plan.reminderDays;
      if (atTime !== plan.atTime || reminderDays !== plan.reminderDays) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE plans SET at_time = ${atTime}, reminder_days = ${reminderDays},
          updated_at = ${at} WHERE id = ${planId}`;
        yield* sql`UPDATE notes SET updated_at = ${at} WHERE id = ${plan.noteId}`;
      }
      yield* store.updatePlan({ planId, title, due, status, doneOn });
      return yield* readPlan(planId);
    },
    Audit.clinicalTransaction(sql),
    Effect.catchTags({
      SqlError: storageFailure("update"),
      PatientStoreError: storageFailure("update"),
      PlanNotFoundError: conflict,
      RowChangedError: conflict,
      RowOutOfReachError: conflict,
      PlanNotDoneError: invalid,
      BlankFieldError: invalid,
      InvalidDateError: invalid,
      InvalidChoiceError: invalid,
    }),
  );

  const day = Effect.fn("Timeline.day")(
    function* (day: string) {
      if (!isDate(day)) return yield* invalid();
      const plans = yield* sql<MedTimelineDay["plans"][number]>`
        SELECT ${columns},
          CASE WHEN pl.due < ${day} THEN 'overdue'
               WHEN pl.due = ${day} THEN 'due' ELSE 'reminder' END AS timing
        ${livePlans}
        AND pl.status = 'planned' AND julianday(pl.due) - julianday(${day}) <= pl.reminder_days
        ORDER BY pl.due, pl.at_time IS NULL, pl.at_time, pl.id
      `;
      const { inbox, patients } = yield* store.listNeedsYou();
      const reviewItem = (note: PatientStore.WaitingNote, patient?: PatientStore.Patient) => ({
        noteId: note.id,
        title: note.title,
        patientId: patient?.id ?? null,
        patientName: patient?.name ?? null,
        patientUrn: patient?.urn ?? null,
        draftLabs: note.draftLabs,
        draftPlans: note.draftPlans,
      });
      const review = [
        ...inbox.map((note) => reviewItem(note)),
        ...patients.flatMap(({ patient, notes }) => notes.map((note) => reviewItem(note, patient))),
      ];
      return { plans, review };
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: storageFailure("day"), PatientStoreError: storageFailure("day") }),
  );

  const patient = Effect.fn("Timeline.patient")(
    function* (patientId: string) {
      const { reviewVersion: patientVersion } = yield* store.getPatient(patientId);
      const plans = yield* sql<MedTimelinePlan>`
        SELECT ${columns} ${livePlans} AND pl.patient_id = ${patientId}
        ORDER BY pl.status <> 'planned', pl.due, pl.at_time IS NULL, pl.at_time, pl.id
      `;
      const attachments = yield* sql<MedTimelinePatient["attachments"][number]>`
        SELECT n.id AS "noteId", count(f.id) + coalesce(d.file_count, 0) AS count,
          coalesce(d.file_count, 0) AS "reportFiles"
        FROM notes n LEFT JOIN note_files f ON f.note_id = n.id
        LEFT JOIN med_documents d ON d.note_id = n.id
        WHERE n.patient_id = ${patientId} GROUP BY n.id HAVING count > 0
      `;
      const chats = yield* sql<MedTimelinePatient["chats"][number]>`
        SELECT t.thread_id AS "threadId", t.updated_at AS "linkedAt"
        FROM thread_patients t
        WHERE t.patient_id = ${patientId} AND t.confirmed = 1 AND t.conflicted = 0
          AND NOT EXISTS (SELECT 1 FROM notes n
            WHERE n.thread_id = t.thread_id AND n.patient_id = t.patient_id)
      `;
      return { patientId, patientVersion, plans, attachments, chats };
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: storageFailure("patient"),
      PatientStoreError: storageFailure("patient"),
      PatientNotFoundError: conflict,
    }),
  );

  return Timeline.of({ create, update, day, patient });
});

export const layer = Layer.effect(Timeline, make);
