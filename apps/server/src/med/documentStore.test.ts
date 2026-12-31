import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import {
  MedDocumentsHttpApi,
  MedDocumentSaved,
  MedDocumentSource,
  type MedDocumentFile,
  type MedDocumentImport,
} from "@t3tools/contracts/med";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Audit from "./clinicalAudit.ts";
import { layerDocuments } from "./documentHttp.ts";
import { layerAuth } from "./httpAuth.ts";
import * as DocumentStore from "./documentStore.ts";
import * as Documents from "./documents.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

const decodeSaved = Schema.decodeEffect(Schema.fromJsonString(MedDocumentSaved));
const decodeSource = Schema.decodeEffect(Schema.fromJsonString(MedDocumentSource));

const services = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-documents-" });
  const db = MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"));
  return DocumentStore.layer.pipe(
    Layer.provide(Documents.layer),
    Layer.provideMerge(PatientStore.layer),
    Layer.provideMerge(db),
  );
});

const page = (text: string): MedDocumentFile => ({
  name: "Clipboard.txt",
  mediaType: "text/plain",
  dataBase64: Base64.encode(text),
});
const files = [page("Synthetic report"), page("LDL 103 mg/dL")];
const date = "2026-12-01";
const prepare = Effect.fn("test.prepare")(function* () {
  const store = yield* DocumentStore.DocumentStore;
  const inspection = yield* store.inspect({ files });
  assert.isNull(inspection.duplicate);
  return {
    files,
    title: "Synthetic report",
    kind: "lab_sheet",
    date,
    summary: "",
    confirmed: true,
    patientId: null,
    patientVersion: null,
    sourceVersion: inspection.sourceVersion,
    labs: inspection.labs.map((row) => ({ ...row, collected: date })),
  } satisfies MedDocumentImport;
});

