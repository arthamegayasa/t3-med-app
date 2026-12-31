import type { MedPatientRecord, MedTimelinePatient } from "@t3tools/contracts/med";
import { useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { refreshMedData, useMedQuery } from "./medData";
import { MedDocumentSourceButton } from "./MedDocumentIntake";
import { MedLink } from "./MedLink";
import { formatDay } from "./medLogic";
import { SourceChat } from "./MedNoteActions";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import {
  categories,
  type Category,
  clinicalHistory,
  filterHistory,
  matchesRecord,
} from "./medTimeline";
import { clinicalPatientAtom } from "./medTimelineData";
import { MedTimelineNewPlan, MedTimelinePlanList } from "./MedTimelinePlans";

type Props = {
  readonly record: MedPatientRecord;
  readonly today: string;
  readonly mode?: "history" | "plans";
};

function History({
  record,
  today,
  snapshot,
  current,
}: Props & { readonly snapshot: MedTimelinePatient; readonly current: boolean }) {
  const [category, setCategory] = useState<Category>("All");
  const [search, setSearch] = useState("");
  const history = clinicalHistory(record, snapshot);
  const rows = filterHistory(history, category, search);
  return (
    <>
      <Input
        type="search"
        autoComplete="off"
        aria-label="Search timeline"
        placeholder="Search timeline"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div role="group" aria-label="Filter timeline" className="flex flex-wrap gap-1">
        {categories.map((item) => (
          <Button
            key={item}
            size="sm"
            variant={category === item ? "secondary" : "ghost"}
            aria-pressed={category === item}
            onClick={() => setCategory(item)}
          >
            {item}
          </Button>
        ))}
      </div>
      {rows.length === 0 ? (
        <MedPage.Note>No matching entries.</MedPage.Note>
      ) : (
        <MedPagedList key={`${category}:${search}`} items={rows} label="timeline entries">
          {(visible) => (
            <MedPage.List aria-label="Patient timeline">
              {visible.map((entry) => (
                <li
                  key={entry.id}
                  className="flex flex-col gap-1 border-b px-2.5 py-3 text-sm wrap-anywhere last:border-0"
                >
                  <div className="flex flex-wrap gap-2 text-xs font-medium text-muted-foreground">
                    <time dateTime={entry.day}>{formatDay(entry.day, today)}</time>
                    <span>{entry.kind}</span>
                  </div>
                  <span className="font-medium">{entry.title}</span>
                  {entry.detail ? <MedPage.Detail>{entry.detail}</MedPage.Detail> : null}
                  {entry.report ? (
                    <div>
                      <MedDocumentSourceButton
                        note={entry.report}
                        patient={record.patient}
                        current={current}
                      />
                    </div>
                  ) : null}
                  {entry.threadId ? (
                    <span className="text-xs">
                      <SourceChat threadId={entry.threadId} />
                    </span>
                  ) : null}
                </li>
              ))}
            </MedPage.List>
          )}
        </MedPagedList>
      )}
    </>
  );
}

export function MedTimeline({ record, today, mode = "history" }: Props) {
  const { patient } = record;
  const query = useMedQuery(clinicalPatientAtom(patient.id));
  return (
    <MedPage.Query query={query}>
      {(snapshot) => {
        if (!matchesRecord(patient, snapshot))
          return (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <MedPage.Note>Patient details changed. Refresh before continuing.</MedPage.Note>
              <Button variant="outline" size="sm" onClick={refreshMedData}>
                Refresh
              </Button>
            </div>
          );
        const current = query.isSuccess && query.error === null;
        return (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold wrap-anywhere">
                {patient.name} · <MedPage.Urn urn={patient.urn} />
              </h2>
              {current ? (
                <MedTimelineNewPlan key={patient.id} patient={patient} today={today} />
              ) : null}
            </div>
            {mode === "history" ? (
              <History
                key={patient.id}
                record={record}
                today={today}
                snapshot={snapshot}
                current={current}
              />
            ) : (
              <>
                {record.plans.some((plan) => plan.status === "draft") ? (
                  <MedLink to="/needs-you" className="text-sm text-primary hover:underline">
                    Review draft plans
                  </MedLink>
                ) : null}
                {patient.status === "archived" ? (
                  <MedPage.Note>Restore this patient to manage plans.</MedPage.Note>
                ) : snapshot.plans.length ? (
                  <MedPagedList key={patient.id} items={snapshot.plans} label="care plans">
                    {(plans) => (
                      <MedTimelinePlanList
                        plans={plans}
                        label="Care plan"
                        today={today}
                        current={current}
                      />
                    )}
                  </MedPagedList>
                ) : (
                  <MedPage.Note>No confirmed plans.</MedPage.Note>
                )}
              </>
            )}
          </>
        );
      }}
    </MedPage.Query>
  );
}
