import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// All fragments are migration constants. Never pass request values or clinical text.
export const auditTable = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  spec: {
    readonly table: string;
    readonly entity: string;
    readonly columns: readonly string[];
    readonly patientId?: (row: "OLD" | "NEW") => string;
    readonly relatedRef?: (row: "OLD" | "NEW") => string;
    readonly insertAction?: string;
    readonly updateAction?: string;
    readonly deleteAction?: string;
  },
) {
  const table = sql(spec.table);
  const trigger = (suffix: string) => sql(`${spec.table}_audit_${suffix}`);
  // Legacy keys and thread ids need not be anonymous. Keep the random reference on the
  // source row so the journal never needs a copy of those keys, even after a merge.
  yield* sql`ALTER TABLE ${table} ADD COLUMN audit_ref TEXT`;
  yield* sql`UPDATE ${table} SET audit_ref = hex(randomblob(16))`;
  yield* sql`CREATE TRIGGER ${trigger("immutable")} BEFORE UPDATE OF audit_ref ON ${table}
    WHEN OLD.audit_ref IS NOT NULL AND OLD.audit_ref IS NOT NEW.audit_ref
    BEGIN SELECT RAISE(ABORT, 'Immutable clinical reference'); END`;

  const patientRef = (row: "OLD" | "NEW") =>
    spec.entity === "patient"
      ? `(SELECT audit_ref FROM patients WHERE rowid = ${row}.rowid)`
      : spec.patientId
        ? `(SELECT audit_ref FROM patients WHERE id = ${spec.patientId(row)})`
        : "NULL";
  const changed = spec.columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
  for (const operation of ["insert", "update", "delete"] as const) {
    const row = operation === "delete" ? "OLD" : "NEW";
    const ref =
      operation === "insert"
        ? `(SELECT audit_ref FROM ${spec.table} WHERE rowid = NEW.rowid)`
        : `${row}.audit_ref`;
    const action = spec[`${operation}Action`] ?? `'${operation}'`;
    const previous =
      operation === "update" && spec.patientId
        ? `CASE WHEN ${spec.patientId("OLD")} IS NOT ${spec.patientId("NEW")} THEN ${patientRef("OLD")} END`
        : "NULL";
    const initialize =
      operation === "insert"
        ? sql`
      UPDATE ${table} SET audit_ref = hex(randomblob(16)) WHERE rowid = NEW.rowid;
    `
        : sql``;
    const event = operation === "update" ? `UPDATE OF ${spec.columns.join(", ")}` : operation;
    yield* sql`CREATE TRIGGER ${trigger(operation)} AFTER ${sql.literal(event)} ON ${table}
      ${operation === "update" ? sql`WHEN ${sql.literal(changed)}` : sql``}
      BEGIN
        ${initialize}
        INSERT INTO clinical_audit (actor, entity, entity_ref, patient_ref, previous_patient_ref, related_ref, action)
        VALUES (
          COALESCE((SELECT actor FROM clinical_audit_context ORDER BY depth DESC LIMIT 1), 'system'),
          ${sql.literal(`'${spec.entity}'`)}, ${sql.literal(ref)}, ${sql.literal(patientRef(row))},
          ${sql.literal(previous)}, ${sql.literal(spec.relatedRef?.(row) ?? "NULL")}, ${sql.literal(action)}
        );
      END`;
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE clinical_audit_context (
    depth INTEGER PRIMARY KEY, actor TEXT NOT NULL CHECK(actor IN ('doctor', 'agent', 'system'))
  )`;
  yield* sql`CREATE TABLE clinical_audit (
    sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
    occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      CHECK(occurred_at IS strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)),
    actor TEXT NOT NULL CHECK(actor IN ('doctor', 'agent', 'system')),
    entity TEXT NOT NULL CHECK(entity IN (
      'patient','note','attachment','thread','plan','lab','revision','document','document_file'
    )),
    entity_ref TEXT NOT NULL,
    patient_ref TEXT,
    previous_patient_ref TEXT,
    related_ref TEXT,
    action TEXT NOT NULL CHECK(action IN (
      'insert','update','delete','archive','restore','activate','assign','unassign','reassign',
      'confirm','detach','conflict','resolve','reopen','verify','draft','remove','complete','cancel',
      'correct','undo'
    )),
    outcome TEXT NOT NULL DEFAULT 'committed' CHECK(outcome = 'committed')
  ) STRICT`;
  for (const op of ["update", "delete", "insert"]) {
    // REPLACE can silently delete a conflicting primary key with recursive triggers off.
    const replacing =
      op === "insert"
        ? sql`WHEN EXISTS (
      SELECT 1 FROM clinical_audit WHERE sequence = NEW.sequence
    )`
        : sql``;
    yield* sql`CREATE TRIGGER ${sql(`clinical_audit_guard_${op}`)}
      BEFORE ${sql.literal(op)} ON clinical_audit ${replacing}
      BEGIN SELECT RAISE(ABORT, 'Append-only clinical audit'); END`;
  }
  for (const column of ["entity_ref", "patient_ref", "previous_patient_ref", "related_ref"]) {
    const ref = sql(column);
    yield* sql`CREATE TRIGGER ${sql(`clinical_audit_guard_${column}`)} BEFORE INSERT ON clinical_audit
      WHEN NEW.${ref} IS NOT NULL AND
        (length(CAST(NEW.${ref} AS BLOB)) <> 32 OR instr(NEW.${ref}, char(0)) OR NEW.${ref} GLOB '*[^A-F0-9]*')
      BEGIN SELECT RAISE(ABORT, 'Invalid clinical reference'); END`;
  }
  yield* auditTable(sql, {
    table: "patients",
    entity: "patient",
    columns: [
      "name",
      "urn",
      "urn_key",
      "status",
      "sex",
      "date_of_birth",
      "diagnoses",
      "also_written_as",
      "archived_from",
    ],
    updateAction: `CASE WHEN OLD.status IS NOT NEW.status AND NEW.status = 'archived' THEN 'archive'
      WHEN OLD.status = 'archived' AND NEW.status <> 'archived' THEN 'restore'
      WHEN OLD.status = 'new' AND NEW.status = 'active' THEN 'activate' ELSE 'update' END`,
  });

  const patientId = (row: string) => `${row}.patient_id`;
  const source = (row: string) => `(SELECT audit_ref FROM notes WHERE id = ${row}.source_note_id)`;
  const assignment = `WHEN OLD.patient_id IS NOT NEW.patient_id THEN
    CASE WHEN NEW.patient_id IS NULL THEN 'unassign'
      WHEN OLD.patient_id IS NULL THEN 'assign' ELSE 'reassign' END`;
  const removed = `WHEN OLD.removed_at IS NOT NEW.removed_at THEN
    CASE WHEN NEW.removed_at IS NULL THEN 'restore' ELSE 'remove' END`;
  yield* auditTable(sql, {
    table: "thread_patients",
    entity: "thread",
    patientId,
    columns: ["patient_id", "confirmed", "conflicted"],
    insertAction: "CASE WHEN NEW.confirmed = 1 THEN 'confirm' ELSE 'insert' END",
    updateAction: `CASE WHEN NEW.conflicted = 1 THEN 'conflict'
      WHEN NEW.confirmed = 1 THEN 'confirm'
      WHEN OLD.confirmed = 1 THEN 'detach' ${assignment} ELSE 'update' END`,
  });
  yield* auditTable(sql, {
    table: "notes",
    entity: "note",
    patientId,
    columns: [
      "patient_id",
      "thread_id",
      "title",
      "date",
      "kind",
      "summary",
      "needs_you",
      "local_file",
      "needs_you_handled_at",
    ],
    updateAction: `CASE ${assignment}
      WHEN OLD.needs_you_handled_at IS NOT NEW.needs_you_handled_at THEN
        CASE WHEN NEW.needs_you_handled_at IS NULL THEN 'reopen' ELSE 'resolve' END
      ELSE 'update' END`,
  });
  yield* auditTable(sql, {
    table: "note_files",
    entity: "attachment",
    columns: ["note_id", "name", "path"],
    patientId: (row) => `(SELECT patient_id FROM notes WHERE id = ${row}.note_id)`,
    relatedRef: (row) => `(SELECT audit_ref FROM notes WHERE id = ${row}.note_id)`,
    updateAction: "CASE WHEN OLD.note_id IS NOT NEW.note_id THEN 'reassign' ELSE 'update' END",
  });
  yield* auditTable(sql, {
    table: "plans",
    entity: "plan",
    patientId,
    relatedRef: source,
    columns: [
      "patient_id",
      "source_note_id",
      "title",
      "due",
      "type",
      "status",
      "removed_at",
      "done_on",
      "reopens_as",
      "at_time",
      "reminder_days",
    ],
    updateAction: `CASE ${assignment} ${removed}
      WHEN OLD.status = NEW.status THEN 'update'
      WHEN NEW.status = 'done' THEN 'complete'
      WHEN NEW.status = 'cancelled' THEN 'cancel'
      WHEN OLD.status IN ('done', 'cancelled') THEN 'reopen'
      WHEN NEW.status = 'planned' THEN 'verify' ELSE 'draft' END`,
  });
  yield* auditTable(sql, {
    table: "labs",
    entity: "lab",
    patientId,
    relatedRef: source,
    columns: [
      "patient_id",
      "source_note_id",
      "lab_test_id",
      "test_as_written",
      "value",
      "value_text",
      "unit",
      "reference_range",
      "flag",
      "collected",
      "status",
      "removed_at",
      "lab",
    ],
    updateAction: `CASE ${assignment} ${removed}
      WHEN OLD.status = NEW.status THEN 'update'
      WHEN NEW.status = 'verified' THEN 'verify' ELSE 'draft' END`,
  });

  yield* auditTable(sql, {
    table: "lab_revisions",
    entity: "revision",
    columns: ["status"],
    patientId: (row) => `(SELECT patient_id FROM labs WHERE id = ${row}.lab_id)`,
    relatedRef: (row) => `(SELECT audit_ref FROM labs WHERE id = ${row}.lab_id)`,
    insertAction: "'correct'",
    updateAction: "'draft'",
    deleteAction: "'undo'",
  });

  // Moving a note to the Inbox retires all prior approvals. Undo consumes only the last
  // revision, after the store has restored the exact reading and its eligible status.
  yield* sql`CREATE TRIGGER lab_revision_guard_update BEFORE UPDATE ON lab_revisions
    WHEN OLD.rowid IS NOT NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.lab_id IS NOT NEW.lab_id
      OR OLD.lab_test_id IS NOT NEW.lab_test_id OR OLD.test_as_written IS NOT NEW.test_as_written
      OR OLD.value IS NOT NEW.value OR OLD.value_text IS NOT NEW.value_text OR OLD.unit IS NOT NEW.unit
      OR OLD.reference_range IS NOT NEW.reference_range OR OLD.flag IS NOT NEW.flag
      OR OLD.collected IS NOT NEW.collected OR OLD.created_at IS NOT NEW.created_at
      OR OLD.corrected_by IS NOT NEW.corrected_by OR (OLD.status IS NOT NEW.status AND
        (NEW.status <> 'draft' OR NOT EXISTS (
          SELECT 1 FROM labs WHERE id = OLD.lab_id AND patient_id IS NULL AND status = 'draft'
        )))
    BEGIN SELECT RAISE(ABORT, 'Immutable lab revision'); END`;
  yield* sql`CREATE TRIGGER lab_revision_guard_insert BEFORE INSERT ON lab_revisions
    WHEN EXISTS (SELECT 1 FROM lab_revisions WHERE id = NEW.id OR rowid = NEW.rowid)
    BEGIN SELECT RAISE(ABORT, 'Immutable lab revision'); END`;
  yield* sql`CREATE TRIGGER lab_revision_guard_delete BEFORE DELETE ON lab_revisions
    WHEN EXISTS (SELECT 1 FROM lab_revisions WHERE lab_id = OLD.lab_id AND rowid > OLD.rowid)
      OR NOT EXISTS (
        SELECT 1 FROM labs WHERE id = OLD.lab_id AND lab_test_id IS OLD.lab_test_id
          AND test_as_written IS OLD.test_as_written AND value IS OLD.value
          AND value_text IS OLD.value_text AND unit IS OLD.unit
          AND reference_range IS OLD.reference_range AND flag IS OLD.flag
          AND collected IS OLD.collected AND status IS OLD.status
      )
    BEGIN SELECT RAISE(ABORT, 'Restore the latest lab revision before undo'); END`;
});
