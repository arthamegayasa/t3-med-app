/** T3 Med: patient investigations and access to the rest of the clinical workspace. */
import type { MedPatientHome, MedPatientRecord } from "@t3tools/contracts/med";
import { StethoscopeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { MED_ALPHA } from "./t3med";
import { MedAvatar } from "./MedAvatar";
import { patientRecordAtom, useMedQuery } from "./medData";
import { LabHistory } from "./MedLabHistory";
import { ageOn, formatDay } from "./medLogic";
import { SourceChat } from "./MedNoteActions";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import { PatientChatActions } from "./MedPatientBrief";
import { MedTimeline } from "./MedTimelinePanel";
import { MedDocumentIntake, MedDocumentSourceButton } from "./MedDocumentIntake";

const sections = ["Overview", "Investigations", "Timeline", "Care plan"] as const;
const types = ["Lab", "Radio", "Others"] as const;
const active = "border-primary text-primary";
const muted = "text-muted-foreground";

function Report({
  note,
  patient,
}: {
  readonly note: MedPatientRecord["notes"][number];
  readonly patient: MedPatientRecord["patient"];
}) {
  return (
    <details className="rounded-xl border p-4 text-sm wrap-anywhere">
      <summary className="cursor-pointer font-medium">
        {note.title || "Untitled report"} · {formatDay(note.date, "")}
      </summary>
      <p className="mt-3 whitespace-pre-line text-muted-foreground">
        {note.summary || "No summary recorded."}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <SourceChat threadId={note.threadId} />
        <MedDocumentSourceButton note={note} patient={patient} />
      </div>
    </details>
  );
}

function Investigations({
  record,
  today,
}: {
  readonly record: MedPatientRecord;
  readonly today: string;
}) {
  const [type, setType] = useState<(typeof types)[number]>("Lab");
  const sources = new Set(record.labs.map((lab) => lab.noteId));
  const reports = record.notes.filter((note) =>
    type === "Lab"
      ? note.kind === "lab_sheet" || sources.has(note.id)
      : note.kind === (type === "Radio" ? "imaging_report" : "other"),
  );
  const reportList = (
    <MedPagedList key={type} items={reports} label="reports">
      {(visible) =>
        visible.map((note) => <Report key={note.id} note={note} patient={record.patient} />)
      }
    </MedPagedList>
  );
  return (
    <>
      <div
        role="group"
        aria-label="Investigation type"
        className="flex w-fit max-w-full flex-wrap gap-1 rounded-xl bg-muted p-1"
      >
        {types.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={t === type}
            onClick={() => setType(t)}
            className={
              "min-h-10 cursor-pointer rounded-lg px-4 py-1.5 text-sm font-medium " +
              (t === type ? "bg-background text-primary shadow-sm" : muted)
            }
          >
            {t}
          </button>
        ))}
      </div>
      {type === "Lab" ? (
        <>
          <LabHistory record={record} today={today} />
          {reports.length ? (
            <details>
              <summary className="cursor-pointer py-2 text-sm font-medium">
                Source reports · {reports.length}
              </summary>
              <div className="flex flex-col gap-2">{reportList}</div>
            </details>
          ) : null}
        </>
      ) : reports.length === 0 ? (
        <MedPage.Note>No reports of this type.</MedPage.Note>
      ) : (
        reportList
      )}
    </>
  );
}

export function MedWorkspace({
  home,
  today,
  canDiscuss,
  children,
}: {
  readonly home: MedPatientHome;
  readonly today: string;
  readonly canDiscuss: boolean;
  readonly children: ReactNode;
}) {
  const [section, setSection] = useState<(typeof sections)[number]>(
    MED_ALPHA ? "Investigations" : "Overview",
  );
  const { patient } = home;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b">
        {sections.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={section === s}
            onClick={() => setSection(s)}
            className={
              "border-b-2 px-2 py-2 text-sm font-medium " +
              (s === section
                ? active
                : "border-transparent text-muted-foreground hover:text-foreground")
            }
          >
            {s}
          </button>
        ))}
      </div>
      {section === "Overview" ? (
        children
      ) : (
        <RecordSection
          key={patient.id}
          home={home}
          section={section}
          today={today}
          canDiscuss={canDiscuss}
        />
      )}
    </>
  );
}

// Defer the larger history request until the doctor leaves Overview.
function RecordSection({
  home,
  section,
  today,
  canDiscuss,
}: {
  readonly home: MedPatientHome;
  readonly section: Exclude<(typeof sections)[number], "Overview">;
  readonly today: string;
  readonly canDiscuss: boolean;
}) {
  const { patient } = home;
  const query = useMedQuery(patientRecordAtom(patient.id));
  const age = ageOn(patient.dateOfBirth, today);
  return (
    <MedPage.Query query={query}>
      {(record) => {
        if (
          record.patient.id !== patient.id ||
          (record.patient.reviewVersion !== undefined &&
            patient.reviewVersion !== undefined &&
            record.patient.reviewVersion !== patient.reviewVersion)
        )
          return <MedPage.Note>Choose this patient again from Patients.</MedPage.Note>;
        if (section === "Timeline") return <MedTimeline record={record} today={today} />;
        if (section === "Care plan")
          return <MedTimeline record={record} today={today} mode="plans" />;
        return (
          <>
            <div className="flex flex-wrap items-center gap-4">
              <MedAvatar name={patient.name} large />
              <div className="mr-auto min-w-0">
                <h2 className="text-2xl font-semibold tracking-tight wrap-anywhere">
                  {patient.name}
                </h2>
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <span className="capitalize">
                    {[patient.sex, age].filter((x) => x !== null).join(", ")}
                  </span>
                  <MedPage.Urn urn={patient.urn} />
                </div>
              </div>
              <MedDocumentIntake
                patient={record.patient}
                current={query.isSuccess && !query.isPending}
              />
              {canDiscuss ? <PatientChatActions home={home} /> : null}
            </div>
            {patient.diagnoses ? (
              <p className="flex items-center gap-2 text-sm wrap-anywhere text-muted-foreground">
                <StethoscopeIcon aria-hidden className="size-4 shrink-0" />
                {patient.diagnoses}
              </p>
            ) : null}
            <Investigations key={patient.id} record={record} today={today} />
          </>
        );
      }}
    </MedPage.Query>
  );
}
