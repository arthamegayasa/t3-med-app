import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { seedAlpha } from "../../scripts/med/alpha.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

const openProfile = (database: string) =>
  PatientStore.layer.pipe(Layer.provideMerge(MedDatabase.layerFromPath(database)));

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))(
  "Synthetic Linux alpha profile",
  (it) => {
    it.effect("keeps edits, lab status and Inbox isolation after a restart", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-synthetic-alpha-" });
        const database = path.join(dir, "t3med.sqlite");
        const id = yield* Effect.gen(function* () {
          yield* seedAlpha;
          const store = yield* PatientStore.PatientStore;
          const patients = yield* store.listPatients();
          assert.lengthOf(patients, 3);
          const example = patients.find((patient) => patient.urn === "00123456")!;
          yield* store.updatePatient(example.id, {
            reviewVersion: example.reviewVersion,
            name: "Fictional revised name",
          });
          return example.id;
        }).pipe(Effect.provide(openProfile(database)));
        yield* Effect.gen(function* () {
          yield* seedAlpha;
          const store = yield* PatientStore.PatientStore;
          assert.lengthOf(yield* store.listPatients(), 3);
          const record = yield* store.getPatientRecord({ patientId: id });
          assert.strictEqual(record.patient.name, "Fictional revised name");
          assert.lengthOf(
            record.labs.filter((row) => row.status === "verified"),
            12,
          );
          assert.lengthOf(
            record.labs.filter((row) => row.status === "draft"),
            1,
          );
          const { inbox } = yield* store.listNeedsYou();
          assert.lengthOf(inbox, 1);
          assert.isNull(inbox[0]!.threadId);
          assert.lengthOf(yield* store.listThreadPatients(), 0);
        }).pipe(Effect.provide(openProfile(database)));
      }),
    );
  },
);
