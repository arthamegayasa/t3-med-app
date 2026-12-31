import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  MED_DOCUMENT_MAX_BYTES,
  MedDocumentBodyLimit,
  MedDocumentInvalidError,
  MedDocumentsHttpApi,
} from "@t3tools/contracts/med";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { failEnvironmentInternal } from "../auth/http.ts";
import * as Documents from "./documents.ts";
import * as DocumentStore from "./documentStore.ts";
import { requireChangeScopes, requireReadScope } from "./httpScopes.ts";

// Base64 expansion plus space for the reviewed rows, summary and JSON envelope.
const maxUpload = 4 * Math.ceil(MED_DOCUMENT_MAX_BYTES / 3) + 1024 * 1024;
const bodyLimit = Layer.succeed(MedDocumentBodyLimit, (effect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > maxUpload) {
      return yield* new MedDocumentInvalidError({
        reason: "The document upload exceeds the size limit.",
      });
    }
    return yield* effect.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(maxUpload)),
    );
  }),
);

const failStorage = () => failEnvironmentInternal("internal_error");

export const layerDocuments = HttpApiBuilder.group(
  HttpApi.make("med").add(MedDocumentsHttpApi),
  "documents",
  Effect.fnUntraced(function* (handlers) {
    const store = yield* DocumentStore.DocumentStore;
    return handlers
      .handle(
        "inspect",
        Effect.fnUntraced(function* ({ endpoint, payload }) {
          yield* requireChangeScopes(endpoint.identifier);
          return yield* store
            .inspect(payload)
            .pipe(Effect.catchTags({ DocumentStorageError: failStorage }));
        }),
      )
      .handle(
        "importReport",
        Effect.fnUntraced(function* ({ endpoint, payload }) {
          yield* requireChangeScopes(endpoint.identifier);
          return yield* store
            .importReport(payload)
            .pipe(Effect.catchTags({ DocumentStorageError: failStorage }));
        }),
      )
      .handle(
        "source",
        Effect.fnUntraced(function* ({ endpoint, payload, params }) {
          yield* requireReadScope(endpoint.identifier);
          return yield* store
            .source({ ...payload, noteId: params.noteId })
            .pipe(Effect.catchTags({ DocumentStorageError: failStorage }));
        }),
      )
      .handle(
        "addDrafts",
        Effect.fnUntraced(function* ({ endpoint, payload, params }) {
          yield* requireChangeScopes(endpoint.identifier);
          return yield* store
            .addDrafts(params.noteId, payload)
            .pipe(Effect.catchTags({ DocumentStorageError: failStorage }));
        }),
      );
  }),
).pipe(
  Layer.provide(bodyLimit),
  Layer.provide(DocumentStore.layer),
  Layer.provide(Documents.layer),
  Layer.provide(NodeCrypto.layer),
);
