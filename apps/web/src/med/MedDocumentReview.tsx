import {
  MED_DOCUMENT_MAX_TEXT,
  type MedDocumentFile,
  type MedDocumentImport,
  type MedDocumentInspection,
  type MedDocumentDrafts as DraftPayload,
  type MedPatientSummary,
  writtenNumberReadings,
} from "@t3tools/contracts/med";
import { useState } from "react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { DialogFooter, DialogPanel } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { useEnvironmentQuery } from "../state/query";
import { patientsAtom } from "./medData";
import { MedPagedList } from "./MedPagedList";
import { filterPatients } from "./medLogic";
import { MedDocumentPreview } from "./MedDocumentPreview";
import { MedDocumentDrafts, type DraftRow } from "./MedDocumentDrafts";

export type ReportPatient = Pick<
  MedPatientSummary,
  "id" | "name" | "urn" | "reviewVersion" | "status"
>;
type Kind = MedDocumentImport["kind"];
const kinds = { lab_sheet: "Lab", imaging_report: "Radio", other: "Others" } as const;
const extraction = {
  ocr: "OCR",
  text: "Plain text",
  pdf: "PDF text",
  mixed: "Mixed sources",
  manual: "Manual transcription",
};
const identity = (patient: ReportPatient) =>
  `${patient.name} · ${patient.urn ? `URN ${patient.urn}` : "No URN"}`;

