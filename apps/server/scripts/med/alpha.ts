#!/usr/bin/env node
/** T3 Med: seed the isolated Linux alpha through the patient service. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as MedDatabase from "../../src/med/MedDatabase.ts";
import * as PatientStore from "../../src/med/PatientStore.ts";

export const seedAlpha = Effect.gen(function* () {
  const store = yield* PatientStore.PatientStore;
  const sql = yield* MedDatabase.MedDatabase;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if ((yield* store.listPatients()).length !== 0) return;
      const budi = yield* store.createPatient({
        name: "Budi Santoso",
        urn: "00123456",
        sex: "male",
        dateOfBirth: "1970-05-24",
        diagnoses: "Post-stroke rehabilitation",
      });
      const ayu = yield* store.createPatient({
        name: "Ayu Lestari",
        urn: "00123457",
        sex: "female",
        dateOfBirth: "1988-03-11",
      });
      yield* store.createPatient({ name: "Made Wijaya", urn: "00123458", sex: "male" });
      const addNote = Effect.fn("MedAlpha.addNote")(function* (
        patientId: string | null,
        date: string,
        kind: PatientStore.NoteKind,
        title: string,
        summary: string,
      ) {
        const note = yield* store.upsertThreadNote({
          patientId,
          date,
          kind,
          title,
          summary,
          threadId: "alpha-fixture-" + title + date,
        });
        // No chat thread exists for an imported synthetic document.
        yield* sql`UPDATE notes SET thread_id = NULL WHERE id = ${note.id}`;
        return { patientId, sourceNoteId: note.id };
      });
      const visits = [
        ["2026-09-13", 228, 154, 38, 180],
        ["2026-12-05", 212, 136, 43, 165],
        ["2026-12-26", 194, 120, 46, 140],
      ] as const;
      for (const [collected, total, ldl, hdl, tg] of visits) {
        const owner = yield* addNote(
          budi.id,
          collected,
          "lab_sheet",
          "Lipid panel",
          "Synthetic serum chemistry report. Reference limits are examples only.",
        );
        const result = (
          testAsWritten: string,
          value: number,
          referenceRange: string,
          flag: PatientStore.LabFlag,
        ) => ({
          testAsWritten,
          value,
          unit: "mg/dL",
          collected,
          referenceRange,
          flag,
          lab: "Demo laboratory",
        });
        yield* store.fileLabs({
          ...owner,
          results: [
            result("Total cholesterol", total, "<200", total === 194 ? "normal" : "high"),
            result("LDL", ldl, "<100", "high"),
            result("HDL", hdl, "≥40", hdl === 38 ? "low" : "normal"),
            result("Triglycerides", tg, "<150", tg === 140 ? "normal" : "high"),
          ],
        });
        yield* store.verifyNote(owner.sourceNoteId);
      }
      const draft = yield* addNote(
        budi.id,
        "2026-12-26",
        "lab_sheet",
        "Blood count",
        "Sample awaiting manual review.",
      );
      yield* store.fileLabs({
        ...draft,
        results: [
          {
            testAsWritten: "Hemoglobin",
            value: 13.9,
            unit: "g/dL",
            referenceRange: "13–17",
            collected: "2026-12-26",
          },
        ],
      });
      yield* addNote(
        budi.id,
        "2026-12-24",
        "imaging_report",
        "Brain MRI",
        "Synthetic report. Chronic changes in the left corona radiata.",
      );
      const eeg = yield* addNote(
        budi.id,
        "2026-12-28",
        "other",
        "Routine EEG",
        "Synthetic report. Symmetric background during this recording.",
      );
      yield* store.filePlans({
        ...eeg,
        plans: [{ title: "Review rehabilitation progress", due: "2027-01-14", type: "follow_up" }],
      });
      yield* store.verifyNote(eeg.sourceNoteId);
      yield* addNote(
        ayu.id,
        "2026-12-18",
        "clinical_note",
        "Follow-up",
        "Fictional visit for review of prior notes.",
      );
      yield* addNote(
        null,
        "2026-12-22",
        "other",
        "Unidentified report",
        "Confirm the patient before assigning this fictional document.",
      );
    }),
  );
});

if (import.meta.main) {
  const command = Command.make("med-alpha", {}, () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const database = path.resolve(
        import.meta.dirname,
        "../../../../.alpha1/data/userdata/t3med.sqlite",
      );
      const services = PatientStore.layer.pipe(
        Layer.provideMerge(MedDatabase.layerFromPath(database)),
        Layer.provide(NodeCrypto.layer),
      );
      yield* Effect.provide(seedAlpha, services);
    }),
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
