import type { MedTimelineCreate, MedTimelinePlan, MedTimelineUpdate } from "@t3tools/contracts/med";
import * as Atom from "effect/reactivity/Atom";
import { medQuery, type MedSend } from "./medData";

export const clinicalDayAtom = Atom.family((day: string) =>
  medQuery(`timeline:day:${day}`, (client) =>
    client.timeline.day({ headers: {}, params: { day } }),
  ),
);

export const clinicalPatientAtom = Atom.family((patientId: string) =>
  medQuery(`timeline:patient:${patientId}`, (client) =>
    client.timeline.patient({ headers: {}, params: { patientId } }),
  ),
);

export function createPlan(
  patientId: string,
  payload: MedTimelineCreate,
): MedSend<MedTimelinePlan> {
  return (client) => client.timeline.create({ headers: {}, params: { patientId }, payload });
}

type Changes = Omit<MedTimelineUpdate, "patientId" | "patientVersion" | "reviewVersion">;

export function updatePlan(plan: MedTimelinePlan, changes: Changes): MedSend<MedTimelinePlan> {
  const { id: planId, patientId, patientVersion, reviewVersion } = plan;
  return (client) =>
    client.timeline.update({
      headers: {},
      params: { planId },
      payload: { ...changes, patientId, patientVersion, reviewVersion },
    });
}
