import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";
import Migration1 from "./Migrations/001_PatientStore.ts";
import Migration2 from "./Migrations/002_ThreadPatientsByPatient.ts";
import Migration3 from "./Migrations/003_Corrections.ts";
import Migration4 from "./Migrations/004_WaysBack.ts";
import Migration5 from "./Migrations/005_ReviewVersions.ts";
import Migration6 from "./Migrations/006_Identity.ts";
import Migration7 from "./Migrations/007_LabViews.ts";
import Migration8 from "./Migrations/008_Timeline.ts";
import Migration9 from "./Migrations/009_ClinicalAudit.ts";
import Migration10 from "./Migrations/010_Documents.ts";
import * as Audit from "./clinicalAudit.ts";

const legacy = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  for (const migration of [
    Migration1,
    Migration2,
    Migration3,
    Migration4,
    Migration5,
    Migration6,
    Migration7,
    Migration8,
  ]) {
    yield* migration;
  }
  yield* sql`INSERT INTO patients (id, name, created_at, updated_at)
    VALUES ('private-id', 'private-name', 'before', 'before')`;
});

const principal = (admin: boolean) =>
  Effect.provideService(EnvironmentAuthenticatedPrincipal, {
    sessionId: AuthSessionId.make("private-session"),
    subject: "private-subject",
    method: "browser-session-cookie",
    scopes: new Set<AuthEnvironmentScope>(
      admin
        ? ["orchestration:read", "orchestration:operate", "access:write"]
        : ["orchestration:read"],
    ),
  });

const history = (sql: SqlClient.SqlClient) =>
  Audit.readClinicalAudit(sql).pipe(Audit.withClinicalAuditActor("doctor"), principal(true));

