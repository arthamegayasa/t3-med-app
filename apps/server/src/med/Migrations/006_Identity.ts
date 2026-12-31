// T3 Med: a past association reserves a conversation but does not prove human confirmation.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE thread_patients ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0,1))`;
  yield* sql`ALTER TABLE thread_patients ADD COLUMN conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0,1))`;
  yield* sql`
    INSERT INTO thread_patients (thread_id, patient_id, created_at, updated_at)
    SELECT thread_id, MIN(patient_id), MIN(created_at), MAX(updated_at)
    FROM notes WHERE thread_id IS NOT NULL AND patient_id IS NOT NULL
    GROUP BY thread_id ON CONFLICT(thread_id) DO NOTHING
  `;
  yield* sql`
    UPDATE thread_patients SET conflicted = 1 WHERE EXISTS (
      SELECT 1 FROM notes WHERE notes.thread_id = thread_patients.thread_id
        AND notes.patient_id <> thread_patients.patient_id
    )
  `;

  for (const name of ["patients", "notes", "thread_patients"]) {
    const table = sql(name);
    const key = sql(name === "thread_patients" ? "thread_id" : "id");
    yield* sql`ALTER TABLE ${table} ADD COLUMN review_version TEXT NOT NULL DEFAULT ''`;
    yield* sql`UPDATE ${table} SET review_version = hex(randomblob(16))`;
    for (const event of ["insert", "update"]) {
      const update =
        name === "notes"
          ? sql`UPDATE OF updated_at, needs_you_handled_at, patient_id, thread_id`
          : name === "thread_patients"
            ? sql`UPDATE OF updated_at, confirmed, conflicted, patient_id`
            : sql`UPDATE OF updated_at, name, urn, sex, date_of_birth`;
      const trigger = sql(`${name}_review_version_${event}`);
      const action = event === "insert" ? sql`INSERT` : update;
      yield* sql`
        CREATE TRIGGER ${trigger} AFTER ${action} ON ${table}
        BEGIN
          UPDATE ${table} SET review_version = hex(randomblob(16)) WHERE ${key} = NEW.${key};
        END
      `;
    }
  }
  for (const name of ["labs", "plans"]) {
    yield* sql`
      CREATE TRIGGER ${sql(`${name}_review_confirmation`)}
      AFTER UPDATE OF confirmed ON thread_patients WHEN OLD.confirmed IS NOT NEW.confirmed
      BEGIN
        UPDATE ${sql(name)} SET review_version = hex(randomblob(16))
        WHERE source_note_id IN (SELECT id FROM notes WHERE thread_id = NEW.thread_id);
      END
    `;
  }
});
