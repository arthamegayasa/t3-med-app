import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as LabViews from "./labViews.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

it.layer(NodeServices.layer)("Lab views", (it) => {
  it.effect(
    "shares the doctor's ordered selection across sessions and keeps a stale save out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-lab-views-" });
        const layer = LabViews.layer.pipe(
          Layer.provide(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
        );
        const read = LabViews.LabViews.use((service) => service.read()).pipe(Effect.provide(layer));
        const { views, catalogue } = yield* read;
        assert.strictEqual(views.version, 0);
        assert.isNull(views.defaultId);
        assert.deepStrictEqual(views.presets.find((preset) => preset.id === "lipids")?.testIds, [
          "cholesterol_total",
          "ldl",
          "hdl",
          "triglycerides",
        ]);
        assert.exists(views.presets.find((preset) => preset.name === "Vascular"));
        const available = new Set(catalogue.map((test) => test.id));
        for (const preset of views.presets) {
          for (const testId of preset.testIds) assert.isTrue(available.has(testId));
        }

        const edited = {
          version: 0,
          defaultId: "lipids",
          presets: [{ id: "lipids", name: "Follow-up", testIds: ["hdl", "ldl"] }],
        };
        const save = LabViews.LabViews.use((service) => service.save(edited)).pipe(
          Effect.provide(layer),
        );
        const saved = yield* save;
        assert.strictEqual(saved.version, 1);
        assert.strictEqual((yield* Effect.flip(save))._tag, "MedLabViewsConflictError");
        assert.deepStrictEqual((yield* read).views, { ...edited, version: 1 });
        const second = { version: 1, defaultId: null, presets: [] };
        const update = LabViews.LabViews.use((service) => service.save(second)).pipe(
          Effect.provide(layer),
        );
        assert.strictEqual((yield* update).version, 2);
        assert.strictEqual((yield* Effect.flip(update))._tag, "MedLabViewsConflictError");
        assert.deepStrictEqual((yield* read).views, { ...second, version: 2 });
      }),
  );

  it.effect(
    "rejects ambiguous names, missing defaults and keys outside the shared test catalogue",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-lab-views-" });
        const layer = LabViews.layer.pipe(
          Layer.provide(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
        );
        const one = { id: "one", name: "Lipids", testIds: ["ldl"] };
        const two = { id: "two", name: "lipids", testIds: ["hdl"] };
        yield* LabViews.LabViews.use((service) =>
          Effect.gen(function* () {
            for (const presets of [
              [one, two],
              [one, { ...one, name: "Duplicate key" }],
              [{ ...one, name: " " }],
              [{ ...one, name: "ALL LABS" }],
              [{ ...one, testIds: [] }],
              [{ ...one, testIds: ["hdl", "hdl"] }],
              [{ ...one, testIds: ["patient_1"] }],
            ]) {
              const error = yield* Effect.flip(
                service.save({ version: 0, presets, defaultId: null }),
              );
              assert.strictEqual(error._tag, "MedLabViewsInvalidError");
            }
            const error = yield* Effect.flip(
              service.save({ version: 0, presets: [one], defaultId: "two" }),
            );
            assert.strictEqual(error._tag, "MedLabViewsInvalidError");
            assert.strictEqual((yield* service.read()).views.version, 0);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "saves catalogue choices without storing result fields or changing the patient record",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-lab-views-" });
        const layer = Layer.merge(LabViews.layer, PatientStore.layer).pipe(
          Layer.provide(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
          Layer.provide(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const service = yield* LabViews.LabViews;
          const store = yield* PatientStore.PatientStore;
          const { id: patientId } = yield* store.createPatient({ name: "Test patient" });
          const note = yield* store.upsertThreadNote({
            threadId: "thread-1",
            patientId,
            title: "Test note",
            date: "2026-01-01",
          });
          const [first, second] = yield* store.fileLabs({
            sourceNoteId: note.id,
            patientId,
            results: [
              { testAsWritten: "TSH", value: 3, collected: "2026-01-01" },
              { testAsWritten: "TSH (other)", value: 4, collected: "2026-01-01" },
            ],
          });
          const before = yield* store.getPatientRecord({ patientId });
          const { catalogue } = yield* service.read();
          assert.deepStrictEqual(catalogue.find((entry) => entry.id === "tsh")?.labTestIds, [
            first!.labTestId,
          ]);
          const other = catalogue.find((entry) => entry.name === "TSH (other)")!;
          assert.deepStrictEqual(other.labTestIds, [second!.labTestId]);
          const preset = { id: "custom", name: "Selected", testIds: [other.id, "tsh"] };
          const input = {
            version: 0,
            defaultId: null,
            presets: [{ ...preset, patientId, value: 3 }],
          };
          const saved = yield* service.save(input);
          assert.deepStrictEqual(saved.presets, [preset]);
          assert.deepStrictEqual((yield* service.read()).views.presets, [preset]);
          assert.deepStrictEqual(yield* store.getPatientRecord({ patientId }), before);
        }).pipe(Effect.provide(layer));
      }),
  );
});
