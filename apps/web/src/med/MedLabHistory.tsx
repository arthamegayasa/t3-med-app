/** A test's complete history is shown together, including drafts and repeated collections. */
import type { MedLab, MedPatientRecord } from "@t3tools/contracts/med";
import { ListFilterIcon, Maximize2Icon, Minimize2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { cn } from "../lib/utils";
import { useMedQuery } from "./medData";
import { LabRevisions, LabRowActions } from "./MedLabActions";
import { LabTestPicker, LabViewSettingsButton, labViewsAtom } from "./MedLabViews";
import { formatDay } from "./medLogic";
import { MedDocumentSourceButton } from "./MedDocumentIntake";
import { LabReviewFacts, SourceChat } from "./MedNoteActions";
import { MedPage } from "./MedPage";
import { useMedPages } from "./MedPagedList";
import {
  chartGeometry,
  changeLabel,
  describeSeries,
  filterLabHistory,
  labHistory,
  presetLabTestIds,
  valueLabel,
  type LabHistoryStatus,
  type LabSeries,
} from "./medPanelLogic";
import { MedRemoved } from "./MedRemoved";

type History = ReturnType<typeof labHistory>;
type LabRow = History["rows"][number];

function Trend({ series, name }: { readonly series: LabSeries | null; readonly name: string }) {
  if (!series || series.points.length < 2) return <span aria-label="No comparable trend">–</span>;
  const { points } = chartGeometry(series);
  // Keep every value on the line, with just the two endpoints on a dense sparkline.
  const dense = points.length > 20;
  const markers = dense ? [points[0]!, points.at(-1)!] : points;
  const label = describeSeries(
    name,
    series,
    dense ? "Inspect individual values in the date columns." : undefined,
  );
  return (
    <svg
      className="mx-auto h-8 w-20 text-primary"
      role="img"
      aria-label={label}
      viewBox="-6 -5 112 40"
    >
      <title>{label}</title>
      <polyline
        points={points.map((p) => [p.x, p.y * 0.3].join(",")).join(" ")}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
      {markers.map((p) => (
        <circle key={p.id} cx={p.x} cy={p.y * 0.3} r="3.5" fill="currentColor" />
      ))}
    </svg>
  );
}

const marker = (lab: MedLab) =>
  lab.flag === "high" ? "↑ High" : lab.flag === "low" ? "↓ Low" : null;

function Value({ lab }: { readonly lab: MedLab }) {
  const flag = marker(lab);
  return (
    <span className={flag ? "text-error-foreground" : undefined}>
      {valueLabel(lab)}
      {!lab.unit ? " · No unit" : ""}
      {flag ? ` · ${flag}` : null}
    </span>
  );
}

function Reading({
  lab,
  draw,
  onSelect,
}: {
  readonly lab: MedLab;
  readonly draw: string | null;
  readonly onSelect: (lab: MedLab) => void;
}) {
  const abnormal = marker(lab);
  const flag = abnormal ?? (lab.flag === "normal" ? "Normal" : "Flag not reported");
  const range = lab.referenceRange || "Not reported";
  const value = valueLabel(lab) + (lab.unit ? "" : " · No unit");
  return (
    <button
      type="button"
      onClick={() => onSelect(lab)}
      className={cn(
        "mx-auto block min-h-11 w-full max-w-52 cursor-pointer rounded-md px-2 py-1.5 font-medium wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        abnormal && "bg-error-surface text-error-foreground",
      )}
      aria-label={[
        lab.testAsWritten,
        formatDay(lab.collected, ""),
        draw,
        value,
        flag,
        lab.status,
        `Reference range ${range}`,
        lab.lab,
        lab.drawRef,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      {draw ? <span className="block text-xs font-normal">{draw}</span> : null}
      {lab.drawRef ? <span className="block text-xs">{lab.drawRef}</span> : null}
      <span className="block font-semibold">{value}</span>
      <span className={cn("block text-xs", !abnormal && "text-muted-foreground")}>{flag}</span>
      <span className="block text-xs font-normal text-muted-foreground">Ref. {range}</span>
      {lab.status === "draft" ? (
        <span className="block text-xs font-medium text-warning-foreground">Draft</span>
      ) : null}
      {lab.revisions.length ? <span className="block text-xs font-normal">Corrected</span> : null}
    </button>
  );
}

function Comparisons({ row }: { readonly row: LabRow }) {
  return (
    <>
      <td className="border-t border-l px-3 @max-[38rem]:w-1/3 @max-[38rem]:border-none @max-[38rem]:px-0">
        <Trend series={row.trend} name={row.name} />
      </td>
      <td className="min-w-32 border-t px-2 text-xs @max-[38rem]:w-1/2 @max-[38rem]:min-w-0 @max-[38rem]:border-none @max-[38rem]:pl-0 @max-[38rem]:text-left">
        <span className="hidden text-muted-foreground @max-[38rem]:block">Previous verified</span>
        {row.previous ? (
          <>
            <span className="block font-medium wrap-anywhere">
              <Value lab={row.previous} />
            </span>
            <span className="block text-muted-foreground">
              {formatDay(row.previous.collected, "")}
            </span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className="min-w-36 border-t px-2 text-xs @max-[38rem]:w-1/2 @max-[38rem]:min-w-0 @max-[38rem]:border-none @max-[38rem]:pr-0 @max-[38rem]:text-right">
        <span className="hidden text-muted-foreground @max-[38rem]:block">Change vs baseline</span>
        {row.change && row.baseline ? (
          <>
            <span className="block font-medium wrap-anywhere">{changeLabel(row.change)}</span>
            <span className="block text-muted-foreground">
              {formatDay(row.baseline.collected, "")} → {formatDay(row.change.collected, "")}
            </span>
          </>
        ) : (
          "–"
        )}
      </td>
    </>
  );
}

function LabTable({
  history,
  newest,
  onSelect,
  expanded,
}: {
  readonly history: History;
  readonly newest: string | undefined;
  readonly onSelect: (lab: MedLab) => void;
  readonly expanded: boolean;
}) {
  return (
    <div
      role="region"
      aria-label="Lab results, newest dates first"
      tabIndex={0}
      className={cn(
        "overflow-auto rounded-xl border @min-[38rem]:scroll-pt-16 @min-[38rem]:scroll-pl-40 @min-[38rem]:snap-x @min-[38rem]:snap-mandatory focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @max-[38rem]:max-h-none @max-[38rem]:rounded-none @max-[38rem]:border-none",
        expanded ? "max-h-[70dvh]" : "max-h-[58dvh]",
      )}
    >
      <table
        className="w-full border-separate border-spacing-0 text-center text-sm tabular-nums @max-[38rem]:block"
        aria-label="Lab history"
      >
        <thead className="text-xs text-muted-foreground @max-[38rem]:sr-only [&_th:not(:first-child)]:snap-start">
          <tr>
            <th
              scope="col"
              className="sticky top-0 left-0 z-30 border-r bg-card border-b px-4 py-3 text-left"
            >
              Test
            </th>
            {history.dates.map((day) => (
              <th
                scope="col"
                key={day}
                className={cn(
                  "sticky top-0 z-20 bg-card border-b px-3 py-3 whitespace-nowrap",
                  day === newest && "text-primary",
                )}
              >
                {formatDay(day, "")}
              </th>
            ))}
            <th scope="col" className="sticky top-0 z-20 bg-card border-b px-3 py-3">
              Trend<span className="block font-normal whitespace-nowrap">Old → New</span>
            </th>
            <th scope="col" className="sticky top-0 z-20 bg-card border-b px-3">
              Previous verified
            </th>
            <th scope="col" className="sticky top-0 z-20 bg-card border-b px-3">
              Change vs baseline
            </th>
          </tr>
        </thead>
        <tbody className="@max-[38rem]:block">
          {history.rows.map((row) => (
            <tr
              key={row.labTestId}
              className="hover:bg-muted/20 @max-[38rem]:flex @max-[38rem]:flex-wrap @max-[38rem]:items-center @max-[38rem]:gap-y-2 @max-[38rem]:border-t @max-[38rem]:py-3"
            >
              <th
                scope="row"
                className="sticky left-0 z-10 min-w-40 max-w-40 border-t border-r bg-background px-4 py-2 text-left font-semibold wrap-anywhere @max-[38rem]:static @max-[38rem]:w-2/3 @max-[38rem]:max-w-none @max-[38rem]:min-w-0 @max-[38rem]:border-none @max-[38rem]:p-0"
              >
                {row.name}
                {row.latestVerified.length ? (
                  <span className="hidden font-normal @max-[38rem]:block" aria-hidden>
                    <span className="block text-xs text-muted-foreground">
                      Latest verified · {formatDay(row.latestVerified[0]!.collected, "")}
                    </span>
                    {row.latestVerified.length > 4 ? (
                      <span className="block">
                        {row.latestVerified.length} verified draws on this date
                      </span>
                    ) : (
                      row.latestVerified.map((lab) => (
                        <span className="block font-medium" key={lab.id}>
                          {lab.drawRef ? (
                            <span className="block text-muted-foreground">{lab.drawRef}</span>
                          ) : null}
                          <Value lab={lab} />
                        </span>
                      ))
                    )}
                  </span>
                ) : (
                  <span className="block text-xs font-normal text-warning-foreground">
                    Draft only
                  </span>
                )}
              </th>
              {history.dates.map((day) => {
                const readings = row.byDate.get(day);
                return (
                  <td
                    key={day}
                    className={cn(
                      "min-w-32 border-t p-1 @max-[38rem]:order-last @max-[38rem]:w-1/2 @max-[38rem]:min-w-0 @max-[38rem]:self-stretch @max-[38rem]:border-none @max-[38rem]:bg-muted/40",
                      day === newest && "bg-primary/5",
                      !readings && "@max-[38rem]:hidden",
                    )}
                  >
                    <span className="hidden text-xs text-muted-foreground @max-[38rem]:block">
                      {formatDay(day, "")}
                    </span>
                    {readings ? (
                      <div className="flex flex-col gap-1">
                        {readings.map((lab, i) => (
                          <Reading
                            key={lab.id}
                            lab={lab}
                            onSelect={onSelect}
                            draw={
                              readings.length > 1 ? `Result ${i + 1} of ${readings.length}` : null
                            }
                          />
                        ))}
                      </div>
                    ) : (
                      <span aria-label="No result" className="text-muted-foreground">
                        –
                      </span>
                    )}
                  </td>
                );
              })}
              <Comparisons row={row} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ResultDetails({
  record,
  selected,
  today,
  close,
}: {
  readonly record: MedPatientRecord;
  readonly selected: MedLab;
  readonly today: string;
  readonly close: () => void;
}) {
  const source = record.notes.find((note) => note.id === selected.noteId);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {selected.testName} · {formatDay(selected.collected, "")}
          </DialogTitle>
          <DialogDescription>
            {record.patient.name} · {record.patient.urn ? "URN " + record.patient.urn : "No URN"}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex items-center gap-3">
            <div className="mr-auto min-w-0 wrap-anywhere">
              <h4 className="font-semibold">
                <Value lab={selected} />
              </h4>
              <p className="text-sm text-muted-foreground">
                {selected.status === "draft"
                  ? "Draft · Check the original before verifying."
                  : "Verified"}
                {!selected.referenceRange ? " · Reference range unavailable" : ""}
              </p>
            </div>
            <LabRowActions lab={selected} today={today} />
          </div>
          <LabReviewFacts lab={selected} />
          <div className="space-y-1 text-sm wrap-anywhere">
            <h4 className="font-medium">
              {source
                ? `Source · ${source.title || "Untitled note"} · ${formatDay(source.date, "")}`
                : "Source unavailable"}
            </h4>
            {source?.summary ? (
              <p className="whitespace-pre-line text-muted-foreground">{source.summary}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <SourceChat threadId={source?.threadId ?? null} />
              {source ? <MedDocumentSourceButton note={source} patient={record.patient} /> : null}
            </div>
          </div>
          <LabRevisions lab={selected} today={today} />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Done
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const statuses = [
  { value: "all", label: "Any status" },
  { value: "abnormal", label: "High or low" },
  { value: "high", label: "High" },
  { value: "low", label: "Low" },
  { value: "normal", label: "Normal" },
  { value: "unspecified", label: "Flag not reported" },
  { value: "verified", label: "Verified" },
  { value: "draft", label: "Draft" },
] as const;

type Filter = {
  readonly id: string;
  readonly status: LabHistoryStatus;
  readonly search: string;
  readonly manual?: ReadonlyArray<string>;
};
const defaultFilter = (id: string): Filter =>
  id === "abnormal"
    ? { id: "all", status: "abnormal", search: "" }
    : { id, status: "all", search: "" };

function ManualSelection({
  rows,
  shown,
  onClose,
  onChange,
}: {
  readonly rows: History["rows"];
  readonly shown: History["rows"];
  readonly onClose: () => void;
  readonly onChange: (filter: Filter) => void;
}) {
  const [ids, setIds] = useState<ReadonlyArray<string>>(() => shown.map((row) => row.labTestId));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Filter tests</DialogTitle>
          <DialogDescription>Choose the tests to show for this patient.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <LabTestPicker
            choices={rows.map((row) => ({ id: row.labTestId, name: row.name }))}
            selected={ids}
            onChange={setIds}
          />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!ids.length}
            onClick={() => {
              onChange(
                ids.length === rows.length
                  ? defaultFilter("all")
                  : { ...defaultFilter("manual"), manual: ids },
              );
              onClose();
            }}
          >
            Apply filter
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function LabHistory({
  record,
  today,
}: {
  readonly record: MedPatientRecord;
  readonly today: string;
}) {
  const query = useMedQuery(labViewsAtom);
  const [filter, updateFilter] = useState<Filter | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [selectedId, select] = useState<string | null>(null);
  const history = labHistory(record.labs);
  const presets = query.data?.views.presets ?? [];
  const current = filter ?? defaultFilter(query.data?.views.defaultId ?? "all");
  const active = presets.find((preset) => preset.id === current.id);
  const labTestIds = active
    ? presetLabTestIds(history.rows, query.data?.catalogue ?? [], active.testIds)
    : current.manual;
  const shown = filterLabHistory(history, { ...current, labTestIds });
  // Page only the display. Keep one day's draws together and compare the full history.
  const page = useMedPages(shown.rows, "tests", 20);
  const pageDays = new Set(page.visible.flatMap((row) => [...row.byDate.keys()]));
  const dates = shown.dates.filter((day) => pageDays.has(day));
  const calendar = useMedPages(dates, "collection dates", 20, page.visible[0]?.labTestId);
  function setFilter(next: Filter) {
    page.reset();
    calendar.reset();
    updateFilter(next);
  }
  const drafts = shown.rows.reduce(
    (sum, row) => sum + row.results.filter((lab) => lab.status === "draft").length,
    0,
  );
  const selected = record.labs.find((lab) => lab.id === selectedId);
  if (selectedId !== null && !selected) select(null);
  const normalView = labTestIds === undefined && !current.search.trim();
  const body = (
    <section className="@container flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!expanded ? <h3 className="text-xl font-semibold tracking-tight">Lab history</h3> : null}
        <span className="mr-auto text-xs text-muted-foreground" role="status">
          {shown.rows.length} of {history.rows.length} tests · {shown.dates.length} dates · {drafts}{" "}
          {drafts === 1 ? "draft" : "drafts"}
        </span>
        <LabViewSettingsButton />
        <Button variant="outline" size="sm" onClick={() => setExpanded(!expanded)}>
          {expanded ? <Minimize2Icon aria-hidden /> : <Maximize2Icon aria-hidden />}
          {expanded ? "Exit full screen" : "Full screen"}
        </Button>
      </div>
      {query.error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
        >
          {query.data
            ? "Presets may be out of date."
            : "Could not load presets. Manual filters are available."}
          <Button size="sm" variant="outline" onClick={query.refresh}>
            Try again
          </Button>
        </div>
      ) : !query.data ? (
        <span role="status" className="text-sm text-muted-foreground">
          Loading presets…
        </span>
      ) : null}
      {history.rows.length > 0 ? (
        <>
          <div role="group" aria-label="Lab views" className="flex flex-wrap items-center gap-2">
            {[
              { id: "all", name: "All Labs", pressed: normalView && current.status === "all" },
              {
                id: "abnormal",
                name: "Abnormal Results",
                pressed: normalView && current.status === "abnormal",
              },
              ...presets
                .filter((entry) => entry.id === "lipids" || entry.id === "vascular")
                .map(({ id, name }) => ({ id, name, pressed: current.id === id })),
            ].map(({ id, name, pressed }) => (
              <Button
                key={id}
                size="sm"
                variant={pressed ? "default" : "outline"}
                aria-pressed={pressed}
                onClick={() => setFilter(defaultFilter(id))}
              >
                <span className="max-w-[12rem] truncate">{name}</span>
              </Button>
            ))}
            {presets.length ? (
              <div className="w-52 max-w-full">
                <Select
                  value={active?.id ?? null}
                  items={presets.map(({ id, name }) => ({ value: id, label: name }))}
                  onValueChange={(id) => {
                    if (id) setFilter(defaultFilter(id));
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Lab preset">
                    <SelectValue placeholder="Choose preset" />
                  </SelectTrigger>
                  <SelectPopup>
                    {presets.map(({ id, name }) => (
                      <SelectItem key={id} value={id}>
                        <span className="wrap-anywhere">{name}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <Button
              size="sm"
              variant={current.manual ? "default" : "outline"}
              aria-pressed={!!current.manual}
              onClick={() => setManualOpen(true)}
            >
              <ListFilterIcon aria-hidden />
              {current.manual ? `Filter tests · ${current.manual.length}` : "Filter tests"}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-44 max-w-full">
              <Select<LabHistoryStatus>
                value={current.status}
                items={statuses}
                onValueChange={(value) => {
                  if (value) setFilter({ ...current, status: value });
                }}
              >
                <SelectTrigger size="sm" aria-label="Result status">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {statuses.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="min-w-36 flex-1">
              <Input
                size="sm"
                type="search"
                aria-label="Search lab history"
                placeholder="Search tests by name"
                value={current.search}
                autoComplete="off"
                onChange={(event) => setFilter({ ...current, search: event.target.value })}
              />
            </div>
            {current.status !== "all" ? (
              <span className="text-xs text-muted-foreground">
                Full histories for tests with at least one matching result.
              </span>
            ) : null}
          </div>
        </>
      ) : null}
      {!history.rows.length ? (
        <MedPage.Note>No lab results for this patient.</MedPage.Note>
      ) : !shown.rows.length ? (
        <div className="flex flex-wrap items-center gap-2 py-3">
          <MedPage.Note>No tests match this view.</MedPage.Note>
          <Button variant="outline" size="sm" onClick={() => setFilter(defaultFilter("all"))}>
            Show all labs
          </Button>
        </div>
      ) : (
        <>
          {page.before}
          {calendar.before}
          {calendar.before ? (
            <p className="text-xs text-muted-foreground">
              Showing {formatDay(calendar.visible[0]!, "")} to{" "}
              {formatDay(calendar.visible.at(-1)!, "")}, newest first. Trends and comparisons use
              all dates.
            </p>
          ) : null}
          <LabTable
            key={JSON.stringify([page.visible[0]?.labTestId, calendar.visible[0]])}
            history={{ rows: page.visible, dates: calendar.visible }}
            newest={dates[0]}
            onSelect={(lab) => select(lab.id)}
            expanded={expanded}
          />
          {calendar.after}
          {page.after}
          <p className="text-xs leading-relaxed text-muted-foreground">
            ↑ High · ↓ Low. Flags and ranges come from each report. Select a result to review its
            source. Trends run oldest to newest and use comparable verified values only.
          </p>
        </>
      )}
      <MedRemoved patientId={record.patient.id} kinds={["labs"]} />
      {selected ? (
        <ResultDetails
          record={record}
          selected={selected}
          today={today}
          close={() => select(null)}
        />
      ) : null}
      {manualOpen ? (
        <ManualSelection
          rows={history.rows}
          shown={shown.rows}
          onClose={() => setManualOpen(false)}
          onChange={setFilter}
        />
      ) : null}
    </section>
  );
  if (!expanded) return body;
  return (
    <Dialog open onOpenChange={setExpanded}>
      <DialogPopup
        className="h-full max-w-none"
        bottomStickOnMobile={false}
        showCloseButton={false}
      >
        <div data-med-sheet="" className="min-h-0 flex-1 overflow-y-auto bg-background p-4 sm:p-6">
          <DialogTitle>Lab history · {record.patient.name}</DialogTitle>
          <DialogDescription>
            {record.patient.urn ? `URN ${record.patient.urn}` : "No URN"}
          </DialogDescription>
          {body}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
