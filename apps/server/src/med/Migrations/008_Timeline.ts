import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Old and agent-filed plans have no request id and first appear on their due day.
  yield* sql`ALTER TABLE plans ADD COLUMN request_id TEXT COLLATE NOCASE`;
  yield* sql`CREATE UNIQUE INDEX plans_request_id ON plans (request_id)`;
  yield* sql`ALTER TABLE plans ADD COLUMN at_time TEXT
    CHECK (at_time GLOB '[01][0-9]:[0-5][0-9]' OR at_time GLOB '2[0-3]:[0-5][0-9]')`;
  yield* sql`ALTER TABLE plans ADD COLUMN reminder_days INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(reminder_days) = 'integer' AND reminder_days >= 0)`;
});
