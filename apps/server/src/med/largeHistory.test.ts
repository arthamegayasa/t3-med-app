import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { layerStore, seed } from "../../testkit/MedHistoryFixture.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

it.effect("preserves the review queue and history beyond one SQL parameter per note", () =>
  Effect.gen(function* () {
    const store = yield* PatientStore.PatientStore;
    const sql = yield* MedDatabase.MedDatabase;
    yield* seed.pipe(sql.withTransaction);
    const directory = yield* store.listPatients();
    assert.lengthOf(directory, 10000);
    const last = yield* store.findPatientByUrn("SY-10000");
    assert.strictEqual(Option.getOrUndefined(last)?.id, "p-10000");
    const review = yield* store.listNeedsYou();
    assert.lengthOf(review.patients, 2500);
    assert.isTrue(
      review.patients.every(
        (entry) =>
          entry.notes.length === 1 &&
          entry.notes[0]!.patientId === entry.patient.id &&
          entry.draftLabs === (entry.patient.id === "p-1" ? 40 : 1) &&
          entry.notes[0]!.draftLabRows.every((row) => row.patientId === entry.patient.id),
      ),
    );
    const home = yield* store.getPatientHome("p-1");
    assert.lengthOf(home.notes, 32771);
    assert.strictEqual(home.draftLabs, 40);
    assert.lengthOf(home.verifiedLabs, 80);
    assert.isTrue(
      home.verifiedLabs.every((lab) => lab.status === "verified" && lab.patientId === "p-1"),
    );
    const labs = yield* store.listLabs({ patientId: "p-1" });
    assert.lengthOf(labs, 12000);
    assert.lengthOf(
      labs.filter((lab) => lab.isBaseline),
      40,
    );
    assert.lengthOf(
      labs.filter((lab) => lab.baseline !== null),
      11920,
    );
    assert.isTrue(labs.every((lab) => lab.baseline === null || lab.baseline.value === lab.value));
    assert.isTrue(labs.every((lab) => lab.sourceNoteId === "report-1"));
  }).pipe(Effect.provide(layerStore)),
);
