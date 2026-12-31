import { useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { upcomingAtom, useMedMayChange, useMedQuery, useToday } from "./medData";
import { MedLink } from "./MedLink";
import { draftsLabel } from "./medLogic";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import { MedPlanRow } from "./MedPlanRow";
import { clinicalDayAtom } from "./medTimelineData";
import { MedTimelinePlanList } from "./MedTimelinePlans";

const sections = [
  ["overdue", "Overdue"],
  ["due", "Due"],
  ["reminder", "Reminders"],
] as const;

function ClinicalDay({ day, today }: { readonly day: string; readonly today: string }) {
  const query = useMedQuery(clinicalDayAtom(day));
  const mayChange = useMedMayChange();
  return (
    <MedPage.Query query={query}>
      {({ plans, review }) => (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <MedLink to="/needs-you" className="text-sm font-medium text-primary hover:underline">
              Review queue · {review.length}
            </MedLink>
            {mayChange ? (
              <MedLink to="/patients" className="text-sm text-primary hover:underline">
                Choose a patient to add a plan
              </MedLink>
            ) : null}
          </div>
          {review.length ? (
            <MedPagedList items={review} label="review items">
              {(visible) => (
                <MedPage.List aria-label="Current review queue">
                  {visible.map((note) => (
                    <li key={note.noteId}>
                      <MedLink
                        to="/needs-you"
                        variant="row"
                        className="flex flex-col gap-1 px-2.5 py-2 text-sm wrap-anywhere"
                      >
                        <span>{note.title || "Untitled note"}</span>
                        <MedPage.Detail>
                          {note.patientName ?? "Inbox"}{" "}
                          {note.patientId ? <MedPage.Urn urn={note.patientUrn} /> : null} ·{" "}
                          {draftsLabel(note.draftLabs, note.draftPlans) ?? "Review note"}
                        </MedPage.Detail>
                      </MedLink>
                    </li>
                  ))}
                </MedPage.List>
              )}
            </MedPagedList>
          ) : null}
          {sections.map(([timing, label]) => {
            const items = plans.filter((plan) => plan.timing === timing);
            return (
              <section key={timing} className="flex flex-col gap-1">
                <h2 className="text-sm font-medium">
                  {label} · {items.length}
                </h2>
                {items.length ? (
                  <MedPagedList
                    items={items}
                    label={timing === "reminder" ? "reminders" : `${timing} plans`}
                  >
                    {(visible) => (
                      <MedTimelinePlanList
                        plans={visible}
                        label={label}
                        today={today}
                        showPatient
                        current={query.isSuccess && query.error === null}
                      />
                    )}
                  </MedPagedList>
                ) : (
                  <MedPage.Note>None</MedPage.Note>
                )}
              </section>
            );
          })}
        </>
      )}
    </MedPage.Query>
  );
}

export function UpcomingPage() {
  const today = useToday();
  const [selected, setSelected] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const day = selected ?? today;
  return (
    <MedPage.Root title="Upcoming">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <Input
            type="date"
            aria-label="Clinical day"
            value={day}
            onChange={(event) => {
              setSelected(event.target.value || null);
              setAll(false);
            }}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setSelected(null);
            setAll(false);
          }}
        >
          Today
        </Button>
        <Button size="sm" variant="outline" aria-pressed={all} onClick={() => setAll(!all)}>
          {all ? "Day view" : "All upcoming"}
        </Button>
      </div>
      {all ? <AllUpcoming /> : <ClinicalDay key={day} day={day} today={today} />}
    </MedPage.Root>
  );
}

function AllUpcoming() {
  const query = useMedQuery(upcomingAtom);
  const today = useToday();
  return (
    <MedPage.Query query={query}>
      {({ plans }) =>
        plans.length === 0 ? (
          <MedPage.Note>
            No plans ahead. Tell the agent a plan and its date in a patient&apos;s chat, such as a
            follow-up or a repeat lab, and it is listed here by due date.
          </MedPage.Note>
        ) : (
          <div className="flex flex-col gap-1">
            <MedPage.Lead>
              <span>
                {plans.length} {plans.length === 1 ? "plan" : "plans"}
              </span>
              <span>Due</span>
            </MedPage.Lead>
            <MedPagedList items={plans} label="upcoming plans">
              {(visible) => (
                <MedPage.List aria-label="Upcoming plans">
                  {visible.map((plan) => (
                    <MedPlanRow
                      key={plan.id}
                      plan={plan}
                      today={today}
                      patient={
                        plan.patientName === null ? (
                          "No patient yet"
                        ) : (
                          <>
                            {plan.patientName} · <MedPage.Urn urn={plan.patientUrn} />
                          </>
                        )
                      }
                    />
                  ))}
                </MedPage.List>
              )}
            </MedPagedList>
          </div>
        )
      }
    </MedPage.Query>
  );
}
