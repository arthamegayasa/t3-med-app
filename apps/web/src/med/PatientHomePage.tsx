/** T3 Med: one patient: who they are, a new chat about them, and their earlier chats. */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MedPatientHome } from "@t3tools/contracts/med";
import { useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { useQuietThreadShell } from "../state/entities";
import { PatientChatActions, VerifiedResults } from "./MedPatientBrief";
import { MedLink } from "./MedLink";
import { actOnMed } from "./medActions";
import { questionWaits } from "./medChangeLogic";
import {
  type MedSend,
  patientHomeAtom,
  useMedEnvironmentId,
  useMedMayChange,
  useMedQuery,
  useToday,
} from "./medData";
import { ageOn, draftsLabel, earlierChats, formatDay } from "./medLogic";
import { NoteRowActions } from "./MedNoteActions";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import { PlanRowActions } from "./MedPlanActions";
import { MedPlanRow } from "./MedPlanRow";
import { MedRemoved } from "./MedRemoved";
import { T3MED } from "./t3med";
import { MedTimelineNewPlan } from "./MedTimelinePlans";
import { MedWorkspace } from "./MedWorkspace";
import { PatientEditDialog } from "./PatientEditDialog";

const STATUS_LABEL = { new: "New", active: "Active", archived: "Archived" } as const;

export function PatientFacts({
  patient,
  today,
}: {
  readonly patient: MedPatientHome["patient"];
  readonly today: string;
}) {
  const age = ageOn(patient.dateOfBirth, today);
  const who = [age === null ? null : String(age), patient.sex].filter((fact) => fact !== null);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-sm">
      <MedPage.Urn urn={patient.urn} className="text-sm" />
      {who.length === 0 ? null : <span>{who.join(", ")}</span>}
      <Badge variant="outline" size="sm">
        {STATUS_LABEL[patient.status]}
      </Badge>
    </div>
  );
}

// Bringing back returns the patient to the status held before archiving, which the store
// keeps: a patient who was new is new again, not active.
const setArchived =
  (
    patientId: string,
    archived: boolean,
    reviewVersion: string,
  ): MedSend<MedPatientHome["patient"]> =>
  (client) =>
    client.patients.updatePatient({
      headers: {},
      params: { patientId },
      payload: { archived, reviewVersion },
    });

/**
 * Edit, and archive or bring back. Archiving takes the patient off Needs you and Upcoming and
 * loses nothing, so it is done at once and undone from its toast.
 */
function PatientControls({ patient }: { readonly patient: MedPatientHome["patient"] }) {
  const mayChange = useMedMayChange();
  const [editing, setEditing] = useState(false);
  const reviewVersion = patient.reviewVersion;
  if (!mayChange || !reviewVersion) return null;
  const archived = patient.status === "archived";
  return (
    <>
      <Button variant="outline" onClick={() => setEditing(true)}>
        Edit details
      </Button>
      <Button
        variant="outline"
        onClick={() =>
          void actOnMed({
            send: setArchived(patient.id, !archived, reviewVersion),
            done: archived ? `Brought back ${patient.name}` : `Archived ${patient.name}`,
            failed: archived ? "Could not bring this patient back" : "Could not archive",
            undo: (saved) =>
              saved.reviewVersion
                ? {
                    send: setArchived(patient.id, archived, saved.reviewVersion),
                    done: archived
                      ? `${patient.name} is archived again`
                      : `${patient.name} is no longer archived`,
                    failed: "Could not undo",
                  }
                : undefined,
          })
        }
      >
        {archived ? "Bring back" : "Archive"}
      </Button>
      {editing ? (
        <PatientEditDialog patientId={patient.id} onClose={() => setEditing(false)} />
      ) : null}
    </>
  );
}

/** A chat about the patient in which nothing was filed for them: named as the thread list names it. */
function LinkedThreadRow({
  threadId,
  day,
  today,
  actionsEnd,
}: {
  readonly threadId: string;
  readonly day: string;
  readonly today: string;
  readonly actionsEnd: "menu" | undefined;
}) {
  const environmentId = useMedEnvironmentId();
  const thread = useQuietThreadShell(
    environmentId === null ? null : scopeThreadRef(environmentId, ThreadId.make(threadId)),
  );
  return (
    <MedPage.ThreadRow threadId={threadId} actionsEnd={actionsEnd}>
      <MedPage.Primary className="max-w-[45%] shrink-0">
        {thread?.title ?? "Untitled chat"}
      </MedPage.Primary>
      <MedPage.Secondary className="flex-1 text-xs">Nothing filed</MedPage.Secondary>
      <MedPage.Aside className="ml-0">{formatDay(day, today)}</MedPage.Aside>
    </MedPage.ThreadRow>
  );
}