type Destination = ReportPatient | null | undefined;
function DestinationPicker({
  patient,
  choose,
}: {
  patient: ReportPatient | null;
  choose: (value: Destination) => void;
}) {
  const [search, setSearch] = useState("");
  const directory = useEnvironmentQuery(patient ? null : patientsAtom);
  const matches = patient
    ? [patient]
    : directory.isSuccess && !directory.isPending
      ? filterPatients(directory.data?.patients ?? [], search)
      : [];
  return (
    <section aria-label="Destination" className="min-w-0 space-y-2">
      <h3 className="font-medium">Choose where to file</h3>
      <Button variant="outline" onClick={() => choose(null)}>
        Leave in Inbox
      </Button>
      {!patient && (
        <Input
          type="search"
          value={search}
          aria-label="Search name or URN"
          placeholder="Search name or URN"
          autoComplete="off"
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {directory.isPending && <p role="status">Loading patients…</p>}
      {directory.error && (
        <p role="alert">
          Could not load patients.{" "}
          <Button variant="outline" size="sm" onClick={directory.refresh}>
            Retry
          </Button>
        </p>
      )}
      {!patient && !matches.length && directory.isSuccess && !directory.isPending && (
        <p>No matching patient.</p>
      )}
      <MedPagedList<ReportPatient> key={search} items={matches} label="patients">
        {(visible) => (
          <ul
            key={visible[0]?.id}
            aria-label="Patients"
            className="max-h-56 divide-y overflow-auto"
          >
            {visible.map((p) => (
              <li key={p.id} className="flex min-h-12 items-center justify-between gap-2 py-1">
                <span className="min-w-0 wrap-anywhere">
                  {identity(p)}
                  {p.status === "archived" ? " · Archived" : ""}
                </span>
                <Button
                  variant="outline"
                  size="sm-touch"
                  aria-label={`Choose ${identity(p)}`}
                  disabled={!p.reviewVersion || p.status === "archived"}
                  onClick={() => choose(p)}
                >
                  Choose
                </Button>
              </li>
            ))}
          </ul>
        )}
      </MedPagedList>
    </section>
  );
}

interface ReviewProps {
  readonly files: readonly MedDocumentFile[];
  readonly inspection: MedDocumentInspection;
  readonly patient: ReportPatient | null;
  readonly existing: { readonly noteVersion: string; readonly kind: Kind } | null;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly back: () => void;
  readonly save: (payload: MedDocumentImport | DraftPayload) => void;
}

export function MedDocumentReview({
  files,
  inspection,
  patient,
  existing,
  busy,
  problem,
  back,
  save,
}: ReviewProps) {
  const [kind, setKind] = useState<Kind | null>(existing?.kind ?? null);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState("");
  const [summary, setSummary] = useState("");
  const [rows, setRows] = useState<readonly DraftRow[]>(() =>
    inspection.labs.map((lab, index) => ({ lab, id: String(index), selected: false })),
  );
  const [destination, setDestination] = useState<Destination>(existing ? patient : undefined);
  const [confirmed, setConfirmed] = useState(false);
  const duplicate = !existing && !!inspection.duplicate;
  const extractionOnly = existing !== null && existing.kind !== "lab_sheet";
  const labs = kind === "lab_sheet" ? rows.filter((row) => row.selected).map((row) => row.lab) : [];
  const incomplete = labs.some(
    (lab) =>
      !lab.testAsWritten.trim() ||
      !lab.valueText.trim() ||
      !lab.collected ||
      (lab.value === null && writtenNumberReadings(lab.valueText).length === 1),
  );
  const canFile =
    !duplicate &&
    !extractionOnly &&
    kind &&
    !incomplete &&
    (existing ? labs.length > 0 : title.trim() && date) &&
    (destination === null || (destination?.reviewVersion && destination.status !== "archived"));
  const target = destination ? identity(destination) : "Inbox · Unassigned";
  function submit() {
    if (!confirmed || !canFile || !kind || busy) return;
    const review = {
      patientId: destination?.id ?? null,
      patientVersion: destination?.reviewVersion ?? null,
      sourceVersion: inspection.sourceVersion,
      confirmed: true as const,
      labs,
    };
    save(
      existing
        ? { ...review, noteVersion: existing.noteVersion }
        : { ...review, files, title: title.trim(), date, kind, summary },
    );
  }
  return (
    <>
      <DialogPanel inert={busy}>
        <div className="grid min-w-0 gap-5 text-sm lg:grid-cols-2">
          <div className="min-w-0 space-y-3 self-start lg:sticky lg:top-2">
            <MedDocumentPreview files={files} />
            <details open={extractionOnly}>
              <summary className="cursor-pointer py-2 font-medium">
                Extracted text · {extraction[inspection.method]}
              </summary>
              <pre
                tabIndex={0}
                className="max-h-[25dvh] overflow-auto rounded-md border p-3 whitespace-pre-wrap wrap-anywhere"
              >
                {inspection.extractedText || "No text extracted."}
              </pre>
            </details>
          </div>
          <div className="min-w-0 space-y-4">
            <section className="space-y-1 rounded-lg bg-muted/50 p-3 wrap-anywhere">
              <h3 className="font-medium">Unverified · {extraction[inspection.method]}</h3>
              <p>Extraction can miss or misread results. Compare with every original.</p>
              {[...new Set(inspection.warnings)].map((warning) => (
                <p key={warning} className="text-muted-foreground">
                  {warning}
                </p>
              ))}
            </section>
            {extractionOnly ? (
              <p>Review only · The original and filed report remain unchanged.</p>
            ) : duplicate ? (
              <p role="alert" className="text-warning-foreground">
                Duplicate original. Review the existing report or remove this file before trying
                again.
              </p>
            ) : (
              <>
                {!existing && (
                  <>
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Report category">
                      {(["lab_sheet", "imaging_report", "other"] as const).map((value) => (
                        <Button
                          key={value}
                          aria-pressed={kind === value}
                          variant={kind === value ? "default" : "outline"}
                          onClick={() => {
                            setKind(value);
                            setConfirmed(false);
                          }}
                        >
                          {kinds[value]}
                        </Button>
                      ))}
                    </div>
                    <label className="block">
                      Report title
                      <Input
                        value={title}
                        maxLength={512}
                        autoComplete="off"
                        onChange={(e) => {
                          setTitle(e.target.value);
                          setConfirmed(false);
                        }}
                      />
                    </label>
                    <label className="block">
                      Report date
                      <Input
                        type="date"
                        value={date}
                        onChange={(e) => {
                          setDate(e.target.value);
                          setConfirmed(false);
                        }}
                      />
                    </label>
                    <label className="block">
                      Summary (optional)
                      <Textarea
                        autoComplete="off"
                        spellCheck={false}
                        value={summary}
                        maxLength={MED_DOCUMENT_MAX_TEXT}
                        onChange={(e) => {
                          setSummary(e.target.value);
                          setConfirmed(false);
                        }}
                      />
                    </label>
                  </>
                )}
                {kind === "lab_sheet" && (
                  <MedDocumentDrafts
                    rows={rows}
                    onChange={(next) => {
                      setRows(next);
                      setConfirmed(false);
                    }}
                  />
                )}
                {kind !== "lab_sheet" && rows.length > 0 && (
                  <p className="text-muted-foreground">
                    {rows.length} possible lab results. Only Lab reports can include draft results.
                  </p>
                )}
                {destination === undefined ? (
                  <DestinationPicker
                    patient={patient}
                    choose={(choice) => {
                      setDestination(choice);
                      setConfirmed(false);
                    }}
                  />
                ) : (
                  <div className="space-y-2 border-t pt-3">
                    <p className="font-medium wrap-anywhere">{target}</p>
                    {!existing && (
                      <Button
                        size="sm-touch"
                        variant="outline"
                        onClick={() => {
                          setDestination(undefined);
                          setConfirmed(false);
                        }}
                      >
                        Change destination
                      </Button>
                    )}
                    <label className="flex min-h-11 items-center gap-2 wrap-anywhere">
                      <Checkbox
                        disabled={!canFile}
                        checked={confirmed}
                        onCheckedChange={setConfirmed}
                      />
                      <span>
                        I confirm{" "}
                        {destination
                          ? "the patient identity and"
                          : "this unassigned destination and"}{" "}
                        the reviewed report
                        {kind === "lab_sheet" ? ` · ${labs.length} draft results` : ""}.
                      </span>
                    </label>
                    {incomplete && (
                      <p role="alert">
                        Check the selected test names, results, precision and collection dates.
                      </p>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </DialogPanel>
      {problem && (
        <p className="px-6 pb-3 text-sm wrap-anywhere text-error-foreground" role="alert">
          {problem}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={back}>
          {existing ? "Back to original" : "Change files"}
        </Button>
        {!duplicate && !extractionOnly && (
          <Button disabled={!canFile || !confirmed || busy} onClick={submit}>
            {busy ? "Saving…" : existing ? "Add drafts" : "Save report"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
