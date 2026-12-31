import { MedTimelineDate } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { compareToBaseline, normaliseUnit } from "./labs.ts";

const validDay = Schema.is(MedTimelineDate);

interface Reading {
  readonly id: string;
  readonly value: number | null;
  readonly unit: string;
  readonly test: string;
  readonly collected: string;
  readonly verified: number;
  readonly isBaseline: number;
  readonly converted: number | null;
  readonly change: number | null;
  readonly percent: number | null;
}

const usable = (row: Reading): row is Reading & { value: number } =>
  row.verified === 1 &&
  Number.isFinite(row.value) &&
  validDay(row.collected) &&
  Result.isSuccess(normaliseUnit(row.unit));

/** Rebuild one indexed patient/test history in the caller's transaction. An opaque row id
 * cannot establish which of two specimens on the same day was collected first. */
export const recomputeVerifiedBaseline = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  patientId: string,
  labTestId: string,
) {
  const rows = yield* sql<Reading>`
    SELECT l.id, l.value, l.unit, l.collected, COALESCE(t.test_id, l.test_as_written) AS test,
      (l.status = 'verified' AND l.removed_at IS NULL) AS verified,
      l.is_baseline AS "isBaseline", l.value_in_baseline_unit AS converted,
      l.change_from_baseline AS change, l.change_percent AS percent
    FROM labs l JOIN lab_tests t ON t.id = l.lab_test_id
    WHERE l.patient_id = ${patientId} AND l.lab_test_id = ${labTestId}
    ORDER BY l.collected
  `;
  const dates = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    if (row.verified !== 1) continue;
    if (dates.has(row.collected)) repeated.add(row.collected);
    dates.add(row.collected);
  }
  const first = rows.find(usable);
  const baseline = first && !repeated.has(first.collected) ? first : undefined;
  for (const row of rows) {
    const anchor = row === baseline ? 1 : 0;
    const comparison =
      baseline && row.collected > baseline.collected && !repeated.has(row.collected) && usable(row)
        ? Result.getOrUndefined(
            compareToBaseline({
              test: row.test,
              baseline: baseline.value,
              baselineUnit: baseline.unit,
              value: row.value,
              unit: row.unit,
            }),
          )
        : undefined;
    const valid =
      comparison && Number.isFinite(comparison.value) && Number.isFinite(comparison.change);
    const converted = valid ? comparison.value : null;
    const change = valid ? comparison.change : null;
    const percent =
      valid && Number.isFinite(comparison.changePercent) ? comparison.changePercent : null;
    if (
      row.isBaseline === anchor &&
      row.converted === converted &&
      row.change === change &&
      row.percent === percent
    )
      continue;
    yield* sql`
      UPDATE labs SET is_baseline = ${anchor}, value_in_baseline_unit = ${converted},
        change_from_baseline = ${change}, change_percent = ${percent}
      WHERE id = ${row.id}
    `;
  }
});
