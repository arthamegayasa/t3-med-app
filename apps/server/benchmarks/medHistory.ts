/** Run with node apps/server/benchmarks/medHistory.ts. All data is generated in a scoped directory. */
import * as NodeV8 from "node:v8";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as MedDatabase from "../src/med/MedDatabase.ts";
import * as PatientStore from "../src/med/PatientStore.ts";
import { layerStore, seed } from "../testkit/MedHistoryFixture.ts";

const milliseconds = (duration: Duration.Duration) => Math.round(Duration.toMillis(duration));
const heap = () => NodeV8.getHeapStatistics().used_heap_size;

Effect.gen(function* () {
  const store = yield* PatientStore.PatientStore;
  const sql = yield* MedDatabase.MedDatabase;
  yield* seed.pipe(sql.withTransaction);
  const startHeap = heap();
  const [listed, directory] = yield* Effect.timed(store.listPatients());
  const [matched, match] = yield* Effect.timed(store.findPatientByUrn("SY-10000"));
  const [queued, review] = yield* Effect.timed(store.listNeedsYou());
  const [loaded, home] = yield* Effect.timed(store.getPatientHome("p-1"));
  const [viewed, labs] = yield* Effect.timed(store.listLabs({ patientId: "p-1" }));
  // Sample while these synthetic results are still reachable. This is neither peak RSS nor a gate.
  const endHeap = heap();
  yield* Console.log("Med synthetic scale", {
    patients: directory.length,
    found: Option.isSome(match),
    queue: review.patients.length,
    notes: home.notes.length,
    results: labs.length,
    directoryMs: milliseconds(listed),
    urnMs: milliseconds(matched),
    queueMs: milliseconds(queued),
    chartMs: milliseconds(loaded),
    historyMs: milliseconds(viewed),
    heapChangeMiB: Math.round((endHeap - startHeap) / (1024 * 1024)),
  });
}).pipe(Effect.provide(layerStore), NodeRuntime.runMain);
