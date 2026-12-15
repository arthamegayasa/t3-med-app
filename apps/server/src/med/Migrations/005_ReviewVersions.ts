import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // UPDATE OF fires even when two writes set the same millisecond. Recomputing a baseline
  // alone never touches updated_at and must not invalidate other results on an open page.
  for (const name of ["labs", "plans"]) {
    const table = sql(name);
    yield* sql`ALTER TABLE ${table} ADD COLUMN review_version TEXT NOT NULL DEFAULT ''`;
    yield* sql`UPDATE ${table} SET review_version = hex(randomblob(16))`;
    for (const event of ["insert", "update"]) {
      const trigger = sql(`${name}_review_version_${event}`);
      const action = event === "insert" ? sql`INSERT` : sql`UPDATE OF updated_at`;
      yield* sql`
        CREATE TRIGGER ${trigger} AFTER ${action} ON ${table}
        BEGIN
          UPDATE ${table} SET review_version = hex(randomblob(16)) WHERE id = NEW.id;
        END
      `;
    }
  }
});
