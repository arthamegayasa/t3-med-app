import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

type Actor = "doctor" | "agent" | "system";
const actor = Context.Reference<Actor>("t3/med/ClinicalAuditActor", {
  defaultValue: () => "system",
});

// Set only at a trusted server boundary. A request body never supplies the actor.
export const withClinicalAuditActor = (role: Actor) => Effect.provideService(actor, role);

// SQLite serializes writers. The stack is visible only to this transaction, including its
// triggers. A failed operation rolls the push back with the clinical changes.
export const clinicalTransaction =
  (sql: SqlClient.SqlClient) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const role = yield* actor;
        const [frame] = yield* sql<{ depth: number }>`
          INSERT INTO clinical_audit_context (actor) VALUES (${role}) RETURNING depth
        `;
        const result = yield* effect;
        yield* sql`DELETE FROM clinical_audit_context WHERE depth = ${frame!.depth}`;
        return result;
      }),
    );

export class ClinicalAuditForbidden extends Schema.TaggedError<ClinicalAuditForbidden>()(
  "ClinicalAuditForbidden",
  {},
) {}

interface ClinicalAuditEvent {
  readonly sequence: number;
  readonly occurredAt: string;
  readonly actor: Actor;
  readonly entity: string;
  readonly entityRef: string;
  readonly patientRef: string | null;
  readonly previousPatientRef: string | null;
  readonly relatedRef: string | null;
  readonly action: string;
  readonly outcome: "committed";
}

export const readClinicalAudit = Effect.fn("ClinicalAudit.read")(function* (
  sql: SqlClient.SqlClient,
  after = 0,
) {
  const principal = yield* EnvironmentAuthenticatedPrincipal;
  if (
    (yield* actor) !== "doctor" ||
    !principal.scopes.has(AuthOrchestrationReadScope) ||
    !principal.scopes.has(AuthOrchestrationOperateScope) ||
    !principal.scopes.has(AuthAccessWriteScope)
  ) {
    return yield* new ClinicalAuditForbidden();
  }
  return yield* sql<ClinicalAuditEvent>`
    SELECT sequence, occurred_at AS "occurredAt", actor, entity, entity_ref AS "entityRef",
      patient_ref AS "patientRef", previous_patient_ref AS "previousPatientRef",
      related_ref AS "relatedRef", action, outcome
    FROM clinical_audit WHERE sequence > ${after} ORDER BY sequence LIMIT 100
  `;
});
