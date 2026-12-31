import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { auditTable } from "./009_ClinicalAudit.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Assignment and review versions live on the note, including while it is in the Inbox.
  yield* sql`
    CREATE TABLE med_documents (
      note_id TEXT PRIMARY KEY NOT NULL REFERENCES notes (id),
      source_version TEXT NOT NULL UNIQUE,
      file_count INTEGER NOT NULL CHECK (file_count > 0)
    )
  `;
  yield* sql`
    CREATE TABLE med_document_files (
      note_id TEXT NOT NULL REFERENCES med_documents (note_id),
      position INTEGER NOT NULL CHECK (position >= 0),
      name TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'application/pdf', 'image/jpeg', 'image/png')),
      sha256 TEXT NOT NULL UNIQUE,
      original BLOB NOT NULL CHECK (typeof(original) = 'blob' AND length(original) > 0),
      PRIMARY KEY (note_id, position)
    )
  `;
  yield* auditTable(sql, {
    table: "med_documents",
    entity: "document",
    columns: ["note_id", "source_version", "file_count"],
    patientId: (row) => `(SELECT patient_id FROM notes WHERE id = ${row}.note_id)`,
    relatedRef: (row) => `(SELECT audit_ref FROM notes WHERE id = ${row}.note_id)`,
  });
  yield* auditTable(sql, {
    table: "med_document_files",
    entity: "document_file",
    columns: ["note_id", "position", "name", "media_type", "sha256", "original"],
    patientId: (row) => `(SELECT patient_id FROM notes WHERE id = ${row}.note_id)`,
    relatedRef: (row) => `(SELECT audit_ref FROM med_documents WHERE note_id = ${row}.note_id)`,
  });
});
