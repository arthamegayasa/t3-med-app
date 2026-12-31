/** T3 Med: the linked patient and manual identity review in the chat header. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { useMedEnvironmentId, useMedMayChange, useThreadPatientState } from "./medData";
import { MedPatientConfirmation } from "./MedPatientConfirmation";
import { T3MED } from "./t3med";
import { MedLink } from "./MedLink";

export function MedThreadPatientCrumb({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const primary = useMedEnvironmentId();
  const mayChange = useMedMayChange();
  const state = useThreadPatientState(environmentId, threadId);
  if (!T3MED || primary !== environmentId || state.kind === "loading" || state.kind === "failed")
    return null;
  const patient = state.kind === "linked" ? state.patient : null;
  if (patient === null && !mayChange) return null;
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        {patient && (
          <MedLink
            to="/patients/$patientId"
            params={{ patientId: patient.id }}
            aria-label={`Open patient ${patient.name}`}
            className="inline-flex min-w-0 max-w-full items-center text-muted-foreground transition-colors"
          >
            <WorkspaceBreadcrumbText className="max-w-48">{patient.name}</WorkspaceBreadcrumbText>
          </MedLink>
        )}
        {mayChange && (
          <MedPatientConfirmation
            environmentId={environmentId}
            threadId={threadId}
            linkedPatientId={patient?.id ?? null}
          />
        )}
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator>
        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbSeparator>
    </>
  );
}