const serve = Effect.fn("test.documents")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope> | null,
) {
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("med").add(MedDocumentsHttpApi)).pipe(
      Layer.provide(layerDocuments),
      Layer.provide(layerAuth),
      Layer.provide(Layer.succeed(MedDatabase.MedDatabase, yield* MedDatabase.MedDatabase)),
      Layer.provide(Layer.succeed(PatientStore.PatientStore, yield* PatientStore.PatientStore)),
      Layer.provide(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: () =>
            scopes === null
              ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "browser-session-cookie",
                  scopes,
                }),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return (path: string, body: unknown, expected: number, length?: number) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request("http://t3med.test/api/med/documents" + path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(length ? { "content-length": String(length) } : {}),
          },
          body: JSON.stringify(body),
        }),
      );
      assert.strictEqual(response.status, expected);
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
      const text = await response.text();
      if (expected !== 200) assert.notMatch(text, /Clipboard|Synthetic report|LDL/);
      return text;
    });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Document filing", (it) => {
  it.effect("reopens the original pages in order and follows a confirmed Inbox assignment", () =>
    Effect.gen(function* () {
      const layer = yield* services;
      const saved = yield* Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        return yield* store.importReport(yield* prepare());
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const patients = yield* PatientStore.PatientStore;
        const inbox = (yield* patients.listNeedsYou()).inbox;
        assert.strictEqual(inbox.length, 1);
        assert.strictEqual(inbox[0]?.draftLabs, 1);
        assert.deepStrictEqual((yield* store.source(saved)).files, files);
        const patient = yield* patients.createPatient({ name: "Synthetic A" });
        yield* patients.confirmIdentity({
          threadId: null,
          threadVersion: null,
          noteId: saved.noteId,
          noteVersion: saved.noteVersion,
          target: { patientId: patient.id, patientVersion: patient.reviewVersion },
        });
        assert.strictEqual(
          (yield* Effect.flip(store.source(saved)))._tag,
          "MedDocumentConflictError",
        );
        const home = yield* patients.getPatientHome(patient.id);
        const note = home.notes[0]!;
        const current = { noteId: note.id, patientId: patient.id, noteVersion: note.reviewVersion };
        assert.deepStrictEqual((yield* store.source(current)).files, files);
        assert.deepStrictEqual((yield* store.inspect({ files })).duplicate, {
          noteId: note.id,
          patientId: patient.id,
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "rejects stale, unconfirmed, malformed and repeated inputs without retaining any partial report",
    () =>
      Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const patients = yield* PatientStore.PatientStore;
        const patient = yield* patients.createPatient({ name: "Synthetic A" });
        const original = yield* prepare();
        const row = original.labs[0]!;
        const renamed = yield* patients.updatePatient(patient.id, { name: "Synthetic B" });
        for (const input of [
          { ...original, confirmed: false } as unknown as MedDocumentImport,
          { ...original, patientId: patient.id, patientVersion: patient.reviewVersion },
          { ...original, patientId: patient.id, patientVersion: null },
          { ...original, patientVersion: renamed.reviewVersion },
          { ...original, files: files.toReversed() },
          { ...original, title: "   " },
          { ...original, date: "2026-02-31" },
          { ...original, kind: "other" as const },
          { ...original, labs: [row, row] },
          {
            ...original,
            labs: [
              { ...row, drawRef: "A" },
              { ...row, drawRef: " a " },
            ],
          },
          { ...original, labs: [{ ...row, drawRef: "A\nB" }] },
          { ...original, labs: [{ ...row, drawRef: "A".repeat(65) }] },
          { ...original, labs: [row, { ...row, value: 30 }] },
          { ...original, labs: [{ ...row, collected: "" }] },
          {
            ...original,
            labs: [{ ...row, valueText: "9007199254740993", value: 9007199254740992 }],
          },
        ]) {
          assert.include(
            ["MedDocumentInvalidError", "MedDocumentConflictError"],
            (yield* Effect.flip(store.importReport(input)))._tag,
          );
        }
        for (const invalid of [
          [files[0]!, files[0]!],
          [{ ...files[0]!, name: "../report.txt" }],
          [{ ...files[0]!, mediaType: "image/jpeg" as const }],
          [{ ...page("%PDF-1.7\ntruncated"), mediaType: "application/pdf" as const }],
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(store.inspect({ files: invalid })))._tag,
            "MedDocumentInvalidError",
          );
        }
        assert.isNull((yield* store.inspect({ files })).duplicate);
        assert.isEmpty((yield* patients.listNeedsYou()).inbox);
        assert.isEmpty((yield* patients.getPatientHome(patient.id)).notes);
        assert.isEmpty(yield* patients.listLabTests());
      }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect(
    "keeps identical results from explicitly distinct draws without duplicating a reprocessed specimen",
    () =>
      Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const patients = yield* PatientStore.PatientStore;
        const patient = yield* patients.createPatient({ name: "Synthetic draws" });
        const report = yield* prepare();
        const row = report.labs[0]!;
        const first = { ...row, drawRef: "  Sample  A  " };
        const second = { ...row, drawRef: "Sample B" };
        const saved = yield* store.importReport({
          ...report,
          patientId: patient.id,
          patientVersion: patient.reviewVersion,
          labs: [first, second],
        });
        const labs = yield* patients.listLabs({ patientId: patient.id });
        assert.deepStrictEqual(labs.map((lab) => [lab.drawRef, lab.value, lab.status]).sort(), [
          ["Sample A", 103, "draft"],
          ["Sample B", 103, "draft"],
        ]);
        const a = labs.find((lab) => lab.drawRef === "Sample A")!;
        const b = labs.find((lab) => lab.drawRef === "Sample B")!;
        const corrected = yield* patients.correctLab({
          labId: a.id,
          reviewVersion: a.reviewVersion,
          value: 104,
          valueText: "104",
        });
        assert.strictEqual(corrected.drawRef, "Sample A");
        yield* patients.setLabRemoved({
          labId: b.id,
          reviewVersion: b.reviewVersion,
          removed: true,
        });
        const home = yield* patients.getPatientHome(patient.id);
        const current = {
          ...saved,
          confirmed: true as const,
          patientVersion: home.patient.reviewVersion,
          noteVersion: home.notes[0]!.reviewVersion,
          sourceVersion: report.sourceVersion,
        };
        for (const repeated of [row, first, second, { ...first, drawRef: "sample a" }]) {
          assert.strictEqual(
            (yield* Effect.flip(store.addDrafts(saved.noteId, { ...current, labs: [repeated] })))
              ._tag,
            "MedDocumentConflictError",
          );
        }
        yield* store.addDrafts(saved.noteId, {
          ...current,
          labs: [{ ...row, drawRef: "Sample C" }],
        });
        assert.deepStrictEqual(
          (yield* patients.listLabs({ patientId: patient.id })).map((lab) => lab.drawRef).sort(),
          ["Sample A", "Sample C"],
        );
      }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect(
    "reprocessing appends only new drafts after fresh review and preserves verified results",
    () =>
      Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const patients = yield* PatientStore.PatientStore;
        const patient = yield* patients.createPatient({ name: "Synthetic A" });
        const other = yield* patients.createPatient({ name: "Synthetic B" });
        const report = yield* prepare();
        const saved = yield* store.importReport({
          ...report,
          patientId: patient.id,
          patientVersion: patient.reviewVersion,
        });
        const [lab] = yield* patients.listLabs({ patientId: patient.id });
        yield* patients.setLabVerified({
          labId: lab!.id,
          reviewVersion: lab!.reviewVersion,
          verified: true,
        });
        const home = yield* patients.getPatientHome(patient.id);
        const current = { ...saved, noteVersion: home.notes[0]!.reviewVersion };
        const source = yield* store.source(current);
        const inspection = yield* store.inspect(source);
        assert.strictEqual(inspection.sourceVersion, source.sourceVersion);
        const original = report.labs[0]!;
        const extra = { ...original, testAsWritten: "HDL", value: 47, valueText: "47" };
        const add = {
          ...current,
          confirmed: true as const,
          patientVersion: home.patient.reviewVersion,
          sourceVersion: source.sourceVersion,
          labs: [extra],
        };
        for (const invalid of [
          { ...add, noteVersion: saved.noteVersion },
          { ...add, sourceVersion: "stale" },
          { ...add, patientVersion: "stale" },
          { ...add, patientId: other.id, patientVersion: other.reviewVersion },
          { ...add, patientId: null, patientVersion: null },
          { ...add, labs: [extra, original] },
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(store.addDrafts(saved.noteId, invalid)))._tag,
            "MedDocumentConflictError",
          );
        }
        assert.strictEqual(
          (yield* Effect.flip(store.source({ ...current, patientId: other.id })))._tag,
          "MedDocumentConflictError",
        );
        assert.strictEqual(
          (yield* Effect.flip(store.addDrafts(saved.noteId, { ...add, labs: [] })))._tag,
          "MedDocumentInvalidError",
        );
        const updated = yield* store.addDrafts(saved.noteId, add);
        assert.notStrictEqual(updated.noteVersion, current.noteVersion);
        assert.deepStrictEqual((yield* store.source(updated)).files, files);
        assert.strictEqual(
          (yield* Effect.flip(store.addDrafts(saved.noteId, add)))._tag,
          "MedDocumentConflictError",
        );
        const labs = yield* patients.listLabs({ patientId: patient.id });
        assert.deepStrictEqual(
          labs.map((row) => [row.value, row.status]),
          [
            [103, "verified"],
            [47, "draft"],
          ],
        );
        assert.isEmpty(yield* patients.listLabs({ patientId: other.id }));
        yield* patients.correctLab({
          labId: labs[0]!.id,
          reviewVersion: labs[0]!.reviewVersion,
          value: 104,
          valueText: "104",
        });
        yield* patients.setLabRemoved({ labId: labs[1]!.id, removed: true });
        const refreshed = yield* patients.getPatientHome(patient.id);
        for (const old of [original, extra]) {
          const retry = {
            ...add,
            patientVersion: refreshed.patient.reviewVersion,
            noteVersion: refreshed.notes[0]!.reviewVersion,
            labs: [old],
          };
          assert.strictEqual(
            (yield* Effect.flip(store.addDrafts(saved.noteId, retry)))._tag,
            "MedDocumentConflictError",
          );
        }
        assert.deepStrictEqual(
          (yield* patients.listLabs({ patientId: patient.id })).map((row) => row.value),
          [104],
        );
      }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect(
    "serializes competing assignments and catches renamed, reordered or partially overlapping originals",
    () =>
      Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const patients = yield* PatientStore.PatientStore;
        const first = yield* patients.createPatient({ name: "Synthetic A" });
        const second = yield* patients.createPatient({ name: "Synthetic B" });
        const report = yield* prepare();
        const attempts = yield* Effect.forEach(
          [first, second],
          (patient) =>
            Effect.result(
              store.importReport({
                ...report,
                patientId: patient.id,
                patientVersion: patient.reviewVersion,
              }),
            ),
          { concurrency: 2 },
        );
        const winners = attempts.filter(Result.isSuccess);
        assert.lengthOf(winners, 1);
        assert.deepStrictEqual(
          attempts.filter(Result.isFailure).map((r) => r.failure._tag),
          ["MedDocumentConflictError"],
        );
        const { noteId, patientId } = winners[0]!.success;
        for (const selection of [
          files.toReversed(),
          [{ ...files[0]!, name: "Renamed.txt" }, page("An unrelated additional page")],
        ]) {
          const inspection = yield* store.inspect({ files: selection });
          assert.deepStrictEqual(inspection.duplicate, { noteId, patientId });
          assert.isTrue(inspection.warnings.some((line) => line.includes("already on file")));
          assert.strictEqual(
            (yield* Effect.flip(
              store.importReport({
                ...report,
                files: selection,
                sourceVersion: inspection.sourceVersion,
              }),
            ))._tag,
            "MedDocumentConflictError",
          );
        }
        assert.isEmpty((yield* patients.listNeedsYou()).inbox);
        assert.deepStrictEqual((yield* store.source(winners[0]!.success)).files, files);
      }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect("gates document routes, bounds uploads and never caches originals or refusals", () =>
    Effect.gen(function* () {
      const report = yield* prepare();
      const anonymous = yield* serve(null);
      const reader = yield* serve([AuthOrchestrationReadScope]);
      const operator = yield* serve([AuthOrchestrationOperateScope]);
      const editor = yield* serve([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
      yield* anonymous("/inspect", { files }, 401);
      yield* operator("/inspect", { files }, 403);
      yield* reader("/inspect", { files }, 403);
      yield* editor("/inspect", { files }, 422, 20 * 1024 * 1024);
      yield* editor("/inspect", { files }, 200);
      yield* anonymous("", report, 401);
      yield* reader("", report, 403);
      yield* operator("", report, 403);
      yield* editor("", { ...report, confirmed: false }, 400);
      const saved = yield* decodeSaved(yield* editor("", report, 200));
      yield* editor("", report, 409);
      const path = "/" + saved.noteId;
      yield* anonymous(path + "/source", saved, 401);
      yield* operator(path + "/source", saved, 403);
      yield* reader(path + "/source", { ...saved, patientId: "unrelated" }, 409);
      const response = yield* reader(path + "/source", saved, 200);
      assert.deepStrictEqual((yield* decodeSource(response)).files, files);
      const drafts = {
        ...saved,
        patientVersion: null,
        confirmed: true,
        sourceVersion: report.sourceVersion,
        labs: report.labs,
      };
      yield* anonymous(path + "/drafts", drafts, 401);
      yield* reader(path + "/drafts", drafts, 403);
      yield* operator(path + "/drafts", drafts, 403);
      yield* editor(path + "/drafts", drafts, 409);
      yield* editor(
        path + "/drafts",
        { ...drafts, labs: [{ ...report.labs[0]!, testAsWritten: "HDL" }] },
        200,
      );
      yield* reader(path + "/source", saved, 409);
      const events = yield* Audit.readClinicalAudit(yield* MedDatabase.MedDatabase).pipe(
        Audit.withClinicalAuditActor("doctor"),
        Effect.provideService(EnvironmentAuthenticatedPrincipal, {
          sessionId: AuthSessionId.make("audit-test"),
          subject: "test",
          method: "browser-session-cookie",
          scopes: new Set([
            AuthAccessWriteScope,
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]),
        }),
      );
      assert.deepStrictEqual(
        events.map((event) => event.entity),
        ["note", "document", "document_file", "document_file", "lab", "lab"],
      );
      assert.isTrue(events.every((event) => event.actor === "doctor" && event.action === "insert"));
      assert.notMatch(JSON.stringify(events), /Clipboard|Synthetic report|LDL/);
    }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect(
    "refuses to expose or extend a report whose stored bytes no longer match the review",
    () =>
      Effect.gen(function* () {
        const db = yield* MedDatabase.MedDatabase;
        const store = yield* DocumentStore.DocumentStore;
        const report = yield* prepare();
        const saved = yield* store.importReport({ ...report, labs: [] });
        yield* db`UPDATE med_document_files SET original = ${new TextEncoder().encode("altered")} WHERE note_id=${saved.noteId} AND position=0`;
        assert.strictEqual(
          (yield* Effect.flip(store.source(saved)))._tag,
          "MedDocumentConflictError",
        );
        assert.strictEqual(
          (yield* Effect.flip(store.addDrafts(saved.noteId, { ...report, ...saved })))._tag,
          "MedDocumentConflictError",
        );
      }).pipe(Effect.provide(Layer.unwrap(services))),
  );

  it.effect(
    "retains imaging and other originals when extraction is unavailable without accepting lab drafts",
    () =>
      Effect.gen(function* () {
        const store = yield* DocumentStore.DocumentStore;
        const report = yield* prepare();
        const pdf = {
          ...page("%PDF-1.7\n%%EOF"),
          mediaType: "application/pdf",
          name: "Scan.pdf",
        } as const;
        const png = {
          mediaType: "image/png",
          name: "Screenshot.png",
          dataBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        } as const;
        for (const [kind, file] of [
          ["imaging_report", pdf],
          ["other", png],
        ] as const) {
          const inspection = yield* store.inspect({ files: [file] });
          const saved = yield* store.importReport({
            ...report,
            kind,
            files: [file],
            sourceVersion: inspection.sourceVersion,
            labs: [],
          });
          assert.deepStrictEqual((yield* store.source(saved)).files, [file]);
          assert.strictEqual(
            (yield* Effect.flip(
              store.addDrafts(saved.noteId, {
                ...report,
                ...saved,
                sourceVersion: inspection.sourceVersion,
              }),
            ))._tag,
            "MedDocumentConflictError",
          );
        }
      }).pipe(
        Effect.provide(Layer.unwrap(services)),
        Effect.provideService(HostProcess.Platform, "win32"),
      ),
  );
});
