/** Authenticated document transfer. Originals travel as data and never as executable URLs. */
import * as Schema from "effect/Schema";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";

import { EnvironmentAuthenticatedAuth, EnvironmentInternalError } from "./environmentHttp.ts";
import { EnvironmentScopeRequiredError } from "./environmentConnectHttp.ts";

export const MED_DOCUMENT_MAX_BYTES = 12 * 1024 * 1024;
export const MED_DOCUMENT_MAX_FILES = 8;
export const MED_DOCUMENT_MAX_LABS = 256;
export const MED_DOCUMENT_MAX_TEXT = 128 * 1024;
export const MED_DOCUMENT_MEDIA_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/plain",
] as const;

export const MedDocumentFile = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.Literals(MED_DOCUMENT_MEDIA_TYPES),
  dataBase64: Schema.String,
});
export type MedDocumentFile = typeof MedDocumentFile.Type;

export const MedDocumentLab = Schema.Struct({
  testAsWritten: Schema.String,
  value: Schema.NullOr(Schema.Finite),
  valueText: Schema.String,
  unit: Schema.String,
  referenceRange: Schema.String,
  flag: Schema.NullOr(Schema.Literals(["high", "low", "normal"])),
  collected: Schema.String,
  lab: Schema.String,
  drawRef: Schema.optionalKey(Schema.String),
});
export type MedDocumentLab = typeof MedDocumentLab.Type;

const owner = { patientId: Schema.NullOr(Schema.String) };
const note = { noteId: Schema.String, ...owner };
const review = { ...owner, noteVersion: Schema.String };
const submission = {
  ...owner,
  patientVersion: Schema.NullOr(Schema.String),
  sourceVersion: Schema.String,
  confirmed: Schema.Literal(true),
  labs: Schema.Array(MedDocumentLab),
};
export const MedDocumentUpload = Schema.Struct({ files: Schema.Array(MedDocumentFile) });
export type MedDocumentUpload = typeof MedDocumentUpload.Type;
export const MedDocumentInspection = Schema.Struct({
  sourceVersion: Schema.String,
  duplicate: Schema.NullOr(Schema.Struct(note)),
  method: Schema.Literals(["text", "pdf", "ocr", "mixed", "manual"]),
  extractedText: Schema.String,
  warnings: Schema.Array(Schema.String),
  labs: Schema.Array(MedDocumentLab),
});
export type MedDocumentInspection = typeof MedDocumentInspection.Type;
export const MedDocumentImport = Schema.Struct({
  ...MedDocumentUpload.fields,
  ...submission,
  title: Schema.String,
  date: Schema.String,
  kind: Schema.Literals(["lab_sheet", "imaging_report", "other"]),
  summary: Schema.String,
});
export type MedDocumentImport = typeof MedDocumentImport.Type;
export const MedDocumentDrafts = Schema.Struct({ ...submission, ...review });
export type MedDocumentDrafts = typeof MedDocumentDrafts.Type;
export const MedDocumentSaved = Schema.Struct({ ...note, ...review });
export type MedDocumentSaved = typeof MedDocumentSaved.Type;
export const MedDocumentSource = Schema.Struct({
  ...MedDocumentSaved.fields,
  ...MedDocumentUpload.fields,
  sourceVersion: Schema.String,
});
export type MedDocumentSource = typeof MedDocumentSource.Type;

export class MedDocumentInvalidError extends Schema.TaggedError<MedDocumentInvalidError>()(
  "MedDocumentInvalidError",
  { reason: Schema.String },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return this.reason;
  }
}

export class MedDocumentConflictError extends Schema.TaggedError<MedDocumentConflictError>()(
  "MedDocumentConflictError",
  { reason: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.reason;
  }
}

export class MedDocumentBodyLimit extends HttpApiMiddleware.Service<MedDocumentBodyLimit>()(
  "MedDocumentBodyLimit",
  { error: MedDocumentInvalidError },
) {}

const headers = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
});
const params = Schema.Struct({ noteId: Schema.String });
const error = [
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
  MedDocumentInvalidError,
  MedDocumentConflictError,
] as const;

export class MedDocumentsHttpApi extends HttpApiGroup.make("documents")
  .add(
    HttpApiEndpoint.post("inspect", "/api/med/documents/inspect", {
      headers,
      payload: MedDocumentUpload,
      success: MedDocumentInspection,
      error,
    })
      .middleware(MedDocumentBodyLimit)
      .middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("importReport", "/api/med/documents", {
      headers,
      payload: MedDocumentImport,
      success: MedDocumentSaved,
      error,
    })
      .middleware(MedDocumentBodyLimit)
      .middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("source", "/api/med/documents/:noteId/source", {
      headers,
      params,
      payload: Schema.Struct(review),
      success: MedDocumentSource,
      error,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("addDrafts", "/api/med/documents/:noteId/drafts", {
      headers,
      params,
      payload: MedDocumentDrafts,
      success: MedDocumentSaved,
      error,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}
