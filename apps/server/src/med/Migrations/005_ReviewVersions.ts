// T3 Med: opaque review versions bind each confirmation to both the row and its patient.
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

    // Do not change the clinical timestamps or the status of an already confirmed entry.
    // A name/URN correction or a trip away from and back to a thread must retire old approvals.
    yield* sql`
      CREATE TRIGGER ${sql(`${name}_review_patient`)}
      AFTER UPDATE OF name, urn, date_of_birth, sex ON patients
      WHEN OLD.name IS NOT NEW.name OR OLD.urn IS NOT NEW.urn
        OR OLD.date_of_birth IS NOT NEW.date_of_birth OR OLD.sex IS NOT NEW.sex
      BEGIN
        UPDATE ${table} SET review_version = hex(randomblob(16)) WHERE patient_id = NEW.id;
      END
    `;
    yield* sql`
      CREATE TRIGGER ${sql(`${name}_review_link`)}
      AFTER UPDATE OF patient_id ON thread_patients WHEN OLD.patient_id IS NOT NEW.patient_id
      BEGIN
        UPDATE ${table} SET review_version = hex(randomblob(16))
        WHERE source_note_id IN (SELECT id FROM notes WHERE thread_id = NEW.thread_id);
      END
    `;
  }
});
