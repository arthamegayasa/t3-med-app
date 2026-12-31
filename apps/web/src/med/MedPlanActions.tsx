/** T3 Med: what the doctor can do to one plan, and the form that changes its title or dates. */
import { MedChangedSinceError, type MedPlan, type MedPlanChange } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import { useId, useState } from "react";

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
import { Label } from "../components/ui/label";
import { actOnMed } from "./medActions";
import {
  type PlanAction,
  planActions,
  planChangeOf,
  type PlanForm,
  planFormOf,
} from "./medChangeLogic";
import { type MedSend, useMedMayChange } from "./medData";
import { MedRowMenu } from "./MedRowMenu";

const ACTION_LABEL = {
  verify: "Verify",
  unverify: "Return to draft",
  done: "Mark done",
  cancel: "Cancel plan",
  reopen: "Reopen",
  change: "Change…",
  remove: "Remove",
} as const satisfies Record<PlanAction, string>;

const update =
  (planId: string, reviewVersion: string, change: MedPlanChange): MedSend<MedPlan> =>
  (client) =>
    !reviewVersion?.trim()
      ? Effect.fail(new MedChangedSinceError({ row: "plan", id: planId }))
      : client.patients.updatePlan({
          headers: {},
          params: { planId },
          payload: { ...change, reviewVersion },
        });

interface Stamp {
  readonly reviewVersion: string;
  readonly updatedAt: string;
}

// `ifUpdatedAt` is sent by an undo: the plan as the undone change left it, or nothing is done.
const setVerified =
  (
    planId: string,
    verified: boolean,
    reviewVersion: string,
    ifUpdatedAt?: string,
  ): MedSend<Stamp> =>
  (client) =>
    !reviewVersion?.trim()
      ? Effect.fail(new MedChangedSinceError({ row: "plan", id: planId }))
      : client.patients.setPlanVerified({
          headers: {},
          params: { planId },
          payload: {
            verified,
            reviewVersion,
            ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
          },
        });

export const setPlanRemoved =
  (planId: string, removed: boolean, reviewVersion: string, ifUpdatedAt?: string): MedSend<Stamp> =>
  (client) =>
    !reviewVersion?.trim()
      ? Effect.fail(new MedChangedSinceError({ row: "plan", id: planId }))
      : client.patients.setPlanRemoved({
          headers: {},
          params: { planId },
          payload: {
            removed,
            reviewVersion,
            ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
          },
        });

