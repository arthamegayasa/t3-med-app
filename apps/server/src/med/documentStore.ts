import {
  MED_DOCUMENT_MAX_BYTES,
  MED_DOCUMENT_MAX_FILES,
  MED_DOCUMENT_MAX_LABS,
  MED_DOCUMENT_MAX_TEXT,
  MedDocumentConflictError,
  MedDocumentDrafts,
  type MedDocumentLab,
  type MedDocumentFile,
  MedDocumentImport,
  type MedDocumentInspection,
  MedDocumentInvalidError,
  MedDocumentSaved,
  type MedDocumentSource,
  MedDocumentUpload,
} from "@t3tools/contracts/med";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import * as Audit from "./clinicalAudit.ts";
import * as Documents from "./documents.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

class DocumentStorageError extends Schema.TaggedError<DocumentStorageError>()(
  "DocumentStorageError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

type Failure = MedDocumentConflictError | MedDocumentInvalidError | DocumentStorageError;
type Original = {
  readonly name: string;
  readonly mediaType: MedDocumentFile["mediaType"];
  readonly original: Uint8Array;
  readonly sha256: string;
};

export class DocumentStore extends Context.Service<
  DocumentStore,
  {
    readonly inspect: (input: MedDocumentUpload) => Effect.Effect<MedDocumentInspection, Failure>;
    readonly importReport: (input: MedDocumentImport) => Effect.Effect<MedDocumentSaved, Failure>;
    readonly addDrafts: (
      noteId: string,
      input: MedDocumentDrafts,
    ) => Effect.Effect<MedDocumentSaved, Failure>;
    readonly source: (input: MedDocumentSaved) => Effect.Effect<MedDocumentSource, Failure>;
  }
>()("t3/med/documentStore") {}

const isDrafts = Schema.is(MedDocumentDrafts);
const isImport = Schema.is(MedDocumentImport);
const isUpload = Schema.is(MedDocumentUpload);
const isReview = Schema.is(MedDocumentSaved);

const storageFailure = (operation: string) => (cause: SqlError.SqlError) =>
  Effect.fail(new DocumentStorageError({ operation, cause }));
const stale = () =>
  new MedDocumentConflictError({
    reason: "The patient, report or source has changed. Refresh and review again.",
  });

const isDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  Option.exists(
    DateTime.make(value + "T00:00:00.000Z"),
    (date) => DateTime.formatIsoDateUtc(date) === value,
  );

const validText = (value: string, max: number) => value.length <= max && !value.includes("\u0000");
const validContainer = (mediaType: MedDocumentFile["mediaType"], original: Uint8Array) => {
  const bytes = Buffer.from(original.buffer, original.byteOffset, original.byteLength);
  switch (mediaType) {
    case "application/pdf":
      return (
        /^%PDF-\d\.\d/u.test(bytes.toString("latin1", 0, 8)) &&
        bytes.subarray(-1024).includes("%%EOF")
      );
    case "image/png":
      return (
        bytes.length >= 57 &&
        bytes.toString("hex", 0, 16) === "89504e470d0a1a0a0000000d49484452" &&
        bytes.toString("hex", bytes.length - 12) === "0000000049454e44ae426082"
      );
    case "image/jpeg":
      return (
        bytes.length > 12 &&
        bytes.toString("hex", 0, 3) === "ffd8ff" &&
        bytes.toString("hex", bytes.length - 2) === "ffd9"
      );
    case "text/plain":
      return true;
  }
};

const encodeManifest = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

const validDrafts = (labs: ReadonlyArray<MedDocumentLab>) =>
  labs.length <= MED_DOCUMENT_MAX_LABS &&
  labs.every(
    (row) =>
      validText(row.testAsWritten, 256) &&
      validText(row.valueText, 256) &&
      validText(row.unit, 128) &&
      validText(row.referenceRange, 512) &&
      validText(row.lab, 256) &&
      (row.drawRef === undefined || PatientStore.validDrawReference(row.drawRef)) &&
      row.valueText.trim().length > 0 &&
      (row.value === null || row.valueText.replace(/\D/gu, "").length <= 15),
  );

const make = Effect.gen(function* () {
  const sql = yield* MedDatabase.MedDatabase;
  const patients = yield* PatientStore.PatientStore;
  const documents = yield* Documents.Documents;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  // Bind review to the same ordered media types and hashes as Documents.inspect.
  // Rechecking the bytes on submission must not launch OCR a second time.
  const sourceVersion = (pages: ReadonlyArray<Original>) =>
    digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(encodeManifest(pages.map((page) => [page.mediaType, page.sha256]))),
    );

  const prepare = Effect.fn("DocumentStore.prepare")(function* (input: MedDocumentUpload) {
    if (!isUpload(input) || !input.files.length || input.files.length > MED_DOCUMENT_MAX_FILES) {
      return yield* new MedDocumentInvalidError({ reason: "Invalid upload." });
    }
    let remaining = MED_DOCUMENT_MAX_BYTES;
    const pages: Array<Original> = [];
    for (const { name, mediaType, dataBase64 } of input.files) {
      if (!dataBase64 || dataBase64.length > 4 * Math.ceil(remaining / 3)) {
        return yield* new MedDocumentInvalidError({ reason: "Empty or oversized document." });
      }
      const decoded = Base64.decode(dataBase64);
      if (Result.isFailure(decoded) || Base64.encode(decoded.success) !== dataBase64) {
        return yield* new MedDocumentInvalidError({ reason: "Invalid document encoding." });
      }
      const original = decoded.success;
      remaining -= original.length;
      if (!original.length || remaining < 0)
        return yield* new MedDocumentInvalidError({ reason: "Empty or oversized document." });
      if (
        !name.trim() ||
        name.length > 255 ||
        name === "." ||
        name === ".." ||
        /[/\\:\p{Cc}]/u.test(name) ||
        !validContainer(mediaType, original)
      ) {
        return yield* new MedDocumentInvalidError({
          reason: "Check the filename and document type.",
        });
      }
      const sha256 = yield* digest.digestHex(Digest.sha256, original);
      if (pages.some((page) => page.sha256 === sha256)) {
        return yield* new MedDocumentInvalidError({
          reason: "Remove repeated originals from the selection.",
        });
      }
      pages.push({ name, mediaType, original, sha256 });
    }
    return pages;
  });

  const findDuplicate = Effect.fn("DocumentStore.findDuplicate")(function* (
    pages: ReadonlyArray<Original>,
  ) {
    const [match] = yield* sql<{ readonly noteId: string; readonly patientId: string | null }>`
      SELECT n.id AS "noteId", n.patient_id AS "patientId"
      FROM med_document_files f JOIN notes n ON n.id = f.note_id
      WHERE f.sha256 IN ${sql.in(pages.map((page) => page.sha256))}
      ORDER BY n.id LIMIT 1
    `;
    return match ?? null;
  });

  const inspect = Effect.fn("DocumentStore.inspect")(
    function* (input: MedDocumentUpload) {
      const pages = yield* prepare(input);
      const inspection = yield* documents.inspect(input);
      const duplicate = yield* findDuplicate(pages);
      const warnings = inspection.warnings.filter(
        (warning) => warning !== "Patient identity and duplicates have not been checked.",
      );
      warnings.push(
        "Confirm patient identity manually. Only byte-identical originals are detected.",
      );
      if (duplicate)
        warnings.push("One or more originals are already on file. Review the existing report.");
      return { ...inspection, duplicate, warnings };
    },
    Effect.catchTags({ SqlError: storageFailure("inspect") }),
  );

  const readNote = Effect.fn("DocumentStore.readNote")(function* (noteId: string) {
    const [row] = yield* sql<
      MedDocumentSaved & {
        readonly sourceVersion: string;
        readonly fileCount: number;
        readonly kind: string;
      }
    >`
      SELECT n.id AS "noteId", n.patient_id AS "patientId", n.review_version AS "noteVersion",
             d.source_version AS "sourceVersion", d.file_count AS "fileCount", n.kind
      FROM notes n JOIN med_documents d ON n.id = d.note_id WHERE n.id = ${noteId}
    `;
    if (!row) return yield* stale();
    return row;
  });

  const readOriginals = Effect.fn("DocumentStore.readOriginals")(function* (
    note: Effect.Success<ReturnType<typeof readNote>>,
  ) {
    const pages = yield* sql<Original & { readonly position: number }>`
      SELECT position, name, media_type AS "mediaType", original, sha256
      FROM med_document_files WHERE note_id = ${note.noteId} ORDER BY position
    `;
    if (pages.length !== note.fileCount) return yield* stale();
    for (const [index, page] of pages.entries()) {
      if (
        index !== page.position ||
        (yield* digest.digestHex(Digest.sha256, page.original)) !== page.sha256
      )
        return yield* stale();
    }
    if ((yield* sourceVersion(pages)) !== note.sourceVersion) return yield* stale();
    return pages;
  });

  const source = Effect.fn("DocumentStore.source")(
    function* (input: MedDocumentSaved) {
      if (!isReview(input)) return yield* stale();
      const note = yield* readNote(input.noteId);
      if (note.patientId !== input.patientId || note.noteVersion !== input.noteVersion)
        return yield* stale();
      const pages = yield* readOriginals(note);
      const files = pages.map((page) => ({
        name: page.name,
        mediaType: page.mediaType,
        dataBase64: Base64.encode(page.original),
      }));
      return {
        noteId: note.noteId,
        noteVersion: note.noteVersion,
        patientId: note.patientId,
        sourceVersion: note.sourceVersion,
        files,
      };
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: storageFailure("source") }),
  );

  const fileDrafts = Effect.fn("DocumentStore.fileDrafts")(function* (
    noteId: string,
    patientId: string | null,
    labs: ReadonlyArray<MedDocumentLab>,
  ) {
    const count = sql<{
      readonly total: number;
    }>`SELECT COUNT(*) AS total FROM labs WHERE source_note_id = ${noteId}`.pipe(
      Effect.map((rows) => rows[0]!.total),
    );
    const before = yield* count;
    yield* patients.fileLabs({ patientId, sourceNoteId: noteId, results: labs }).pipe(
      Effect.mapError((error) =>
        error._tag === "PatientStoreError"
          ? new DocumentStorageError({ operation: "fileLabs", cause: error })
          : new MedDocumentInvalidError({
              reason: "Check the dates and values of all draft lab results.",
            }),
      ),
    );
    // PatientStore deduplicates retries against current, corrected and removed results.
    // A review must append every selected result or roll the entire batch back.
    if ((yield* count) !== before + labs.length) {
      return yield* new MedDocumentConflictError({
        reason:
          "A result was already filed. Select new results only. For separate draws, check the original and enter distinct draw references.",
      });
    }
  });

  const checkPatient = Effect.fn("DocumentStore.checkPatient")(function* ({
    patientId,
    patientVersion,
  }: MedDocumentDrafts | MedDocumentImport) {
    if (patientId === null) {
      if (patientVersion !== null) return yield* stale();
      return;
    }
    const [patient] = yield* sql`SELECT id FROM patients WHERE id = ${patientId}
          AND review_version = ${patientVersion} AND status <> 'archived'`;
    if (!patient) return yield* stale();
  });

  const addDrafts = Effect.fn("DocumentStore.addDrafts")(
    function* (noteId: string, input: MedDocumentDrafts) {
      if (!isDrafts(input) || !input.labs.length || !validDrafts(input.labs)) {
        return yield* new MedDocumentInvalidError({ reason: "Review and confirm the new drafts." });
      }
      const note = yield* readNote(noteId);
      if (
        note.patientId !== input.patientId ||
        note.noteVersion !== input.noteVersion ||
        note.sourceVersion !== input.sourceVersion ||
        note.kind !== "lab_sheet"
      )
        return yield* stale();
      yield* checkPatient(input);
      yield* readOriginals(note);
      yield* fileDrafts(noteId, note.patientId, input.labs);
      return {
        noteId,
        patientId: note.patientId,
        noteVersion: (yield* readNote(noteId)).noteVersion,
      };
    },
    Audit.clinicalTransaction(sql),
    Effect.catchTags({ SqlError: storageFailure("addDrafts") }),
  );

  const importReport = Effect.fn("DocumentStore.importReport")(
    function* (input: MedDocumentImport) {
      if (
        !isImport(input) ||
        !input.title.trim() ||
        !validText(input.title, 512) ||
        !validText(input.summary, MED_DOCUMENT_MAX_TEXT) ||
        !isDate(input.date) ||
        (input.kind !== "lab_sheet" && input.labs.length > 0) ||
        !validDrafts(input.labs)
      )
        return yield* new MedDocumentInvalidError({ reason: "Review and confirm the report." });
      const pages = yield* prepare(input);
      const version = yield* sourceVersion(pages);
      if (version !== input.sourceVersion) return yield* stale();
      const text = input.files.filter((file) => file.mediaType === "text/plain");
      if (text.length) yield* documents.inspect({ files: text });
      return yield* Effect.gen(function* () {
        const { patientId } = input;
        yield* checkPatient(input);
        if (yield* findDuplicate(pages)) {
          return yield* new MedDocumentConflictError({
            reason: "An original is already on file. Review the existing report.",
          });
        }
        const noteId = yield* random.uuidV7();
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO notes (id,patient_id,title,date,kind,summary,created_at,updated_at)
        VALUES (${noteId},${patientId},${input.title.trim()},${input.date},${input.kind},${input.summary},${at},${at})`;
        yield* sql`INSERT INTO med_documents (note_id,source_version,file_count)
        VALUES (${noteId},${version},${pages.length})`;
        for (const [index, page] of pages.entries()) {
          yield* sql`INSERT INTO med_document_files (note_id,position,name,media_type,sha256,original)
          VALUES (${noteId},${index},${page.name},${page.mediaType},${page.sha256},${page.original})`;
        }
        if (input.labs.length) yield* fileDrafts(noteId, patientId, input.labs);
        return { noteId, patientId, noteVersion: (yield* readNote(noteId)).noteVersion };
      }).pipe(Audit.clinicalTransaction(sql));
    },
    Effect.catchTags({ SqlError: storageFailure("importReport") }),
  );

  return DocumentStore.of({ inspect, importReport, source, addDrafts });
});

export const layer = Layer.effect(DocumentStore, make);
