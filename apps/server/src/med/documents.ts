import {
  MED_DOCUMENT_MAX_BYTES,
  MED_DOCUMENT_MAX_FILES,
  MED_DOCUMENT_MAX_LABS,
  MED_DOCUMENT_MAX_TEXT,
  type MedDocumentInspection,
  MedDocumentInvalidError,
  type MedDocumentLab,
  type MedDocumentUpload,
} from "@t3tools/contracts/med";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { readDocumentLab } from "./documentLabs.ts";
import { makeExtractor, isDocumentText } from "./documentExtraction.ts";

export class Documents extends Context.Service<
  Documents,
  {
    readonly inspect: (
      input: MedDocumentUpload,
    ) => Effect.Effect<MedDocumentInspection, MedDocumentInvalidError>;
  }
>()("t3/med/documents") {}

const encodeSources = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const extract = yield* makeExtractor;

  const inspect = Effect.fn("Documents.inspect")(function* ({ files }: MedDocumentUpload) {
    if (files.length === 0 || files.length > MED_DOCUMENT_MAX_FILES) {
      return yield* new MedDocumentInvalidError({
        reason: `Select between 1 and ${MED_DOCUMENT_MAX_FILES} files.`,
      });
    }
    let remaining = MED_DOCUMENT_MAX_BYTES;
    const deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe("40 seconds");
    let remainingPages = 24;
    const methods = new Set<MedDocumentInspection["method"]>();
    const pages: Array<string> = [];
    const warnings = ["Patient identity and duplicates have not been checked."];
    const sources: Array<readonly [string, string]> = [];
    for (const file of files) {
      if (!file.dataBase64 || file.dataBase64.length > 4 * Math.ceil(remaining / 3)) {
        return yield* new MedDocumentInvalidError({ reason: "Empty or oversized document." });
      }
      const decoded = Base64.decode(file.dataBase64);
      if (Result.isFailure(decoded)) {
        return yield* new MedDocumentInvalidError({ reason: "Invalid document encoding." });
      }
      const bytes = decoded.success;
      remaining -= bytes.length;
      if (!bytes.length || remaining < 0) {
        return yield* new MedDocumentInvalidError({ reason: "Empty or oversized document." });
      }
      sources.push([file.mediaType, yield* digest.digestHex(Digest.sha256, bytes)]);
      if (file.mediaType !== "text/plain") {
        const results = yield* extract(file.mediaType, bytes, remainingPages, deadline);
        remainingPages -= results.length;
        for (const [index, page] of results.entries()) {
          methods.add(page.method);
          if (page.text) pages.push(page.text);
          if (page.warning) {
            const number = results.length > 1 ? `, page ${index + 1}` : "";
            warnings.push(`File ${sources.length}${number}: ${page.warning}`);
          }
        }
        continue;
      }
      if (bytes.length > 4 * MED_DOCUMENT_MAX_TEXT + 3) {
        return yield* new MedDocumentInvalidError({ reason: "Too much text to inspect at once." });
      }
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => new MedDocumentInvalidError({ reason: "Expected UTF-8 text." }),
      });
      if (!text.trim() || !isDocumentText(text)) {
        return yield* new MedDocumentInvalidError({ reason: "Expected non-empty plain text." });
      }
      methods.add("text");
      pages.push(text);
    }
    const extractedText = pages.join("\n");
    if (extractedText.length > MED_DOCUMENT_MAX_TEXT) {
      return yield* new MedDocumentInvalidError({ reason: "Too much text to inspect at once." });
    }
    const labs: Array<MedDocumentLab> = [];
    let unparsed = false;
    for (const [index, line] of extractedText.split(/\r\n?|\n/u).entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const row = readDocumentLab(trimmed);
      if (!row) {
        unparsed = true;
        continue;
      }
      if (labs.length === MED_DOCUMENT_MAX_LABS) {
        return yield* new MedDocumentInvalidError({
          reason: "Too many lab rows to inspect at once.",
        });
      }
      labs.push(row);
      if (row.value === null) {
        const reason = /^[<>≤≥]/u.test(row.valueText) ? "Qualified" : "Ambiguous or imprecise";
        warnings.push(`Line ${index + 1}: ${reason} result kept as text.`);
      }
    }
    if (unparsed) warnings.push("Some lines remain unparsed. Check the original for missing rows.");
    if (methods.has("pdf")) {
      warnings.push(
        "PDF text can omit scanned areas on the same page. Check the original for missing content.",
      );
    }
    if (pages.length > 0) {
      warnings.push("Review all rows against the source. Dates and missing flags are unconfirmed.");
    }
    const sourceVersion = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(encodeSources(sources)),
    );
    return {
      sourceVersion,
      duplicate: null,
      method: methods.size > 1 ? "mixed" : (methods.values().next().value ?? "manual"),
      extractedText,
      warnings,
      labs,
    } satisfies MedDocumentInspection;
  });

  return Documents.of({ inspect });
});

export const layer = Layer.effect(Documents, make);