function ChangePlanDialog({
  plan: current,
  onClose,
}: {
  readonly plan: MedPlan;
  readonly onClose: () => void;
}) {
  const id = useId();
  const [plan] = useState(current);
  const stale =
    !plan.reviewVersion?.trim() ||
    current.id !== plan.id ||
    current.patientId !== plan.patientId ||
    current.noteId !== plan.noteId ||
    current.status !== plan.status ||
    current.reviewVersion !== plan.reviewVersion ||
    current.updatedAt !== plan.updatedAt;
  const [form, setForm] = useState(() => planFormOf(plan));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (fields: Partial<PlanForm>) => setForm({ ...form, ...fields });

  const submit = async () => {
    if (stale || saving) return;
    const outcome = planChangeOf(plan, form);
    if (outcome.problem !== undefined) return setProblem(outcome.problem);
    const { change } = outcome;
    if (change === null) return onClose();
    setSaving(true);
    setProblem(null);
    const result = await actOnMed({
      send: update(plan.id, plan.reviewVersion, change),
      done: `Changed ${form.title.trim()}`,
      undo: ({ updatedAt, reviewVersion }) => ({
        // What it had in the fields that changed, and only those.
        send: update(plan.id, reviewVersion, {
          ...(change.title === undefined ? {} : { title: plan.title }),
          ...(change.due === undefined ? {} : { due: plan.due }),
          ...(change.doneOn === undefined || plan.doneOn === null ? {} : { doneOn: plan.doneOn }),
          ifUpdatedAt: updatedAt,
        }),
        done: `${plan.title} is as it was`,
        failed: "Could not undo the change",
      }),
    });
    if (result.ok) return onClose();
    setSaving(false);
    setProblem(result.message);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Change this plan</DialogTitle>
            <DialogDescription>{plan.title}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-title`}>Title</Label>
              <Input
                id={`${id}-title`}
                value={form.title}
                onChange={(event) => set({ title: event.target.value })}
                autoComplete="off"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-due`}>Due</Label>
                <Input
                  id={`${id}-due`}
                  type="date"
                  value={form.due}
                  onChange={(event) => set({ due: event.target.value })}
                />
              </div>
              {plan.status === "done" ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${id}-done`}>Done on</Label>
                  <Input
                    id={`${id}-done`}
                    type="date"
                    value={form.doneOn}
                    onChange={(event) => set({ doneOn: event.target.value })}
                  />
                </div>
              ) : null}
            </div>
            {!stale && problem === null ? null : (
              <p role="alert" className="m-0 text-destructive-foreground text-sm">
                {stale
                  ? "This plan changed. Close and reopen it to review the latest version."
                  : problem}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || stale}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function PlanRowActions({ plan }: { readonly plan: MedPlan }) {
  const mayChange = useMedMayChange();
  const [changing, setChanging] = useState(false);
  if (!mayChange) return null;
  const { id, title } = plan;
  const reopened = { done: `${title} is open again`, failed: "Could not reopen this plan" };
  const reopen = ({ updatedAt, reviewVersion }: Stamp) => ({
    ...reopened,
    send: update(id, reviewVersion, { status: "open", ifUpdatedAt: updatedAt }),
  });
  const run: Record<PlanAction, () => void> = {
    verify: () =>
      void actOnMed({
        send: setVerified(id, true, plan.reviewVersion),
        done: `Verified ${title}`,
        failed: "Could not verify this plan",
        undo: ({ updatedAt, reviewVersion }) => ({
          send: setVerified(id, false, reviewVersion, updatedAt),
          done: `${title} is a draft again`,
          failed: "Could not return it to draft",
        }),
      }),
    unverify: () =>
      void actOnMed({
        send: setVerified(id, false, plan.reviewVersion),
        done: `${title} is a draft again`,
        failed: "Could not return it to draft",
        undo: ({ updatedAt, reviewVersion }) => ({
          send: setVerified(id, true, reviewVersion, updatedAt),
          done: `Verified ${title}`,
          failed: "Could not verify this plan",
        }),
      }),
    done: () =>
      void actOnMed({
        send: update(id, plan.reviewVersion, { status: "done" }),
        done: `Marked done: ${title}`,
        failed: "Could not mark this plan done",
        undo: reopen,
      }),
    cancel: () =>
      void actOnMed({
        send: update(id, plan.reviewVersion, { status: "cancelled" }),
        done: `Cancelled ${title}`,
        failed: "Could not cancel this plan",
        undo: reopen,
      }),
    reopen: () =>
      void actOnMed({
        ...reopened,
        send: update(id, plan.reviewVersion, { status: "open" }),
        undo: ({ updatedAt, reviewVersion }) =>
          plan.status === "done"
            ? {
                send: update(id, reviewVersion, {
                  status: "done",
                  ...(plan.doneOn === null ? {} : { doneOn: plan.doneOn }),
                  ifUpdatedAt: updatedAt,
                }),
                done: `${title} is done again`,
                failed: "Could not mark this plan done",
              }
            : {
                send: update(id, reviewVersion, { status: "cancelled", ifUpdatedAt: updatedAt }),
                done: `${title} is cancelled again`,
                failed: "Could not cancel this plan",
              },
      }),
    change: () => setChanging(true),
    remove: () =>
      void actOnMed({
        send: setPlanRemoved(id, true, plan.reviewVersion),
        done: `Removed ${title}`,
        failed: "Could not remove this plan",
        undo: ({ updatedAt, reviewVersion }) => ({
          send: setPlanRemoved(id, false, reviewVersion, updatedAt),
          done: `Put back ${title}`,
          failed: "Could not put it back",
        }),
      }),
  };
  return (
    <>
      <MedRowMenu
        label={`Actions for ${title}`}
        actions={planActions(plan).map((action) => ({
          label: ACTION_LABEL[action],
          onSelect: run[action],
        }))}
      />
      {changing ? <ChangePlanDialog plan={plan} onClose={() => setChanging(false)} /> : null}
    </>
  );
}
