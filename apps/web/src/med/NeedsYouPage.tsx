/**
 * T3 Med: per patient, the notes that ask the doctor something or hold drafts to check. Each
 * note lists its drafts, so what the doctor verifies is what is on the screen.
 */
import { questionWaits } from "./medChangeLogic";
import { needsYouAtom, useMedQuery, useToday } from "./medData";
import { draftsLabel, formatDay } from "./medLogic";
import { MedLink } from "./MedLink";
import { NoteWaitingActions } from "./MedNoteActions";
import { MedPage } from "./MedPage";

export function NeedsYouPage() {
  const query = useMedQuery(needsYouAtom);
  const today = useToday();
  return (
    <MedPage.Root title="Needs you">
      <MedPage.Query query={query}>
        {({ patients }) =>
          patients.length === 0 ? (
            <MedPage.Note>
              Nothing needs you. Questions an agent could not answer and drafts it filed show up
              here; open the chat to answer, and verify the drafts here or in the chat.
            </MedPage.Note>
          ) : (
            patients.map(({ patient, draftLabs, draftPlans, notes }) => (
              <section key={patient.id} className="flex flex-col gap-1">
                <MedPage.Lead>
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <MedLink
                      to="/patients/$patientId"
                      params={{ patientId: patient.id }}
                      className="min-w-0 wrap-anywhere text-foreground text-sm hover:underline"
                    >
                      {patient.name}
                    </MedLink>
                    <MedPage.Urn urn={patient.urn} />
                    <span className="sm:ml-auto">{draftsLabel(draftLabs, draftPlans)}</span>
                  </span>
                </MedPage.Lead>
                <MedPage.List aria-label={`What needs you for ${patient.name}`}>
                  {notes.map((note) => (
                    <MedPage.ThreadRow
                      key={note.id}
                      threadId={note.threadId}
                      below={<NoteWaitingActions note={note} patientName={patient.name} />}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <MedPage.Primary className="whitespace-normal wrap-anywhere">
                          {note.title}
                        </MedPage.Primary>
                        {questionWaits(note) ? (
                          <MedPage.Detail>{note.needsYou.trim()}</MedPage.Detail>
                        ) : null}
                      </span>
                      <MedPage.Aside>{formatDay(note.date, today)}</MedPage.Aside>
                    </MedPage.ThreadRow>
                  ))}
                </MedPage.List>
              </section>
            ))
          )
        }
      </MedPage.Query>
    </MedPage.Root>
  );
}
