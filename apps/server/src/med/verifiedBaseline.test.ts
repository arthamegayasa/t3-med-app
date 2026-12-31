import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as MedDatabase from "./MedDatabase.ts";
import migrate from "./Migrations/012_VerifiedBaseline.ts";
import * as PatientStore from "./PatientStore.ts";

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "synthetic-baseline-" });
    return PatientStore.layer.pipe(
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(folder, "synthetic.sqlite"))),
    );
  }),
).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const result = (collected: string, value: number, unit = "mg/dL") => ({
  testAsWritten: "LDL",
  value,
  unit,
  collected,
  referenceRange: "As printed on synthetic sheet",
});

const setup = Effect.gen(function* () {
  const store = yield* PatientStore.PatientStore;
  const { id: patientId } = yield* store.createPatient({ name: "Synthetic" });
  const { id: sourceNoteId } = yield* store.upsertThreadNote({
    patientId,
    threadId: "synthetic",
    title: "Import",
    date: "2026-04-01",
  });
  const file = (...results: PatientStore.LabResultInput[]) =>
    store.fileLabs({ patientId, sourceNoteId, results });
  const read = store.listLabs({ patientId });
  return { store, file, read, sourceNoteId, patientId };
});

const noComparison = (row: PatientStore.Lab) => {
  assert.deepInclude(row, {
    isBaseline: false,
    baseline: null,
    valueInBaselineUnit: null,
    changeUnit: null,
    changeFromBaseline: null,
    changePercent: null,
  });
};

it.effect(
  "only a verified earlier import can replace a baseline, including after undo and restore",
  () =>
    Effect.gen(function* () {
      const { store, file, read, sourceNoteId, patientId } = yield* setup;
      const drafts = yield* file(result("2026-02-01", 80), result("2026-03-01", 75));
      drafts.forEach(noComparison);
      const verified = yield* store.verifyNote(sourceNoteId);
      const [older] = yield* file(result("2026-01-01", 100));
      noComparison(older!);
      const check = Effect.fnUntraced(function* (value: number) {
        const rows = yield* read;
        assert.deepStrictEqual(
          rows.filter((r) => r.isBaseline).map((r) => r.value),
          [value],
        );
        assert.strictEqual(rows.at(-1)?.changeFromBaseline, 75 - value);
        assert.strictEqual(rows.at(-1)?.baseline?.value, value);
        assert.strictEqual(rows.at(-1)?.referenceRange, "As printed on synthetic sheet");
      });
      yield* check(80);
      const review = (lab: PatientStore.Lab, verified: boolean) =>
        store.setLabVerified({ labId: lab.id, reviewVersion: lab.reviewVersion, verified });
      yield* review(older!, true);
      yield* check(100);
      yield* review((yield* read)[0]!, false);
      noComparison((yield* read)[0]!);
      yield* check(80);
      yield* store.verifyNote(sourceNoteId);
      yield* check(100);
      const remove = (lab: PatientStore.Lab, removed: boolean) => {
        const input = { labId: lab.id, removed, reviewVersion: lab.reviewVersion };
        return store.setLabRemoved(input);
      };
      yield* remove((yield* read)[0]!, true);
      yield* check(80);
      const removed = (yield* store.listRemoved(patientId)).labs[0]!;
      noComparison(removed);
      yield* remove(removed, false);
      yield* check(100);
      yield* store.returnNoteRowsToDraft(sourceNoteId, verified.reviewed);
      (yield* read).slice(1).forEach(noComparison);
    }).pipe(Effect.provide(layer)),
);

