/**
 * T3 Med: the patient surfaces of the right panel: Summary, Labs, Plan and Timeline of the
 * patient the open thread is linked to. Every lab number is shown as the store has it: no unit
 * is converted and no change is worked out here. Labs and Plan carry the doctor's row actions.
 */
import { useAtom, useAtomSet } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MedLab, MedPatientRecord, MedPlan } from "@t3tools/contracts/med";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, type Ref, useRef, useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { useRightPanelStore } from "../rightPanelStore";
import { questionWaits } from "./medChangeLogic";
import {
  patientRecordAtom,
  selectedLabTestAtom,
  useMedMayChange,
  useMedQuery,
  useThreadPatientState,
  useToday,
} from "./medData";
import { LabRevisions, LabRowActions } from "./MedLabActions";
import { MedLabChart } from "./MedLabChart";
import { MedLink } from "./MedLink";
import { draftsLabel, formatDay } from "./medLogic";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import {
  changeLabel,
  draftCounts,
  groupLabTests,
  labSeries,
  type LabTestGroup,
  patientTimeline,
  plansForPanel,
  summaryPrior,
  type TimelineEntry,
  valueLabel,
} from "./medPanelLogic";
import { PlanRowActions } from "./MedPlanActions";
import { MedPlanRow } from "./MedPlanRow";
import { MedRemoved } from "./MedRemoved";
import type { MedSurface } from "./medSurfaces";
import { PatientFacts } from "./PatientHomePage";

const SUMMARY_PLAN_LIMIT = 3;
const PICKER_LIMIT = 50;
const REMOVED_LABS = ["labs"] as const;
const REMOVED_PLANS = ["plans"] as const;
const PANEL_TABLE = "@max-[24rem]:[&_th]:whitespace-normal @max-[24rem]:[&_td]:whitespace-normal";

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K) {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function Shell({ children }: { readonly children: ReactNode }) {
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-2 py-4">{children}</div>
    </div>
  );
}

function Section({
  title,
  aside,
  nested = false,
  menus = false,
  children,
}: {
  readonly title: string;
  readonly aside?: ReactNode;
  /** The rows end with a menu of actions, so the heading's right column stops before it. */
  readonly menus?: boolean;
  /** Under a group's own heading, so one level further down. */
  readonly nested?: boolean;
  readonly children: ReactNode;
}) {
  const Heading = nested ? "h4" : "h3";
  return (
    <section className="flex flex-col gap-1.5">
      <MedPage.Lead ends={menus ? "menu" : "chevron"}>
        <Heading className="m-0 font-medium text-xs wrap-anywhere">{title}</Heading>
        {aside === undefined ? null : <span className="tabular-nums">{aside}</span>}
      </MedPage.Lead>
      {children}
    </section>
  );
}

/**
 * Whose record this is, at the top of every patient surface: a tab can stay open while the
 * doctor reads another chat, so the name and URN are never left to memory.
 */
function PatientHeading({
  patient,
  today,
  children,
}: {
  readonly patient: MedPatientRecord["patient"];
  readonly today: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 px-2.5">
      <h2 className="m-0 font-semibold text-lg tracking-tight wrap-anywhere">
        <MedLink to="/patients/$patientId" params={{ patientId: patient.id }}>
          {patient.name}
        </MedLink>
      </h2>
      <PatientFacts patient={patient} today={today} />
      {children}
    </div>
  );
}

/** Table text that is not the result itself: headings, dates, reference ranges. */
function Quiet({ children }: { readonly children: ReactNode }) {
  return <span className="text-muted-foreground tabular-nums">{children}</span>;
}

const FLAG = {
  high: { label: "High", variant: "warning" },
  low: { label: "Low", variant: "info" },
  normal: { label: "Normal", variant: "outline" },
} as const;

function FlagBadge({ flag }: { readonly flag: MedLab["flag"] }) {
  return flag === null ? null : (
    <Badge variant={FLAG[flag].variant} size="sm">
      {FLAG[flag].label}
    </Badge>
  );
}

