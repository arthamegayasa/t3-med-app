/**
 * T3 Med: what the doctor can do to one note of a patient: confirm the drafts it filed, mark
 * its question as handled, or send it back to the Inbox when it was filed for the wrong
 * patient. Verifying confirms the rows the page shows, never one filed after it was read.
 */
import {
  MedChangedSinceError,
  type MedDraftLab,
  type MedNoteReview,
  type MedNoteRows,
  type MedWaitingNote,
} from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { withSelection } from "./medLogic";
import { MedLink } from "./MedLink";
import { actOnMed } from "./medActions";
import {
  draftLabLabel,
  draftPlanLabel,
  noteRowsOf,
  questionWaits,
  rowsLabel,
} from "./medChangeLogic";
import { type MedSend, useMedEnvironmentId, useMedMayChange, useToday } from "./medData";
import { MedRowMenu } from "./MedRowMenu";

const unverify =
  (noteId: string, rows: MedNoteReview): MedSend<unknown> =>
  (client) =>
    client.patients.unverifyNote({ headers: {}, params: { noteId }, payload: rows });

function verifyNote(
  note: MedWaitingNote,
  patientName: string,
  today: string,
  shown: MedNoteReview,
) {
  // What the toast lists is what the page listed, by the rows the server says it verified.
  const names = (verified: MedNoteRows) => [
    ...note.draftLabRows
      .filter((lab) => verified.labIds.includes(lab.id))
      .map((lab) => draftLabLabel(lab, today)),
    ...note.draftPlanRows
      .filter((plan) => verified.planIds.includes(plan.id))
      .map((plan) => draftPlanLabel(plan, today)),
  ];
  return actOnMed({
    send: (client) =>
      client.patients.verifyNote({ headers: {}, params: { noteId: note.id }, payload: shown }),
    done: (verified) => {
      const rows = rowsLabel(verified);
      return rows === null
        ? `Nothing was left to verify for ${patientName}`
        : `Verified ${rows} for ${patientName}`;
    },
    detail: (verified) => {
      const listed = names(verified);
      return listed.length === 0 ? undefined : listed.join("; ");
    },
    failed: "Could not verify this note",
    undo: (verified) => {
      const rows = rowsLabel(verified);
      return rows === null
        ? undefined
        : {
            send: unverify(note.id, verified.reviewed),
            done: `${rows} for ${patientName}: drafts again`,
            failed: "Could not return them to draft",
          };
    },
  });
}

const setHandled =
  (
    noteId: string,
    handled: boolean,
    reviewVersion: string | undefined,
  ): MedSend<{ readonly reviewVersion: string }> =>
  (client) =>
    !reviewVersion?.trim()
      ? Effect.fail(new MedChangedSinceError({ row: "note", id: noteId }))
      : client.patients.setQuestionHandled({
          headers: {},
          params: { noteId },
          payload: { handled, reviewVersion },
        });

function markHandled(note: MedWaitingNote, handled: boolean) {
  const waits = {
    done: `The question in ${note.title} waits for you again`,
    failed: "Could not undo",
  };
  const dealt = {
    done: `Marked the question in ${note.title} as handled`,
    failed: "Could not undo",
  };
  return actOnMed({
    send: setHandled(note.id, handled, note.reviewVersion),
    done: handled ? dealt.done : waits.done,
    failed: "Could not change this question",
    undo: ({ reviewVersion }) => ({
      send: setHandled(note.id, !handled, reviewVersion),
      ...(handled ? waits : dealt),
    }),
  });
}

interface ReviewProps {
  readonly note: MedWaitingNote;
  readonly patientName: string;
  readonly onVerified?: () => void;
}

/** A new set of versions starts unchecked, including after a refresh while a dialog is open. */
function NoteDraftReview(props: ReviewProps) {
  const rows = noteRowsOf(props.note);
  if (rows.labs.length + rows.plans.length === 0) return null;
  return <DraftReview key={JSON.stringify([props.note.id, props.patientName, rows])} {...props} />;
}

export function SourceChat({ threadId }: { readonly threadId: string | null }) {
  const environmentId = useMedEnvironmentId();
  return threadId === null || environmentId === null ? (
    <span>No linked source chat</span>
  ) : (
    <MedLink
      to="/$environmentId/$threadId"
      params={{ environmentId, threadId }}
      className="underline underline-offset-4"
    >
      Open source chat
    </MedLink>
  );
}

export function LabReviewFacts({ lab }: { readonly lab: MedDraftLab }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs">
      {lab.testAsWritten !== lab.testName ? <span>As written · {lab.testAsWritten}</span> : null}
      {lab.value === null ? (
        <span>Text only · not compared</span>
      ) : lab.valueText !== String(lab.value) ? (
        <span>Number for comparison · {lab.value}</span>
      ) : null}
      {lab.referenceRange ? <span>Reference · {lab.referenceRange}</span> : null}
      <span>Recorded flag · {lab.flag ?? "Not reported"}</span>
      {lab.lab ? <span>{lab.lab}</span> : null}
      {lab.drawRef ? <span className="wrap-anywhere">Draw · {lab.drawRef}</span> : null}
    </div>
  );
}

