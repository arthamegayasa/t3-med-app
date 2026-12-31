import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as MedDatabase from "./MedDatabase.ts";
import * as Documents from "./documents.ts";
import * as DocumentStore from "./documentStore.ts";
import * as PatientStore from "./PatientStore.ts";
import * as Timeline from "./timeline.ts";

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-timeline-" });
    return Layer.merge(
      Timeline.layer,
      DocumentStore.layer.pipe(Layer.provide(Documents.layer)),
    ).pipe(
      Layer.provideMerge(PatientStore.layer),
      Layer.provide(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
    );
  }),
);

const followUp = {
  requestId: "92df9596-a51d-41e6-b117-e3f94763a495",
  title: "Follow-up visit",
  type: "follow_up" as const,
  due: "2027-01-04",
  atTime: "10:15",
  reminderDays: 3,
};

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("Clinical day", (it) => {
  it.effect(
    "counts imported originals only for the assigned patient and lists unfiled confirmed chats",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const timeline = yield* Timeline.Timeline;
        const documents = yield* DocumentStore.DocumentStore;
        const patient = yield* store.createPatient({ name: "Synthetic patient" });
        const other = yield* store.createPatient({ name: "Another patient" });
        const files = [
          {
            name: "example.txt",
            mediaType: "text/plain" as const,
            dataBase64: Base64.encode("Synthetic report"),
          },
        ];
        const { sourceVersion } = yield* documents.inspect({ files });
        const saved = yield* documents.importReport({
          files,
          sourceVersion,
          patientId: patient.id,
          patientVersion: patient.reviewVersion,
          date: "2027-01-02",
          title: "Report",
          summary: "",
          kind: "other",
          confirmed: true,
          labs: [],
        });
        const current = yield* store.getPatient(patient.id);
        yield* store.confirmIdentity({
          threadId: "unfiled",
          threadVersion: null,
          target: { patientId: patient.id, patientVersion: current.reviewVersion },
        });
        const snapshot = yield* timeline.patient(patient.id);
        assert.deepStrictEqual(snapshot.attachments, [
          { noteId: saved.noteId, count: 1, reportFiles: 1 },
        ]);
        assert.deepInclude(snapshot.chats[0], { threadId: "unfiled" });
        const separate = yield* timeline.patient(other.id);
        assert.isEmpty(separate.attachments);
        assert.isEmpty(separate.chats);
      }).pipe(Effect.provide(layer)),
  );
  it.effect("adds a doctor-confirmed follow-up once to the agenda and patient record", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const timeline = yield* Timeline.Timeline;
      const patient = yield* store.createPatient({ name: "Test patient" });
      const input = { ...followUp, patientVersion: patient.reviewVersion };
      const created = yield* timeline.create(patient.id, input);
      const { plans } = yield* timeline.day("2027-01-01");
      assert.deepInclude(plans[0], {
        id: created.id,
        reviewVersion: created.reviewVersion,
        title: "Follow-up visit",
        status: "planned",
        patientId: patient.id,
        atTime: "10:15",
        reminderDays: 3,
      });
      const current = yield* store.getPatient(patient.id);
      assert.strictEqual(
        (yield* Effect.flip(
          timeline.create(patient.id, {
            ...input,
            patientVersion: current.reviewVersion,
          }),
        ))._tag,
        "MedTimelineConflictError",
      );
      const record = yield* store.getPatientRecord({ patientId: patient.id });
      assert.strictEqual(record.plans.length, 1);
      assert.strictEqual(record.notes.length, 1);
      assert.isNull(record.notes[0]?.threadId);
      assert.strictEqual(record.plans[0]?.id, created.id);
      assert.strictEqual(record.plans[0]?.status, "planned");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts reminders on the exact calendar day and keeps missed plans overdue", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const timeline = yield* Timeline.Timeline;
      const patient = yield* store.createPatient({ name: "Calendar test" });
      const input = { ...followUp, patientVersion: patient.reviewVersion };
      for (const fields of [
        { due: "2027-02-29" },
        { due: "2028-04-31" },
        { atTime: "24:00" },
        { atTime: "12:60" },
        { reminderDays: -1 },
        { reminderDays: 0.5 },
      ]) {
        const error = yield* Effect.flip(timeline.create(patient.id, { ...input, ...fields }));
        assert.strictEqual(error._tag, "MedTimelineInvalidError");
      }
      assert.strictEqual(
        (yield* Effect.flip(timeline.day("2027-02-29")))._tag,
        "MedTimelineInvalidError",
      );
      yield* timeline.create(patient.id, { ...input, due: "2028-03-01", reminderDays: 1 });
      assert.isEmpty((yield* timeline.day("2028-02-28")).plans);
      assert.strictEqual((yield* timeline.day("2028-02-29")).plans[0]?.timing, "reminder");
      assert.strictEqual((yield* timeline.day("2028-03-01")).plans[0]?.timing, "due");
      assert.strictEqual((yield* timeline.day("2028-03-02")).plans[0]?.timing, "overdue");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("checks patient and plan versions before editing, closing or reopening a plan", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const timeline = yield* Timeline.Timeline;
      const patient = yield* store.createPatient({ name: "Original synthetic name" });
      const renamed = yield* store.updatePatient(patient.id, { name: "Corrected synthetic name" });
      const stale = yield* Effect.flip(
        timeline.create(patient.id, {
          ...followUp,
          patientVersion: patient.reviewVersion,
        }),
      );
      assert.strictEqual(stale._tag, "MedTimelineConflictError");
      assert.isEmpty((yield* store.getPatientRecord({ patientId: patient.id })).notes);
      const created = yield* timeline.create(patient.id, {
        ...followUp,
        patientVersion: renamed.reviewVersion,
      });
      const identity = { patientId: patient.id, patientVersion: created.patientVersion };
      const original = { ...identity, reviewVersion: created.reviewVersion };
      const wrongPatient = yield* Effect.flip(
        timeline.update(created.id, {
          ...original,
          patientId: "different-patient",
          status: "cancelled",
        }),
      );
      assert.strictEqual(wrongPatient._tag, "MedTimelineConflictError");
      const stalePatient = yield* Effect.flip(
        timeline.update(created.id, {
          ...original,
          patientVersion: patient.reviewVersion,
          status: "cancelled",
        }),
      );
      assert.strictEqual(stalePatient._tag, "MedTimelineConflictError");
      const invalidCompletion = yield* Effect.flip(
        timeline.update(created.id, {
          ...original,
          status: "done",
          doneOn: "2027-02-29",
        }),
      );
      assert.strictEqual(invalidCompletion._tag, "MedTimelineInvalidError");
      const edited = yield* timeline.update(created.id, {
        ...original,
        title: "New visit",
        due: "2027-01-05",
        atTime: null,
        reminderDays: 0,
      });
      assert.notStrictEqual(edited.reviewVersion, created.reviewVersion);
      assert.isEmpty((yield* timeline.day("2027-01-04")).plans);
      assert.deepInclude((yield* timeline.day("2027-01-05")).plans[0], {
        title: "New visit",
        atTime: null,
        reminderDays: 0,
      });
      const staleClose = yield* Effect.flip(
        timeline.update(created.id, { ...original, status: "done" }),
      );
      assert.strictEqual(staleClose._tag, "MedTimelineConflictError");
      const done = yield* timeline.update(created.id, {
        ...identity,
        reviewVersion: edited.reviewVersion,
        status: "done",
        doneOn: "2027-01-06",
      });
      assert.deepInclude(done, { status: "done", doneOn: "2027-01-06" });
      assert.isEmpty((yield* timeline.day("2027-01-07")).plans);
      const saved = yield* timeline.patient(patient.id);
      assert.deepStrictEqual(saved.plans, [done]);
      assert.strictEqual(saved.patientVersion, done.patientVersion);
      const reclose = yield* Effect.flip(
        timeline.update(created.id, {
          ...identity,
          reviewVersion: done.reviewVersion,
          status: "cancelled",
        }),
      );
      assert.strictEqual(reclose._tag, "MedTimelineConflictError");
      const reopened = yield* timeline.update(created.id, {
        ...identity,
        reviewVersion: done.reviewVersion,
        status: "open",
      });
      assert.deepInclude(reopened, { status: "planned", doneOn: null });
      const cancelled = yield* timeline.update(created.id, {
        ...identity,
        reviewVersion: reopened.reviewVersion,
        status: "cancelled",
      });
      assert.strictEqual(cancelled.status, "cancelled");
      assert.isEmpty((yield* timeline.day("2027-01-07")).plans);
      yield* timeline.update(created.id, {
        ...identity,
        reviewVersion: cancelled.reviewVersion,
        status: "open",
      });
      assert.strictEqual((yield* timeline.day("2027-01-07")).plans[0]?.id, created.id);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps drafts in review and hides removed plans and archived patients", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const timeline = yield* Timeline.Timeline;
      const patient = yield* store.createPatient({ name: "Review test" });
      const note = yield* store.upsertThreadNote({
        patientId: patient.id,
        threadId: "synthetic-thread",
        title: "Review visit",
      });
      const [draft] = yield* store.filePlans({
        patientId: patient.id,
        sourceNoteId: note.id,
        plans: [followUp],
      });
      assert.isDefined(draft);
      const day = yield* timeline.day(followUp.due);
      yield* store.addNoteFiles({
        noteId: note.id,
        files: [{ name: "example.pdf", path: "private/synthetic.pdf" }],
      });
      const other = yield* store.createPatient({ name: "Other test" });
      const snapshot = yield* timeline.patient(patient.id);
      assert.isEmpty(snapshot.plans);
      assert.deepStrictEqual(snapshot.attachments, [{ noteId: note.id, count: 1, reportFiles: 0 }]);
      assert.isEmpty((yield* timeline.patient(other.id)).attachments);
      assert.isEmpty(day.plans);
      assert.deepInclude(day.review[0], { patientId: patient.id, noteId: note.id, draftPlans: 1 });
      const denied = yield* Effect.flip(
        timeline.update(draft.id, {
          patientId: patient.id,
          patientVersion: patient.reviewVersion,
          reviewVersion: draft.reviewVersion,
          status: "done",
        }),
      );
      assert.strictEqual(denied._tag, "MedTimelineConflictError");
      yield* store.verifyNote(note.id, { labs: [], plans: [draft] });
      const verified = yield* timeline.day(followUp.due);
      assert.isEmpty(verified.review);
      assert.deepInclude(verified.plans[0], { id: draft.id, atTime: null, reminderDays: 0 });
      const [before] = verified.plans;
      assert.isDefined(before);
      const changed = yield* timeline.update(draft.id, {
        patientId: patient.id,
        patientVersion: before.patientVersion,
        reviewVersion: before.reviewVersion,
        atTime: "00:00",
        reminderDays: 1,
      });
      assert.notStrictEqual(changed.reviewVersion, before.reviewVersion);
      assert.deepInclude((yield* timeline.day("2027-01-03")).plans[0], {
        atTime: "00:00",
        timing: "reminder",
      });
      yield* store.setPlanRemoved({ planId: draft.id, removed: true });
      assert.isEmpty((yield* timeline.patient(patient.id)).plans);
      assert.isEmpty((yield* timeline.day(followUp.due)).plans);
      yield* store.setPlanRemoved({ planId: draft.id, removed: false });
      assert.lengthOf((yield* timeline.day(followUp.due)).plans, 1);
      const archived = yield* store.updatePatient(patient.id, { archived: true });
      assert.isEmpty((yield* timeline.patient(patient.id)).plans);
      assert.isEmpty((yield* timeline.day(followUp.due)).plans);
      const refused = yield* Effect.flip(
        timeline.create(patient.id, {
          ...followUp,
          patientVersion: archived.reviewVersion,
        }),
      );
      assert.strictEqual(refused._tag, "MedTimelineConflictError");
    }).pipe(Effect.provide(layer)),
  );
});
