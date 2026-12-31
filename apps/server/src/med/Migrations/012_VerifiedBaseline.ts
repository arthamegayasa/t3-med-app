import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { recomputeVerifiedBaseline } from "../verifiedBaseline.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Older versions also cached comparisons for drafts. Never touch clinical fields or versions.
  yield* sql`
    UPDATE labs SET is_baseline = 0, value_in_baseline_unit = NULL,
      change_from_baseline = NULL, change_percent = NULL
    WHERE (patient_id IS NULL OR status <> 'verified' OR removed_at IS NOT NULL)
      AND (is_baseline = 1 OR value_in_baseline_unit IS NOT NULL
        OR change_from_baseline IS NOT NULL OR change_percent IS NOT NULL)
  `;
  // Page by the existing labs_patient_test index instead of loading every patient's labs.
  type Group = { readonly patientId: string; readonly labTestId: string };
  let cursor: Group | undefined;
  while (true) {
    const groups: ReadonlyArray<Group> = yield* sql<Group>`
      SELECT DISTINCT patient_id AS "patientId", lab_test_id AS "labTestId" FROM labs
      WHERE patient_id IS NOT NULL AND status = 'verified' AND removed_at IS NULL
        ${cursor ? sql`AND (patient_id, lab_test_id) > (${cursor.patientId}, ${cursor.labTestId})` : sql``}
      ORDER BY patient_id, lab_test_id LIMIT 256
    `;
    for (const group of groups) {
      yield* recomputeVerifiedBaseline(sql, group.patientId, group.labTestId);
    }
    if (groups.length < 256) break;
    cursor = groups.at(-1);
  }
});