function DraftReview({ note, patientName, onVerified }: ReviewProps) {
  const mayChange = useMedMayChange();
  const today = useToday();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const rows = noteRowsOf(note);
  const labKey = (id: string) => `lab-${id}`;
  const planKey = (id: string) => `plan-${id}`;
  const selected = {
    labs: rows.labs.filter((row) => checked.has(labKey(row.id))),
    plans: rows.plans.filter((row) => checked.has(planKey(row.id))),
  };
  const label = rowsLabel(selected);
  const allChecked = checked.size === rows.labs.length + rows.plans.length;
  const verify = async () => {
    if (!mayChange || saving || label === null) return;
    setSaving(true);
    const result = await verifyNote(note, patientName, today, selected);
    setChecked(new Set());
    setSaving(false);
    if (result.ok) onVerified?.();
  };
  const selection = (key: string, name: string) =>
    mayChange ? (
      <Checkbox
        aria-label={name}
        checked={checked.has(key)}
        disabled={saving}
        onCheckedChange={(next) => {
          setChecked((previous) => withSelection(previous, key, next));
        }}
      />
    ) : null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground text-xs">
        <SourceChat threadId={note.threadId} />
        {mayChange && rows.labs.length + rows.plans.length > 1 ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={saving}
            aria-label={`${allChecked ? "Clear selection" : "Select all"} from ${note.title}`}
            onClick={() =>
              setChecked(
                new Set(
                  allChecked
                    ? []
                    : [
                        ...rows.labs.map((row) => labKey(row.id)),
                        ...rows.plans.map((row) => planKey(row.id)),
                      ],
                ),
              )
            }
          >
            {allChecked ? "Clear selection" : "Select all"}
          </Button>
        ) : null}
      </div>
      <ul
        aria-label={`Drafts from ${note.title}`}
        className="m-0 flex list-none flex-col divide-y rounded-lg border p-0 text-sm tabular-nums"
      >
        {note.draftLabRows.map((lab) => {
          const name = draftLabLabel(lab, today);
          return (
            <li key={labKey(lab.id)} className="flex items-start gap-2.5 px-3 py-2.5">
              {selection(labKey(lab.id), name)}
              <div className="flex min-w-0 flex-col gap-1 break-words">
                <span className="font-medium">{name}</span>
                <LabReviewFacts lab={lab} />
              </div>
            </li>
          );
        })}
        {note.draftPlanRows.map((plan) => {
          const name = draftPlanLabel(plan, today);
          return (
            <li key={planKey(plan.id)} className="flex items-start gap-2.5 px-3 py-2.5">
              {selection(planKey(plan.id), name)}
              <span className="min-w-0 break-words font-medium">Plan · {name}</span>
            </li>
          );
        })}
      </ul>
      {mayChange ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground text-xs">
            {checked.size === 0
              ? "Check each item against the source."
              : `${checked.size} selected`}
          </span>
          <Button
            size="sm"
            disabled={label === null || saving}
            aria-label={`Verify ${label ?? "selected"} from ${note.title}`}
            onClick={() => void verify()}
          >
            {saving ? "Verifying…" : `Verify ${label ?? "selected"}`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function NoteWaitingActions({ note, patientName }: ReviewProps) {
  const mayChange = useMedMayChange();
  return (
    <>
      <NoteDraftReview note={note} patientName={patientName} />
      {mayChange && questionWaits(note) ? (
        <div>
          <Button
            variant="outline"
            size="xs"
            aria-label={`Mark the question in ${note.title} as handled`}
            onClick={() => void markHandled(note, true)}
          >
            Mark question as handled
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function NoteRowActions({
  note,
  patientName,
}: {
  readonly note: MedWaitingNote;
  readonly patientName: string;
}) {
  const mayChange = useMedMayChange();
  const [moving, setMoving] = useState<{ id: string; reviewVersion: string } | null>(null);
  const [verifying, setVerifying] = useState(false);
  if (!mayChange) return null;
  const rows = rowsLabel(noteRowsOf(note));
  const asked = note.needsYou.trim() !== "";
  return (
    <>
      <MedRowMenu
        label={`Actions for ${note.title}`}
        actions={[
          // The rows are listed before anything is confirmed: this page shows only their count.
          ...(rows === null
            ? []
            : [{ label: `Verify ${rows}…`, onSelect: () => setVerifying(true) }]),
          ...(!asked
            ? []
            : questionWaits(note)
              ? [
                  {
                    label: "Mark question as handled",
                    onSelect: () => void markHandled(note, true),
                  },
                ]
              : [
                  {
                    label: "Question needs you again",
                    onSelect: () => void markHandled(note, false),
                  },
                ]),
          ...(note.reviewVersion
            ? [
                {
                  label: "Move to Inbox…",
                  onSelect: () => {
                    if (note.reviewVersion)
                      setMoving({ id: note.id, reviewVersion: note.reviewVersion });
                  },
                },
              ]
            : []),
        ]}
      />
      <AlertDialog open={verifying} onOpenChange={setVerifying}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Verify {rows ?? "the drafts"} from {note.title}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Select the results and plans you have checked for {patientName}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-[56dvh] overflow-y-auto px-6 pb-2">
            <NoteDraftReview
              note={note}
              patientName={patientName}
              onVerified={() => setVerifying(false)}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Close</AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={moving !== null && moving.id === note.id}
        onOpenChange={(open) => {
          if (!open) setMoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Move {note.title} to the Inbox?</AlertDialogTitle>
            <AlertDialogDescription>
              The note leaves {patientName} with the results and plans filed from it. They become
              drafts again, and what was verified has to be verified again once the note has a
              patient.
              {moving && moving.reviewVersion !== note.reviewVersion
                ? " This note changed. Close and review it again."
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              disabled={!moving || moving.reviewVersion !== note.reviewVersion}
              onClick={() => {
                if (!moving || moving.id !== note.id || moving.reviewVersion !== note.reviewVersion)
                  return;
                setMoving(null);
                void actOnMed({
                  send: (client) =>
                    client.patients.moveNoteToInbox({
                      headers: {},
                      params: { noteId: moving.id },
                      payload: { reviewVersion: moving.reviewVersion },
                    }),
                  done: `Moved ${note.title} to the Inbox`,
                  failed: "Could not move this note",
                });
              }}
            >
              Move to Inbox
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