it.layer(NodeServices.layer)("clinical audit", (it) => {
  it.effect("upgrades without inventing history, keeps opaque references and survives reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "med-audit-" });
      const db = NodeSqliteClient.layer({ filename: path.join(dir, "synthetic.sqlite") });
      const before = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* legacy;
        yield* sql.withTransaction(Migration9);
        assert.deepStrictEqual(yield* history(sql), []);
        yield* sql`UPDATE patients SET name = 'private-update' WHERE id = 'private-id'`.pipe(
          Audit.clinicalTransaction(sql),
          Audit.withClinicalAuditActor("doctor"),
        );
        yield* sql`UPDATE patients SET status = 'archived' WHERE id = 'private-id'`;
        const events = yield* history(sql);
        assert.deepStrictEqual(
          events.map((e) => [e.entity, e.action, e.actor, e.outcome]),
          [
            ["patient", "update", "doctor", "committed"],
            ["patient", "archive", "system", "committed"],
          ],
        );
        assert.match(events[0]!.entityRef, /^[A-F0-9]{32}$/);
        assert.strictEqual(events[1]!.entityRef, events[0]!.entityRef);
        assert.match(events[0]!.occurredAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        assert.notInclude(JSON.stringify(events), "private");
        return events;
      }).pipe(Effect.provide(db));
      const after = yield* Effect.flatMap(SqlClient.SqlClient, history).pipe(Effect.provide(db));
      assert.deepStrictEqual(after, before);
    }),
  );

  const sandbox = <E>(test: (sql: SqlClient.SqlClient) => Effect.Effect<void, E>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* legacy;
      yield* sql.withTransaction(Migration9);
      yield* test(sql);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

  const fileDraft = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
    yield* sql`INSERT INTO notes (id, date, kind, title, created_at, updated_at)
      VALUES ('private-note','2026-12-25','lab_sheet','private-report','before','before')`;
    yield* sql`INSERT INTO note_files (id, note_id, name, path, created_at, updated_at)
      VALUES ('private-file','private-note','private-name','private-path','before','before')`;
    yield* sql`INSERT INTO plans (id, title, due, type, source_note_id, created_at, updated_at)
      VALUES ('private-plan','private-title','2026-12-30','other','private-note','before','before')`;
    yield* sql`INSERT INTO lab_tests (id, name, created_at, updated_at)
      VALUES ('private-test','private-test','before','before')`;
    yield* sql`INSERT INTO labs (id, lab_test_id, test_as_written, value_text, collected, source_note_id, created_at, updated_at)
      VALUES ('private-lab','private-test','private-result','private-value','2026-12-25','private-note','before','before')`;
  });

  it.effect(
    "tracks assignment, review, attachments and workflow but excludes text, version churn and derived baselines",
    () =>
      sandbox((sql) =>
        Effect.gen(function* () {
          yield* fileDraft(sql).pipe(
            Audit.clinicalTransaction(sql),
            Audit.withClinicalAuditActor("agent"),
          );
          yield* Effect.gen(function* () {
            yield* sql`INSERT INTO patients (id, name, created_at, updated_at)
          VALUES ('second-private','private-name','before','before')`;
            yield* sql`INSERT INTO thread_patients (thread_id, patient_id, confirmed, created_at, updated_at)
          VALUES ('private-thread','private-id',1,'before','before')`;
            yield* sql`UPDATE notes SET patient_id = 'private-id', updated_at = 'now'`;
            yield* sql`UPDATE notes SET needs_you_handled_at = 'now'`;
            yield* sql`UPDATE plans SET patient_id = 'private-id'`;
            yield* sql`UPDATE labs SET patient_id = 'private-id'`;
            yield* sql`UPDATE labs SET status = 'verified', updated_at = 'now'`;
            yield* sql`UPDATE labs SET is_baseline = 1`;
            yield* sql`UPDATE plans SET status = 'planned'`;
            yield* sql`UPDATE plans SET status = 'done'`;
            yield* sql`UPDATE plans SET status = 'planned'`;
            yield* sql`UPDATE plans SET status = 'cancelled'`;
            yield* sql`UPDATE plans SET removed_at = 'now'`;
            yield* sql`UPDATE plans SET removed_at = NULL`;
            yield* sql`UPDATE thread_patients SET confirmed = 0, updated_at = 'after'`;
            yield* sql`UPDATE notes SET patient_id = NULL`;
          }).pipe(Audit.clinicalTransaction(sql), Audit.withClinicalAuditActor("doctor"));
          const events = yield* history(sql);
          assert.deepStrictEqual(
            events.map((e) => e.entity + "." + e.action),
            [
              "note.insert",
              "attachment.insert",
              "plan.insert",
              "lab.insert",
              "patient.insert",
              "thread.confirm",
              "note.assign",
              "note.resolve",
              "plan.assign",
              "lab.assign",
              "lab.verify",
              "plan.verify",
              "plan.complete",
              "plan.reopen",
              "plan.cancel",
              "plan.remove",
              "plan.restore",
              "thread.detach",
              "note.unassign",
            ],
          );
          assert.isTrue(events.slice(0, 4).every((e) => e.actor === "agent"));
          assert.isTrue(events.slice(4).every((e) => e.actor === "doctor"));
          assert.strictEqual(events[1]!.relatedRef, events[0]!.entityRef);
          assert.strictEqual(events[6]!.patientRef, events[5]!.patientRef);
          assert.isNotNull(events[6]!.patientRef);
          assert.strictEqual(events.at(-1)!.previousPatientRef, events[6]!.patientRef);
          assert.isNull(events.at(-1)!.patientRef);
          assert.notInclude(JSON.stringify(events), "private");
        }),
      ),
  );

  it.effect(
    "preserves correction evidence, permits only Inbox demotion and undo of the restored latest revision",
    () =>
      sandbox((sql) =>
        Effect.gen(function* () {
          yield* fileDraft(sql);
          yield* sql`UPDATE labs SET patient_id = 'private-id', status = 'verified'`;
          const correct = (id: string, value: string) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO lab_revisions (id, lab_id, lab_test_id, test_as_written, value_text, unit,
          reference_range, collected, status, created_at, corrected_by)
          SELECT ${id}, id, lab_test_id, test_as_written, value_text, unit, reference_range,
            collected, status, 'now', 'doctor' FROM labs`;
              yield* sql`UPDATE labs SET value_text = ${value}, status = 'draft'`;
            }).pipe(Audit.clinicalTransaction(sql), Audit.withClinicalAuditActor("doctor"));
          yield* correct("private-first", "private-second-value");
          yield* correct("private-second", "private-third-value");
          const before = yield* history(sql);
          const revisions = before.filter((e) => e.entity === "revision");
          assert.lengthOf(revisions, 2);
          assert.strictEqual(
            revisions[0]!.relatedRef,
            before.find((e) => e.entity === "lab")!.entityRef,
          );
          for (const change of [
            sql`UPDATE lab_revisions SET value_text = 'private-rewrite'`,
            sql`UPDATE lab_revisions SET status = 'draft' WHERE id = 'private-first'`,
            sql`DELETE FROM lab_revisions WHERE id = 'private-second'`,
            sql`INSERT OR REPLACE INTO lab_revisions SELECT * FROM lab_revisions`,
          ])
            assert.isTrue(yield* Effect.isFailure(change));
          assert.deepStrictEqual(yield* history(sql), before);
          yield* sql`UPDATE labs SET patient_id = NULL, status = 'draft'`;
          yield* sql`UPDATE lab_revisions SET status = 'draft'`;
          yield* sql`UPDATE labs SET value_text = 'private-value'`;
          assert.isTrue(
            yield* Effect.isFailure(sql`DELETE FROM lab_revisions WHERE id = 'private-first'`),
          );
          yield* sql`UPDATE labs SET value_text = 'private-second-value'`;
          yield* sql`DELETE FROM lab_revisions WHERE id = 'private-second'`;
          const events = yield* history(sql);
          assert.deepStrictEqual(
            events.filter((e) => e.entity === "revision").map((e) => e.action),
            ["correct", "correct", "draft", "undo"],
          );
          assert.strictEqual(events.at(-1)!.entityRef, revisions[1]!.entityRef);
          assert.notInclude(JSON.stringify(events), "private");
        }),
      ),
  );

  it.effect(
    "restricts history to privileged doctors and rejects changes, replacement and exposed identifiers",
    () =>
      sandbox((sql) =>
        Effect.gen(function* () {
          yield* fileDraft(sql);
          const before = yield* history(sql);
          for (const role of ["agent", "system", "doctor"] as const) {
            const failure = yield* Audit.readClinicalAudit(sql).pipe(
              Audit.withClinicalAuditActor(role),
              principal(role !== "doctor"),
              Effect.flip,
            );
            assert.strictEqual(failure._tag, "ClinicalAuditForbidden");
          }
          for (const change of [
            sql`UPDATE clinical_audit SET actor = 'system'`,
            sql`DELETE FROM clinical_audit`,
            sql`INSERT OR REPLACE INTO clinical_audit SELECT * FROM clinical_audit`,
            sql`INSERT INTO clinical_audit (actor,entity,entity_ref,action) VALUES ('system','note','private-id','insert')`,
            sql`INSERT INTO clinical_audit (actor,entity,entity_ref,action)
          VALUES ('system','note',hex(randomblob(16)),'private-name')`,
            sql`INSERT INTO clinical_audit (actor,entity,entity_ref,action,occurred_at)
              VALUES ('system','note',hex(randomblob(16)),'insert','private-id')`,
            sql`UPDATE notes SET audit_ref = 'private-id'`,
          ])
            assert.isTrue(yield* Effect.isFailure(change));
          assert.deepStrictEqual(yield* history(sql), before);
          const next = yield* Audit.readClinicalAudit(sql, before[1]!.sequence).pipe(
            Audit.withClinicalAuditActor("doctor"),
            principal(true),
          );
          assert.deepStrictEqual(next, before.slice(2));
        }),
      ),
  );

  it.effect(
    "rolls back data, history and actor together, including nested failures and audit errors",
    () =>
      sandbox((sql) =>
        Effect.gen(function* () {
          const failed = yield* Effect.gen(function* () {
            yield* fileDraft(sql);
            return yield* Effect.fail("cancel");
          }).pipe(
            Audit.clinicalTransaction(sql),
            Audit.withClinicalAuditActor("agent"),
            Effect.flip,
          );
          assert.strictEqual(failed, "cancel");
          assert.deepStrictEqual(yield* history(sql), []);
          assert.deepStrictEqual(yield* sql`SELECT id FROM notes`, []);
          yield* Effect.gen(function* () {
            yield* sql`UPDATE patients SET status = 'active'`;
            yield* sql`UPDATE patients SET name = 'private-agent'`.pipe(
              Audit.clinicalTransaction(sql),
              Audit.withClinicalAuditActor("agent"),
            );
            yield* sql`UPDATE patients SET status = 'archived'`.pipe(
              Effect.andThen(Effect.fail("cancel")),
              Audit.clinicalTransaction(sql),
              Audit.withClinicalAuditActor("agent"),
              Effect.flip,
            );
            yield* sql`UPDATE patients SET status = 'archived'`;
          }).pipe(Audit.clinicalTransaction(sql), Audit.withClinicalAuditActor("doctor"));
          yield* sql`UPDATE patients SET status = 'active'`;
          const before = yield* history(sql);
          assert.deepStrictEqual(
            before.map((e) => e.actor),
            ["doctor", "agent", "doctor", "system"],
          );
          assert.deepStrictEqual(yield* sql`SELECT * FROM clinical_audit_context`, []);
          yield* sql`CREATE TRIGGER fail_audit BEFORE INSERT ON clinical_audit
        WHEN NEW.entity = 'plan' BEGIN SELECT RAISE(ABORT, 'Synthetic failure'); END`;
          assert.isTrue(
            yield* fileDraft(sql).pipe(Audit.clinicalTransaction(sql), Effect.isFailure),
          );
          assert.deepStrictEqual(yield* history(sql), before);
          assert.deepStrictEqual(yield* sql`SELECT id FROM notes`, []);
        }),
      ),
  );

  it.effect("a second WAL connection reads a consistent snapshot across a writer commit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "med-audit-read-" });
      const filename = path.join(dir, "synthetic.sqlite");
      yield* Effect.gen(function* () {
        const writer = yield* SqlClient.SqlClient;
        yield* writer`PRAGMA journal_mode = WAL`;
        yield* legacy;
        yield* writer.withTransaction(Migration9);
        yield* Effect.gen(function* () {
          const reader = yield* SqlClient.SqlClient;
          yield* reader.withTransaction(
            Effect.gen(function* () {
              assert.deepStrictEqual(yield* history(reader), []);
              yield* fileDraft(writer).pipe(
                Audit.clinicalTransaction(writer),
                Audit.withClinicalAuditActor("agent"),
              );
              assert.deepStrictEqual(yield* reader`SELECT id FROM notes`, []);
              assert.deepStrictEqual(yield* history(reader), []);
            }),
          );
          assert.lengthOf(yield* reader`SELECT id FROM notes`, 1);
          assert.lengthOf(yield* history(reader), 4);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    }),
  );

  it.effect(
    "records document import under the source note without file contents, digests or source versions",
    () =>
      sandbox((sql) =>
        Effect.gen(function* () {
          yield* Migration10.pipe(Effect.provideService(SqlClient.SqlClient, sql));
          yield* Effect.gen(function* () {
            yield* sql`INSERT INTO notes (id, patient_id, date, kind, title, created_at, updated_at)
          VALUES ('private-note','private-id','2026-12-25','lab_sheet','private-title','before','before')`;
            yield* sql`INSERT INTO med_documents (note_id,source_version,file_count)
          VALUES ('private-note','private-version',1)`;
            yield* sql`INSERT INTO med_document_files (note_id,position,name,media_type,sha256,original)
          VALUES ('private-note',0,'private-name','text/plain','private-digest',CAST('private-report' AS BLOB))`;
          }).pipe(Audit.clinicalTransaction(sql), Audit.withClinicalAuditActor("doctor"));
          const events = yield* history(sql);
          const document = events.find((e) => e.entity === "document")!;
          assert.strictEqual(document.action, "insert");
          const file = events.find((e) => e.entity === "document_file")!;
          assert.strictEqual(file.action, "insert");
          assert.strictEqual(file.relatedRef, document.entityRef);
          assert.strictEqual(document.actor, "doctor");
          assert.strictEqual(document.relatedRef, events[0]!.entityRef);
          assert.strictEqual(document.patientRef, events[0]!.patientRef);
          assert.notInclude(JSON.stringify(events), "private");
        }),
      ),
  );

  it.effect(
    "PatientStore rejects stale Undo without evidence loss and preserves the audit through a valid Undo",
    () =>
      // Exercise the current store on the complete schema, independently of the migration-9 fixtures.
      Effect.flatMap(MedDatabase.MedDatabase, (sql) =>
        Effect.gen(function* () {
          yield* fileDraft(sql);
          const store = yield* PatientStore.PatientStore;
          const labId = "private-lab";
          const first = yield* store.correctLab({ labId, value: 10, valueText: "10" });
          const second = yield* store.correctLab({ labId, value: 11, valueText: "11" });
          const before = yield* history(sql);
          const stale = yield* store
            .undoLabCorrection({ labId, revisionId: first.revisions[0]!.id })
            .pipe(Effect.flip);
          assert.strictEqual(stale._tag, "RowChangedError");
          assert.deepStrictEqual(yield* history(sql), before);
          const staleVersion = yield* store
            .undoLabCorrection({
              labId,
              revisionId: second.revisions[0]!.id,
              reviewVersion: first.reviewVersion,
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleVersion._tag, "RowChangedError");
          assert.deepStrictEqual(yield* history(sql), before);
          const restored = yield* store.undoLabCorrection({
            labId,
            revisionId: second.revisions[0]!.id,
            reviewVersion: second.reviewVersion,
          });
          assert.strictEqual(restored.valueText, "10");
          const revisions = (yield* history(sql)).filter((e) => e.entity === "revision");
          assert.deepStrictEqual(
            revisions.map((e) => [e.actor, e.action]),
            [
              ["doctor", "correct"],
              ["doctor", "correct"],
              ["doctor", "undo"],
            ],
          );
          assert.strictEqual(revisions[2]!.entityRef, revisions[1]!.entityRef);
        }).pipe(
          Audit.clinicalTransaction(sql),
          Audit.withClinicalAuditActor("doctor"),
          Effect.provide(
            PatientStore.layer.pipe(
              Layer.provide(Layer.succeed(MedDatabase.MedDatabase, sql)),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        ),
      ).pipe(Effect.provide(MedDatabase.layerFromPath(":memory:"))),
  );
});