it.effect("only restores a verified comparison when the correction is undone", () =>
  Effect.gen(function* () {
    const { store, file, read, sourceNoteId } = yield* setup;
    yield* file(result("2026-01-01", 90), result("2026-02-01", 75));
    yield* store.verifyNote(sourceNoteId);
    const [first] = yield* read;
    const corrected = yield* store.correctLab({
      labId: first!.id,
      reviewVersion: first!.reviewVersion,
      value: 91,
      valueText: "91",
    });
    noComparison(corrected);
    assert.isTrue((yield* read)[1]!.isBaseline);
    const restored = yield* store.undoLabCorrection({
      labId: corrected.id,
      reviewVersion: corrected.reviewVersion,
      revisionId: corrected.revisions[0]!.id,
    });
    assert.isTrue(restored.isBaseline);
    assert.strictEqual((yield* read)[1]!.changeFromBaseline, -15);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "never orders tied specimens or compares incompatible, missing or nonnumeric results",
  () =>
    Effect.gen(function* () {
      const { store, file, read, sourceNoteId, patientId } = yield* setup;
      yield* file(
        result("2026-01-01", 90),
        result("2026-01-01", 91),
        result("2026-02-01", 75),
        result("2026-03-01", 73, "unrelated"),
        result("2026-04-01", 74, ""),
        { ...result("2026-05-01", 0), value: null, valueText: "negative" },
      );
      yield* store.verifyNote(sourceNoteId);
      (yield* read).forEach(noComparison);
      const [first] = yield* read;
      yield* store.setLabVerified({
        labId: first!.id,
        reviewVersion: first!.reviewVersion,
        verified: false,
      });
      const rows = yield* read;
      assert.isTrue(rows[1]!.isBaseline);
      assert.strictEqual(rows[2]!.baseline?.value, rows[1]!.value);
      rows.slice(3).forEach(noComparison);
      yield* file(result("2026-02-01", 74));
      yield* store.verifyNote(sourceNoteId, {
        labs: (yield* read).filter(
          (row) => row.status === "draft" && row.collected === "2026-02-01",
        ),
        plans: [],
      });
      const tied = (yield* store.getPatientRecord({ patientId })).labs.filter(
        (row) => row.collected === "2026-02-01",
      );
      assert.lengthOf(tied, 2);
      tied.forEach(noComparison);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "repairs legacy draft anchors without changing clinical values, stamps or review versions",
  () =>
    Effect.gen(function* () {
      const { store, file, read, sourceNoteId, patientId } = yield* setup;
      const sql = yield* MedDatabase.MedDatabase;
      yield* file(result("2026-02-01", 80), result("2026-03-01", 75));
      yield* store.verifyNote(sourceNoteId);
      const [older] = yield* file(result("2026-01-01", 100));
      const expected = yield* read;
      yield* sql`
      UPDATE labs SET is_baseline = (id = ${older!.id}),
        value_in_baseline_unit = value, change_from_baseline = value - 100, change_percent = value - 100
    `;
      yield* migrate.pipe(Effect.provideService(SqlClient.SqlClient, sql), sql.withTransaction);
      assert.deepStrictEqual(yield* read, expected);
      const [stale] = yield* sql`SELECT id FROM labs WHERE status = 'draft' AND
      (is_baseline = 1 OR value_in_baseline_unit IS NOT NULL OR change_from_baseline IS NOT NULL OR change_percent IS NOT NULL)`;
      assert.isUndefined(stale);
      const threadId = "synthetic";
      const { threadVersion } = yield* store.getThreadIdentity(threadId);
      yield* store.confirmIdentity({
        threadId,
        threadVersion,
        target: { patientId, patientVersion: (yield* store.getPatient(patientId)).reviewVersion },
      });
      const agent = yield* store.getPatientRecordFromThread({ threadId, patientId, test: "LDL" });
      noComparison(agent.labs[0]!);
      assert.strictEqual(agent.labs[2]!.baseline?.value, 80);
      assert.strictEqual(agent.labs[2]!.changeFromBaseline, -5);
    }).pipe(Effect.provide(layer)),
);

it.effect("does not choose a previous value from a tied day hidden by the home page limit", () =>
  Effect.gen(function* () {
    const { store, file, sourceNoteId, patientId } = yield* setup;
    yield* file(result("2026-01-01", 80), result("2026-01-01", 79), result("2026-02-01", 75));
    yield* store.verifyNote(sourceNoteId);
    const home = yield* store.getPatientHome(patientId);
    assert.deepStrictEqual(
      home.verifiedLabs.map((row) => row.value),
      [75],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "retains the latest report without presenting an incompatible earlier value as prior",
  () =>
    Effect.gen(function* () {
      const { store, file, sourceNoteId, patientId } = yield* setup;
      yield* file(result("2026-01-01", 80), result("2026-02-01", 75, "other"));
      yield* store.verifyNote(sourceNoteId);
      const home = yield* store.getPatientHome(patientId);
      assert.deepStrictEqual(
        home.verifiedLabs.map((row) => row.value),
        [75],
      );
      assert.lengthOf(yield* store.listLabs({ patientId }), 2);
    }).pipe(Effect.provide(layer)),
);