export function PatientHomePage({ patientId }: { readonly patientId: string }) {
  const query = useMedQuery(patientHomeAtom(patientId));
  const today = useToday();
  const mayChange = useMedMayChange();
  if (
    query.failure?._tag === "MedPatientNotFoundError" ||
    (query.data && query.data.patient.id !== patientId)
  ) {
    return (
      <MedPage.Root title="Patient" underPatients>
        <MedPage.Note>This patient is not in T3 Med. Pick one from Patients.</MedPage.Note>
      </MedPage.Root>
    );
  }
  return (
    <MedPage.Root title={query.data?.patient.name ?? "Patient"} underPatients>
      <MedPage.Query query={query}>
        {(home) => {
          const { patient, notes, threads, draftLabs, draftPlans, upcomingPlans } = home;
          const drafts = draftsLabel(draftLabs, draftPlans);
          const chats = earlierChats(notes, threads);
          const overview = (
            <>
              <div className="flex flex-col gap-1.5 px-2.5 pt-4">
                <h2 className="m-0 font-semibold text-2xl tracking-tight wrap-anywhere">
                  {patient.name}
                </h2>
                <PatientFacts patient={patient} today={today} />
                {patient.diagnoses.trim() !== "" ? (
                  <p className="m-0 whitespace-pre-line break-words text-sm">{patient.diagnoses}</p>
                ) : null}
                {drafts !== null || notes.some(questionWaits) ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <MedLink to="/needs-you" className="text-sm text-primary hover:underline">
                      {drafts === null ? "Review open questions" : `Review ${drafts}`}
                    </MedLink>
                    {notes.some(questionWaits) ? (
                      <Badge variant="info" size="sm">
                        Needs you
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div key={patient.id} className="flex flex-wrap items-center gap-2 px-2.5">
                {mayChange && query.error === null ? <PatientChatActions home={home} /> : null}
                {mayChange && query.isSuccess && !query.isPending ? (
                  <MedTimelineNewPlan patient={patient} today={today} />
                ) : null}
                <PatientControls patient={patient} />
              </div>
              <VerifiedResults home={home} today={today} />
              {upcomingPlans.length === 0 ? null : (
                <section className="flex flex-col gap-1 pt-2">
                  <MedPage.Lead ends={mayChange ? "menu" : "chevron"}>
                    <span>Plans</span>
                    <span>Due</span>
                  </MedPage.Lead>
                  <MedPagedList key={patient.id} items={upcomingPlans} label="plans">
                    {(visible) => (
                      <MedPage.List aria-label="Plans">
                        {visible.map((plan) => (
                          <MedPlanRow
                            key={plan.id}
                            plan={plan}
                            today={today}
                            showStatus
                            actions={mayChange ? <PlanRowActions plan={plan} /> : undefined}
                          />
                        ))}
                      </MedPage.List>
                    )}
                  </MedPagedList>
                </section>
              )}
              <section className="flex flex-col gap-1 pt-2">
                <MedPage.Lead ends={mayChange ? "chevron-menu" : "chevron"}>
                  <span>Earlier chats</span>
                  <span className="tabular-nums">{chats.length}</span>
                </MedPage.Lead>
                {chats.length === 0 ? (
                  <MedPage.Note className="pt-1">
                    No chats yet. Start one to ask about {patient.name} or to paste their data.
                  </MedPage.Note>
                ) : (
                  <MedPagedList key={patient.id} items={chats} label="earlier chats">
                    {(visible) => (
                      <MedPage.List aria-label="Earlier chats">
                        {visible.map((chat) =>
                          chat.kind === "thread" ? (
                            <LinkedThreadRow
                              key={chat.threadId}
                              threadId={chat.threadId}
                              day={chat.day}
                              today={today}
                              actionsEnd={mayChange ? "menu" : undefined}
                            />
                          ) : (
                            <MedPage.ThreadRow
                              key={chat.note.id}
                              threadId={chat.note.threadId}
                              actionsEnd={mayChange ? "menu" : undefined}
                              actions={
                                <NoteRowActions note={chat.note} patientName={patient.name} />
                              }
                            >
                              <MedPage.Primary className="max-w-[45%] shrink-0">
                                {chat.note.title}
                              </MedPage.Primary>
                              <MedPage.Secondary className="flex-1 text-xs">
                                {chat.note.summary}
                              </MedPage.Secondary>
                              {questionWaits(chat.note) ? (
                                <Badge variant="info" size="sm">
                                  Needs you
                                </Badge>
                              ) : null}
                              <MedPage.Aside className="ml-0">
                                {formatDay(chat.day, today)}
                              </MedPage.Aside>
                            </MedPage.ThreadRow>
                          ),
                        )}
                      </MedPage.List>
                    )}
                  </MedPagedList>
                )}
              </section>
              <MedRemoved patientId={patient.id} />
            </>
          );
          if (!T3MED) return overview;
          return (
            <MedWorkspace
              key={patient.id}
              home={home}
              today={today}
              canDiscuss={mayChange && query.error === null}
            >
              {overview}
            </MedWorkspace>
          );
        }}
      </MedPage.Query>
    </MedPage.Root>
  );
}
