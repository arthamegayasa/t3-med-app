import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // No time or specimen identity can be inferred for an existing result.
  yield* sql`ALTER TABLE labs ADD COLUMN draw_ref TEXT NOT NULL DEFAULT ''`;
});
