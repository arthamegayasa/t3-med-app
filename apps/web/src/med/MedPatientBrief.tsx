/** T3 Med: the verified history stays separate from drafts, including in a new discussion. */
import type { MedPatientHome, MedVerifiedLab } from "@t3tools/contracts/med";
import { MessageSquareTextIcon, PaperclipIcon, SquarePenIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { resolveDefaultProjectRef, useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useProjects } from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import {
  briefPurposes,
  type BriefPurpose,
  type CaseFact,
  caseFacts,
  collectionInScope,
  discussionPrompt,
  intakePrompt,
  verifiedResults,
} from "./medBrief";
import { useMedEnvironmentId, useToday } from "./medData";
import { MedLink } from "./MedLink";
import { formatDay, newChatPrompt, withSelection } from "./medLogic";
import { valueLabel } from "./medPanelLogic";

function Reading({
  lab,
  today,
  threadId,
}: {
  readonly lab: MedVerifiedLab;
  readonly today: string;
  readonly threadId: string | null;
}) {
  const environmentId = useMedEnvironmentId();
  const date = formatDay(lab.collected, today);
  return (
    <div className="flex flex-col items-start gap-0.5 break-words whitespace-normal tabular-nums">
      <span>{valueLabel(lab)}</span>
      {lab.drawRef ? <span className="text-xs wrap-anywhere">Draw · {lab.drawRef}</span> : null}
      <span className="text-muted-foreground text-xs">
        {environmentId && threadId ? (
          <MedLink
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId }}
            aria-label={`Open source chat for ${lab.testName} on ${date}`}
            className="underline decoration-muted-foreground/50 underline-offset-2"
          >
            {date}
          </MedLink>
        ) : (
          date
        )}
        {` · ${lab.flag ?? "flag unknown"}`}
      </span>
    </div>
  );
}

