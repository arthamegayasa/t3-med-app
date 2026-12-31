import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as MedDatabase from "../src/med/MedDatabase.ts";
import * as PatientStore from "../src/med/PatientStore.ts";

export const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-scale-" });
    return PatientStore.layer.pipe(
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(folder, "synthetic.sqlite"))),
    );
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Exercise the migrated database, including its review and audit triggers. The fixture exceeds
// SQLite's variable limit in one chart. Only synthetic totals and elapsed times can reach the log.
export const seed = Effect.gen(function* () {
  const sql = yield* MedDatabase.MedDatabase;
  const at = "2026-12-01T01:02:03.000Z";
  yield* sql`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 10000)
    INSERT INTO patients (id, name, urn, urn_key, created_at, updated_at)
      SELECT 'p-' || i, printf('Synthetic %05d', i), printf('SY-%05d', i), printf('SY%05d', i), ${at}, ${at} FROM ids
  `;
  yield* sql`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 32770)
    INSERT INTO notes (id, patient_id, title, date, kind, created_at, updated_at)
      SELECT 'history-' || i, 'p-1', 'Synthetic history', '2026-11-10', 'clinical_note', ${at}, ${at} FROM ids
  `;
  yield* sql`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 2500)
    INSERT INTO notes (id, patient_id, title, date, kind, needs_you, created_at, updated_at)
      SELECT 'report-' || i, 'p-' || i, 'Synthetic report', '2026-11-10', 'lab_sheet', 'Review', ${at}, ${at} FROM ids
  `;
  yield* sql`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 40)
    INSERT INTO lab_tests (id, name, created_at, updated_at)
      SELECT 't-' || i, 'Synthetic test ' || i, ${at}, ${at} FROM ids
  `;
  yield* sql`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 12000)
    INSERT INTO labs (id, patient_id, lab_test_id, test_as_written, value, unit, collected, status, is_baseline, value_in_baseline_unit, source_note_id, created_at, updated_at)
      SELECT 'l-' || i, 'p-1', 't-' || (1 + i % 40), 'Synthetic test', i % 10, 'unit', date('2026-11-01', '-' || (i/40) || ' days'),
        CASE WHEN i <= 40 THEN 'draft' ELSE 'verified' END,
        i > 11960, CASE WHEN i > 40 AND i <= 11960 THEN i % 10 END, 'report-1', ${at}, ${at} FROM ids
  `;
  yield* sql`
    INSERT INTO labs (id, patient_id, lab_test_id, test_as_written, value, collected, status, source_note_id, created_at, updated_at)
      SELECT 'draft-' || id, patient_id, 't-2', 'Synthetic', 0, '2026-11-10', 'draft', id, ${at}, ${at}
        FROM notes WHERE kind='lab_sheet' AND patient_id <> 'p-1'
  `;
});