function StatusCell({ status }: { readonly status: MedLab["status"] }) {
  return status === "draft" ? (
    <Badge variant="outline" size="sm">
      Draft
    </Badge>
  ) : (
    <Quiet>Verified</Quiet>
  );
}

function Specimen({ lab }: { readonly lab: MedLab }) {
  return lab.drawRef?.trim() ? (
    <span className="block max-w-40 text-xs whitespace-normal wrap-anywhere text-muted-foreground">
      Specimen · <bdi>{lab.drawRef}</bdi>
    </span>
  ) : null;
}

/** A date can contain several specimens. None of them is known to be the last draw. */
function LatestResults({
  tests,
  today,
  opens,
  searchRef,
  onOpenTest,
}: {
  readonly tests: ReadonlyArray<LabTestGroup>;
  readonly today: string;
  /** What choosing a test does, for a reader who cannot see where it leads. */
  readonly opens: string;
  readonly searchRef?: Ref<HTMLInputElement>;
  readonly onOpenTest: (labTestId: string) => void;
}) {
  const [search, setSearch] = useState("");
  const term = tests.length > PICKER_LIMIT ? search.trim().toLowerCase() : "";
  const rows = tests.flatMap((test) => {
    if (term && !test.name.toLowerCase().includes(term)) return [];
    const previous = test.results.findLastIndex(
      (result) => result.collected !== test.latest.collected,
    );
    const draws = test.results.slice(previous + 1);
    return draws.map((latest) => ({ test, latest, sameDay: draws.length > 1 }));
  });
  return (
    <div className="@container flex min-w-0 flex-col gap-2 px-0.5">
      {tests.length > PICKER_LIMIT ? (
        <Input
          ref={searchRef}
          type="search"
          aria-label="Search tests"
          placeholder="Search tests"
          autoComplete="off"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      ) : null}
      {rows.length === 0 ? (
        <MedPage.Note>No matching tests.</MedPage.Note>
      ) : (
        <MedPagedList key={term} items={rows} label="latest results">
          {(visible) => (
            <Table className={PANEL_TABLE} aria-label="Latest result of every test">
              <TableHeader>
                <TableRow>
                  <TableHead className="h-8">
                    <Quiet>Test</Quiet>
                  </TableHead>
                  <TableHead className="h-8">
                    <Quiet>Result</Quiet>
                  </TableHead>
                  <TableHead className="hidden h-8 @[24rem]:table-cell">
                    <Quiet>Flag</Quiet>
                  </TableHead>
                  <TableHead className="h-8 text-right">
                    <Quiet>Collected</Quiet>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map(({ test: { labTestId, name, results }, latest, sameDay }) => {
                  const confirmed = sameDay ? undefined : summaryPrior(results);
                  return (
                    <TableRow key={latest.id}>
                      <TableCell className="whitespace-normal">
                        <button
                          type="button"
                          aria-label={`${name}: ${opens}${latest.drawRef ? " · Specimen " + latest.drawRef : ""}`}
                          onClick={() => onOpenTest(labTestId)}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-left font-medium outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
                        >
                          {name}
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        </button>
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex flex-wrap items-center gap-1.5 tabular-nums">
                          {valueLabel(latest)}
                          <span className="contents @[24rem]:hidden">
                            <FlagBadge flag={latest.flag} />
                          </span>
                          {latest.status === "draft" ? (
                            <Badge variant="outline" size="sm">
                              Draft
                            </Badge>
                          ) : null}
                        </span>
                        <Specimen lab={latest} />
                        {sameDay ? (
                          <span className="block text-xs whitespace-normal text-muted-foreground">
                            Same day · order unknown
                          </span>
                        ) : null}
                        {confirmed ? (
                          <div className="whitespace-normal text-muted-foreground text-xs tabular-nums">
                            {latest.status === "draft" ? "Last verified" : "Previous verified"} ·{" "}
                            {valueLabel(confirmed)} · {formatDay(confirmed.collected, today)}
                            <Specimen lab={confirmed} />
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="hidden @[24rem]:table-cell">
                        <FlagBadge flag={latest.flag} />
                      </TableCell>
                      <TableCell className="text-right">
                        <Quiet>{formatDay(latest.collected, today)}</Quiet>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </MedPagedList>
      )}
    </div>
  );
}

function Summary({
  record,
  today,
  threadRef,
}: {
  readonly record: MedPatientRecord;
  readonly today: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const { patient } = record;
  const counts = draftCounts(record);
  const drafts = draftsLabel(counts.labs, counts.plans);
  const open = plansForPanel(record.plans).open;
  const plans = open.slice(0, SUMMARY_PLAN_LIMIT);
  const tests = groupLabTests(record.labs);
  const selectTest = useAtomSet(selectedLabTestAtom(patient.id));
  return (
    <>
      <PatientHeading patient={patient} today={today}>
        {drafts === null ? null : (
          <p className="m-0 text-muted-foreground text-sm">{drafts} to check.</p>
        )}
      </PatientHeading>
      <Section title="Diagnoses">
        {patient.diagnoses.trim() === "" ? (
          <MedPage.Note>None recorded.</MedPage.Note>
        ) : (
          <p className="m-0 whitespace-pre-line break-words px-2.5 text-sm">{patient.diagnoses}</p>
        )}
      </Section>
      <Section title="Next plans" aside={plans.length === 0 ? undefined : "Due"}>
        {plans.length === 0 ? (
          <MedPage.Note>No plans ahead.</MedPage.Note>
        ) : (
          <>
            <MedPage.List aria-label="Next plans">
              {plans.map((plan) => (
                <MedPlanRow key={plan.id} plan={plan} today={today} />
              ))}
            </MedPage.List>
            {open.length > plans.length ? (
              <MedPage.Note className="text-xs">
                {open.length - plans.length} more in Plan.
              </MedPage.Note>
            ) : null}
          </>
        )}
      </Section>
      <Section title="Latest results">
        {tests.length === 0 ? (
          <MedPage.Note>No lab results filed yet.</MedPage.Note>
        ) : (
          <LatestResults
            tests={tests}
            today={today}
            opens="open in Labs"
            onOpenTest={(labTestId) => {
              selectTest(labTestId);
              useRightPanelStore.getState().open(threadRef, "med-labs");
            }}
          />
        )}
      </Section>
    </>
  );
}

/** Every result of one test, newest first, with the store's comparison to the baseline. */
function TestResults({ test, today }: { readonly test: LabTestGroup; readonly today: string }) {
  // Reverse days only. A specimen identifier never supplies a collection time.
  const days = groupBy(test.results, (result) => result.collected);
  const rows = Array.from(days.values()).reverse().flat();
  return (
    <div className="@container flex min-w-0 flex-col gap-2 px-0.5">
      <MedPagedList items={rows} label="lab results">
        {(visible) => (
          <Table className={PANEL_TABLE} aria-label={`Results of ${test.name}`}>
            <TableHeader>
              <TableRow>
                <TableHead className="h-8">
                  <Quiet>Collected</Quiet>
                </TableHead>
                <TableHead className="h-8">
                  <Quiet>Result</Quiet>
                </TableHead>
                <TableHead className="hidden h-8 @md:table-cell">
                  <Quiet>Reference</Quiet>
                </TableHead>
                <TableHead className="hidden h-8 @[24rem]:table-cell">
                  <Quiet>Flag</Quiet>
                </TableHead>
                <TableHead className="h-8">
                  <Quiet>From baseline</Quiet>
                </TableHead>
                <TableHead className="hidden h-8 @md:table-cell">
                  <Quiet>Status</Quiet>
                </TableHead>
                <TableHead className="h-8 w-8">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((result) => (
                <TableRow key={result.id}>
                  <TableCell>
                    <Quiet>{formatDay(result.collected, today)}</Quiet>
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-col gap-0.5">
                      <span className="font-medium tabular-nums">{valueLabel(result)}</span>
                      <Specimen lab={result} />
                      <span className="flex flex-wrap items-center gap-1.5 @md:hidden">
                        {result.referenceRange === "" ? null : (
                          <Quiet>Ref. {result.referenceRange}</Quiet>
                        )}
                        <span className="contents @[24rem]:hidden">
                          <FlagBadge flag={result.flag} />
                        </span>
                        <StatusCell status={result.status} />
                      </span>
                      <LabRevisions lab={result} today={today} />
                    </span>
                  </TableCell>
                  <TableCell className="hidden @md:table-cell">
                    <Quiet>{result.referenceRange}</Quiet>
                  </TableCell>
                  <TableCell className="hidden @[24rem]:table-cell">
                    <FlagBadge flag={result.flag} />
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <span className="tabular-nums">
                      {(days.get(result.collected)?.length ?? 0) > 1 && result.status === "verified"
                        ? "Same day · order unknown"
                        : changeLabel(result)}
                    </span>
                  </TableCell>
                  <TableCell className="hidden @md:table-cell">
                    <StatusCell status={result.status} />
                  </TableCell>
                  <TableCell className="w-8">
                    <LabRowActions lab={result} today={today} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </MedPagedList>
    </div>
  );
}

// Keep the series used to choose the default so that long histories are processed once.
function chartSelection(tests: readonly LabTestGroup[], selected: string | null) {
  const chosen = tests.find((test) => test.labTestId === selected);
  if (chosen) return { test: chosen, series: labSeries(chosen.results) };
  let first;
  for (const test of tests) {
    const series = labSeries(test.results);
    if (series && series.points.length > 1) return { test, series };
    first ??= { test, series };
  }
  return first;
}

function Labs({ record, today }: { readonly record: MedPatientRecord; readonly today: string }) {
  const tests = groupLabTests(record.labs);
  const [selected, setSelected] = useAtom(selectedLabTestAtom(record.patient.id));
  const chartRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const selection = chartSelection(tests, selected);
  if (!selection) {
    return (
      <>
        <PatientHeading patient={record.patient} today={today} />
        <MedPage.Note>
          No lab results are filed for {record.patient.name} yet. Paste a lab sheet into the chat to
          file them.
        </MedPage.Note>
        <MedRemoved patientId={record.patient.id} kinds={REMOVED_LABS} />
      </>
    );
  }
  const { test, series } = selection;
  return (
    <>
      <PatientHeading patient={record.patient} today={today} />
      <div ref={chartRef} tabIndex={-1} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 px-2.5">
          {tests.length > PICKER_LIMIT ? (
            <>
              <span className="mr-auto text-sm wrap-anywhere">
                {series === null ? test.name : `${test.name}, ${series.unit}`}
              </span>
              <Button variant="outline" size="sm-touch" onClick={() => searchRef.current?.focus()}>
                Choose test
              </Button>
            </>
          ) : (
            <Select value={test.labTestId} onValueChange={(value) => setSelected(String(value))}>
              <SelectTrigger size="sm" aria-label="Test">
                <SelectValue>
                  {series === null ? test.name : `${test.name}, ${series.unit}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {tests.map((entry) => (
                  <SelectItem key={entry.labTestId} hideIndicator value={entry.labTestId}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
        </div>
        {series === null ? (
          <MedPage.Note>
            No reliable trend for {test.name}. Check the numeric results and collection dates below.
          </MedPage.Note>
        ) : (
          <MedLabChart name={test.name} series={series} />
        )}
      </div>
      <Section title={`Results of ${test.name}`}>
        <TestResults key={test.labTestId} test={test} today={today} />
      </Section>
      <Section title="Latest result of every test">
        <LatestResults
          tests={tests}
          today={today}
          opens="show its results"
          searchRef={searchRef}
          onOpenTest={(labTestId) => {
            setSelected(labTestId);
            // The chart is above this table: bring what the choice changed into view.
            chartRef.current?.focus({ preventScroll: true });
            chartRef.current?.scrollIntoView({ block: "nearest" });
          }}
        />
      </Section>
      <MedRemoved patientId={record.patient.id} kinds={REMOVED_LABS} />
    </>
  );
}

function Plans({ record, today }: { readonly record: MedPatientRecord; readonly today: string }) {
  const { open, closed } = plansForPanel(record.plans);
  const mayChange = useMedMayChange();
  const list = (items: readonly MedPlan[], name: string, label: string) => (
    <MedPagedList key={record.patient.id} items={items} label={label}>
      {(visible) => (
        <MedPage.List aria-label={name}>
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
  );
  if (record.plans.length === 0) {
    return (
      <>
        <PatientHeading patient={record.patient} today={today} />
        <MedPage.Note>
          No plans are filed for {record.patient.name} yet. Tell the chat what to do and by when.
        </MedPage.Note>
        <MedRemoved patientId={record.patient.id} kinds={REMOVED_PLANS} />
      </>
    );
  }
  return (
    <>
      <PatientHeading patient={record.patient} today={today} />
      <Section title="Open" aside="Due" menus={mayChange}>
        {open.length === 0 ? (
          <MedPage.Note>Nothing is open.</MedPage.Note>
        ) : (
          list(open, "Open plans", "open plans")
        )}
      </Section>
      {closed.length === 0 ? null : (
        <Section title="Done or cancelled" aside="Due" menus={mayChange}>
          {list(closed, "Done or cancelled plans", "closed plans")}
        </Section>
      )}
      <MedRemoved patientId={record.patient.id} kinds={REMOVED_PLANS} />
    </>
  );
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** One collected day's results, each on its own line with what marks it out. */
function LabBatchRow({
  labs,
  total,
}: {
  readonly labs: ReadonlyArray<MedLab>;
  readonly total: number;
}) {
  const drafts = labs.filter((result) => result.status === "draft").length;
  return (
    <MedPage.Row className="items-start">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <MedPage.Primary className="whitespace-normal">
          {labs.length === total
            ? counted(total, "lab result")
            : `${labs.length} of ${total} lab results on this page`}
          {drafts === 0
            ? ""
            : drafts === labs.length
              ? labs.length === 1
                ? ", a draft"
                : ", all drafts"
              : `, ${counted(drafts, "draft")}`}
        </MedPage.Primary>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {labs.map((result) => (
            <li
              key={result.id}
              className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs"
            >
              <span className="min-w-0 break-words tabular-nums">
                {result.testName} {valueLabel(result)}
              </span>
              <Specimen lab={result} />
              {result.flag === "normal" ? null : <FlagBadge flag={result.flag} />}
              {result.status === "draft" ? <StatusCell status="draft" /> : null}
            </li>
          ))}
        </ul>
      </span>
    </MedPage.Row>
  );
}

type HistoryLine = { readonly entry: TimelineEntry; readonly index: number };

function historyDays(lines: readonly HistoryLine[]) {
  return Array.from(
    groupBy(lines, ({ entry }) => entry.day),
    ([day, rows]) => ({
      day,
      groups: Array.from(
        groupBy(rows, ({ entry }) => entry),
        ([entry, group]) => ({
          entry,
          start: group[0]!.index,
          count: group.length,
        }),
      ),
    }),
  );
}

function HistoryRow({
  entry,
  today,
  start,
  count,
}: {
  readonly entry: TimelineEntry;
  readonly today: string;
  readonly start: number;
  readonly count: number;
}) {
  if (entry.kind === "labs")
    return <LabBatchRow labs={entry.labs.slice(start, start + count)} total={entry.labs.length} />;
  if (entry.kind === "plan") {
    return <MedPlanRow plan={entry.plan} today={today} showStatus showDue={false} />;
  }
  return (
    <MedPage.ThreadRow threadId={entry.note.threadId}>
      <span className="flex min-w-0 flex-1 flex-col">
        <MedPage.Primary>{entry.note.title}</MedPage.Primary>
        {entry.note.summary.trim() === "" ? null : (
          <MedPage.Detail>{entry.note.summary}</MedPage.Detail>
        )}
      </span>
      {!questionWaits(entry.note) ? null : (
        <Badge variant="info" size="sm">
          Needs you
        </Badge>
      )}
    </MedPage.ThreadRow>
  );
}

const historyKey = (entry: TimelineEntry) =>
  entry.kind === "labs"
    ? "labs"
    : entry.kind === "plan"
      ? `plan:${entry.plan.id}`
      : `note:${entry.note.id}`;

function GroupHeading({ children }: { readonly children: string }) {
  return <h3 className="m-0 px-2.5 font-semibold text-sm">{children}</h3>;
}

function Timeline({
  record,
  today,
}: {
  readonly record: MedPatientRecord;
  readonly today: string;
}) {
  const { comingUp, history } = patientTimeline(record);
  if (comingUp.length === 0 && history.length === 0) {
    return (
      <>
        <PatientHeading patient={record.patient} today={today} />
        <MedPage.Note>Nothing is filed for {record.patient.name} yet.</MedPage.Note>
      </>
    );
  }
  // Each draw counts towards the page limit, even in a large single-day batch.
  const lines = history.flatMap<HistoryLine>((entry) =>
    entry.kind === "labs"
      ? entry.labs.map((_, index) => ({ entry, index }))
      : [{ entry, index: 0 }],
  );
  return (
    <>
      <PatientHeading patient={record.patient} today={today} />
      <section className="flex flex-col gap-2">
        <GroupHeading>Coming up</GroupHeading>
        {comingUp.length === 0 ? (
          <MedPage.Note>No open plans.</MedPage.Note>
        ) : (
          <>
            <MedPage.Lead>
              <span>Open plans, soonest first</span>
              <span>Due</span>
            </MedPage.Lead>
            <MedPagedList key={record.patient.id} items={comingUp} label="upcoming plans">
              {(visible) => (
                <MedPage.List aria-label="Coming up">
                  {visible.map((plan) => (
                    <MedPlanRow key={plan.id} plan={plan} today={today} />
                  ))}
                </MedPage.List>
              )}
            </MedPagedList>
          </>
        )}
      </section>
      <section className="flex flex-col gap-3">
        <GroupHeading>History</GroupHeading>
        {lines.length === 0 ? (
          <MedPage.Note>Nothing has been filed yet.</MedPage.Note>
        ) : (
          <MedPagedList key={record.patient.id} items={lines} label="history entries">
            {(visible) =>
              historyDays(visible).map(({ day, groups }) => {
                const title = formatDay(day, today);
                return (
                  <Section key={day} nested title={title}>
                    <MedPage.List aria-label={title}>
                      {groups.map((group) => (
                        <HistoryRow key={historyKey(group.entry)} {...group} today={today} />
                      ))}
                    </MedPage.List>
                  </Section>
                );
              })
            }
          </MedPagedList>
        )}
      </section>
    </>
  );
}

function PatientSurface({
  kind,
  patientId,
  threadRef,
}: {
  readonly kind: MedSurface["kind"];
  readonly patientId: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const query = useMedQuery(patientRecordAtom(patientId));
  const today = useToday();
  return (
    <Shell>
      <MedPage.Query query={query}>
        {(record) => {
          if (record.patient.id !== patientId)
            return <MedPage.Note>Choose this patient again from Patients.</MedPage.Note>;
          switch (kind) {
            case "med-summary":
              return <Summary record={record} today={today} threadRef={threadRef} />;
            case "med-labs":
              return <Labs record={record} today={today} />;
            case "med-plan":
              return <Plans record={record} today={today} />;
            case "med-timeline":
              return <Timeline record={record} today={today} />;
          }
        }}
      </MedPage.Query>
    </Shell>
  );
}

/** What a patient surface's tab shows, for the thread the panel belongs to. */
export function MedSurfaceContent({
  surface,
  threadRef,
}: {
  readonly surface: MedSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const state = useThreadPatientState(threadRef.environmentId, threadRef.threadId);
  switch (state.kind) {
    case "loading":
      return (
        <Shell>
          <MedPage.Loading />
        </Shell>
      );
    case "failed":
      return (
        <Shell>
          <MedPage.Failed error={state.error} onRetry={state.retry} />
        </Shell>
      );
    case "none":
      return (
        <Shell>
          <MedPage.Note>
            No patient is linked to this chat yet. Review and confirm the patient in the chat
            header.
          </MedPage.Note>
        </Shell>
      );
    case "linked":
      return (
        <PatientSurface
          key={state.patient.id}
          kind={surface.kind}
          patientId={state.patient.id}
          threadRef={threadRef}
        />
      );
  }
}