export function VerifiedResults({
  home,
  today,
}: {
  readonly home: MedPatientHome;
  readonly today: string;
}) {
  const pairs = verifiedResults(home, today);
  const omitted = home.verifiedLabs.some(
    (lab) =>
      lab.patientId === home.patient.id &&
      lab.status === "verified" &&
      !collectionInScope(lab, today),
  );
  if (pairs.length === 0 && !omitted) return null;
  const linked = new Set(home.threads.map((thread) => thread.threadId));
  const threads = new Map(home.notes.map((note) => [note.id, note.threadId]));
  const reading = (lab: MedVerifiedLab) => {
    const thread = threads.get(lab.noteId);
    return (
      <Reading lab={lab} today={today} threadId={thread && linked.has(thread) ? thread : null} />
    );
  };
  return (
    <section className="px-0.5">
      {omitted ? (
        <p className="text-muted-foreground text-xs">
          Results with missing, invalid or future collection dates are excluded. Check the source.
        </p>
      ) : null}
      {pairs.length > 0 ? (
        <Table aria-label="Verified results" className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead>Test</TableHead>
              <TableHead className="whitespace-normal">Latest verified</TableHead>
              <TableHead className="whitespace-normal">Previous verified</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pairs.map(({ latest, previous, sameDay }) => (
              <TableRow key={latest.labTestId}>
                <TableCell className="break-words whitespace-normal">
                  <span className="font-medium">{latest.testName}</span>
                </TableCell>
                {sameDay ? (
                  <TableCell colSpan={2} className="whitespace-normal">
                    <span className="text-muted-foreground text-xs">Same day · order unknown</span>
                    {reading(latest)}
                    {reading(sameDay)}
                  </TableCell>
                ) : (
                  <>
                    <TableCell>{reading(latest)}</TableCell>
                    <TableCell>
                      {previous ? (
                        reading(previous)
                      ) : (
                        <span className="whitespace-normal text-xs">No earlier result shown</span>
                      )}
                    </TableCell>
                  </>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </section>
  );
}

function DiscussCase({
  home,
  facts,
  today,
  onClose,
  onPrepare,
}: {
  readonly home: MedPatientHome;
  readonly facts: ReadonlyArray<CaseFact>;
  readonly today: string;
  readonly onClose: () => void;
  readonly onPrepare: (prompt: string) => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [purpose, setPurpose] = useState<BriefPurpose>("question");
  const visibleFacts = purpose === "compare" ? facts.filter((fact) => fact.comparable) : facts;
  const prompt = discussionPrompt(home, selected, { purpose, today });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Discuss case</DialogTitle>
          <DialogDescription>
            {home.patient.name} · URN {home.patient.urn} · {today} (local date). Only selected
            excerpts and this identity go into the draft. Review the text and model before sending.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div role="group" aria-label="Discussion purpose" className="flex flex-wrap gap-1.5">
            {(["question", "summary", "visit", "compare"] as const).map((option) => (
              <Button
                key={option}
                size="sm-touch"
                variant={purpose === option ? "default" : "outline"}
                aria-pressed={purpose === option}
                onClick={() => {
                  if (option === purpose) return;
                  setPurpose(option);
                  setSelected(new Set());
                }}
              >
                {option === "question" ? "Ask a question" : briefPurposes[option]}
              </Button>
            ))}
          </div>
          <p className="mt-3 text-muted-foreground text-xs">
            {purpose === "compare"
              ? `${visibleFacts.length === 0 ? "No comparable pairs. " : ""}Choose verified numeric results on different dates with matching units.`
              : "Select recorded facts and plans. Draft results and draft plans stay out."}
          </p>
          <ul className="m-0 flex list-none flex-col divide-y p-0">
            {visibleFacts.map((fact) => (
              <li key={fact.key}>
                <label className="flex cursor-pointer items-start gap-2.5 py-2.5">
                  <Checkbox
                    aria-label={fact.title}
                    checked={selected.has(fact.key)}
                    onCheckedChange={(next) => {
                      setSelected((previous) => withSelection(previous, fact.key, next));
                    }}
                  />
                  <span className="flex min-w-0 flex-col gap-1 break-words">
                    <span className="font-medium text-sm">{fact.title}</span>
                    <span className="whitespace-pre-line text-muted-foreground text-xs tabular-nums">
                      {fact.detail}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!prompt}
            onClick={() => {
              if (prompt) onPrepare(prompt);
            }}
          >
            Prepare draft
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Use the normal composer, provider menu and effort controls. This never sends a message. */
export function PatientChatActions({ home }: { readonly home: MedPatientHome }) {
  const environmentId = useMedEnvironmentId();
  const today = useToday();
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const projectRef = resolveDefaultProjectRef(
    projects.filter((project) => project.environmentId === environmentId),
    projectOrder,
    null,
  );
  const openDraft = useNewThreadHandler();
  const [discussing, setDiscussing] = useState(false);
  const reasonId = useId();
  const prompt = newChatPrompt(home.patient);
  const unavailable =
    prompt === null
      ? "This patient has no URN yet, and a chat started here names them by URN."
      : projectRef === null
        ? "Add a project on this machine to start a chat."
        : null;
  const prepare = (text: string | null) => {
    if (projectRef === null || text === null || unavailable !== null) return;
    setDiscussing(false);
    void openDraft(projectRef, { prompt: text });
  };
  const facts = caseFacts(home, today);
  return (
    <>
      <Button
        disabled={unavailable !== null}
        aria-describedby={unavailable === null ? undefined : reasonId}
        onClick={() => prepare(prompt)}
      >
        <SquarePenIcon aria-hidden />
        New chat
      </Button>
      {unavailable === null ? (
        <>
          <Button variant="outline" onClick={() => prepare(intakePrompt(home.patient))}>
            <PaperclipIcon aria-hidden />
            Add results
          </Button>
          {facts.length > 0 ? (
            <Button variant="outline" onClick={() => setDiscussing(true)}>
              <MessageSquareTextIcon aria-hidden />
              Discuss case
            </Button>
          ) : null}
          {discussing ? (
            <DiscussCase
              key={JSON.stringify([
                projectRef,
                today,
                home.patient.id,
                home.patient.urn,
                home.patient.name,
                facts,
              ])}
              home={home}
              facts={facts}
              today={today}
              onClose={() => setDiscussing(false)}
              onPrepare={prepare}
            />
          ) : null}
        </>
      ) : (
        <span id={reasonId} className="text-muted-foreground text-sm">
          {unavailable}
        </span>
      )}
    </>
  );
}
