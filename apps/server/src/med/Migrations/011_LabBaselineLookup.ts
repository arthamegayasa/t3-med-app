import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The history joins each reading to its live baseline. Index just the candidates so each
  // lookup does not have to revisit every previous draw of the same test.
  yield* sql`CREATE INDEX labs_live_baseline ON labs (patient_id, lab_test_id)
    WHERE is_baseline = 1 AND removed_at IS NULL`;
});
