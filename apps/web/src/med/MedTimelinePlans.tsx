import {
  MedTimelineCreate,
  type MedPatientSummary,
  type MedTimelinePlan,
} from "@t3tools/contracts/med";
import * as Schema from "effect/Schema";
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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { randomUUID } from "../lib/utils";
import { actOnMed } from "./medActions";
import { useMedMayChange } from "./medData";
import { MedLink } from "./MedLink";
import { formatDay } from "./medLogic";
import { MedPage } from "./MedPage";
import { createPlan, updatePlan } from "./medTimelineData";

type Owner = Pick<MedTimelinePlan, "patientId" | "patientVersion" | "patientName" | "patientUrn">;
const validPlan = Schema.is(MedTimelineCreate);
const labels = {
  follow_up: "Follow-up",
  lab: "Lab",
  imaging: "Imaging",
  procedure: "Procedure",
  other: "Other",
} as const;
const options = Object.entries(labels).map(([value, label]) => ({ value, label }));

function PlanEditor({
  owner,
  plan,
  today,
  close,
}: {
  readonly owner: Owner;
  readonly plan?: MedTimelinePlan;
  readonly today: string;
  readonly close: () => void;
}) {
  const id = useId();
  // Keep the identity and plan revisions the doctor actually opened, even after a background refresh.
  const [opened] = useState(() => ({ owner, plan, requestId: randomUUID() }));
  const [title, setTitle] = useState(plan?.title ?? "");
  const [type, setType] = useState<MedTimelineCreate["type"]>(plan?.type ?? "follow_up");
  const [due, setDue] = useState(plan?.due ?? today);
  const [time, setTime] = useState(plan?.atTime ?? "");
  const [days, setDays] = useState(String(plan?.reminderDays ?? 0));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const stale =
    opened.owner.patientId !== owner.patientId ||
    opened.owner.patientVersion !== owner.patientVersion ||
    opened.plan?.id !== plan?.id ||
    opened.plan?.reviewVersion !== plan?.reviewVersion;
  async function save() {
    if (stale || saving) return;
    const fields = { title: title.trim(), due, atTime: time || null, reminderDays: Number(days) };
    const input = {
      ...fields,
      requestId: opened.requestId,
      patientVersion: opened.owner.patientVersion,
      type,
    };
    if (!days.trim() || !validPlan(input)) {
      setError("Enter a title, valid date and time, and a whole number of days from zero.");
      return;
    }
    setSaving(true);
    setError(null);
    const result = await actOnMed({
      send: opened.plan
        ? updatePlan(opened.plan, fields)
        : createPlan(opened.owner.patientId, input),
      done: opened.plan ? "Plan updated" : "Plan created",
    });
    if (result.ok) return close();
    setSaving(false);
    setError(result.message);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{plan ? "Edit plan" : "New plan"}</DialogTitle>
            <DialogDescription>
              {opened.owner.patientName} · <MedPage.Urn urn={opened.owner.patientUrn} />
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={id}>Title</Label>
              <Input
                id={id}
                autoComplete="off"
                required
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            {plan ? null : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-type`}>Type</Label>
                <Select
                  items={options}
                  value={type}
                  onValueChange={(value) => {
                    if (value && Object.hasOwn(labels, value))
                      setType(value as MedTimelineCreate["type"]);
                  }}
                >
                  <SelectTrigger id={`${id}-type`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor={`${id}-date`}>Due date</Label>
                <Input
                  id={`${id}-date`}
                  type="date"
                  required
                  value={due}
                  onChange={(event) => setDue(event.target.value)}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor={`${id}-time`}>Time (optional)</Label>
                <Input
                  id={`${id}-time`}
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-days`}>Remind days before</Label>
              <Input
                id={`${id}-days`}
                type="number"
                required
                min={0}
                step={1}
                value={days}
                onChange={(event) => setDays(event.target.value)}
              />
              <span className="text-xs text-muted-foreground">
                Shown in the daily list. Use 0 for the due date only.
              </span>
            </div>
            {stale || error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {stale
                  ? "This record changed. Close and reopen the form to review the latest details."
                  : error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={close}>
              Discard
            </Button>
            <Button type="submit" disabled={saving || stale}>
              {saving ? "Saving…" : plan ? "Save changes" : "Create plan"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function MedTimelineNewPlan({
  patient,
  today,
}: {
  readonly patient: MedPatientSummary;
  readonly today: string;
}) {
  const mayChange = useMedMayChange();
  const [open, setOpen] = useState(false);
  if (!mayChange || patient.status === "archived" || !patient.reviewVersion) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        New plan
      </Button>
      {open ? (
        <PlanEditor
          today={today}
          owner={{
            patientId: patient.id,
            patientVersion: patient.reviewVersion,
            patientName: patient.name,
            patientUrn: patient.urn,
          }}
          close={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function PlanActions({ plan, today }: { readonly plan: MedTimelinePlan; readonly today: string }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function move(status: "done" | "cancelled" | "open") {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await actOnMed({
      send: updatePlan(plan, status === "done" ? { status, doneOn: today } : { status }),
      done:
        status === "open"
          ? "Plan reopened"
          : status === "done"
            ? "Plan completed"
            : "Plan cancelled",
      undo:
        status === "open"
          ? undefined
          : (updated) => ({
              send: updatePlan(updated, { status: "open" }),
              done: "Plan reopened",
              failed: "Could not reopen this plan",
            }),
    });
    setBusy(false);
    if (!result.ok) setError(result.message);
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {plan.status === "planned" ? (
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void move("done")}>
            Complete
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void move("cancelled")}>
            Cancel plan
          </Button>
        </>
      ) : (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void move("open")}>
          Reopen
        </Button>
      )}
      {editing ? (
        <PlanEditor today={today} owner={plan} plan={plan} close={() => setEditing(false)} />
      ) : null}
      {error ? (
        <p role="alert" className="basis-full text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function MedTimelinePlanList({
  plans,
  today,
  label,
  showPatient = false,
  current,
}: {
  readonly plans: ReadonlyArray<MedTimelinePlan>;
  readonly today: string;
  readonly label: string;
  readonly showPatient?: boolean;
  readonly current: boolean;
}) {
  const mayChange = useMedMayChange();
  return (
    <MedPage.List aria-label={label}>
      {plans.map((plan) => (
        <li
          key={plan.id}
          className="flex flex-wrap items-center justify-between gap-2 border-b px-2.5 py-3 text-sm last:border-0"
        >
          <div className="flex min-w-0 flex-1 basis-52 flex-col gap-1 wrap-anywhere">
            {showPatient ? (
              <MedLink
                to="/patients/$patientId"
                params={{ patientId: plan.patientId }}
                className="text-primary hover:underline"
              >
                {plan.patientName} · <MedPage.Urn urn={plan.patientUrn} />
              </MedLink>
            ) : null}
            <span className="font-medium">{plan.title}</span>
            <MedPage.Detail>
              {labels[plan.type]} · Due {formatDay(plan.due, today)}
              {plan.atTime ? ` at ${plan.atTime}` : ""}
              {plan.status === "done"
                ? ` · Completed ${formatDay(plan.doneOn ?? "", today)}`
                : plan.status === "cancelled"
                  ? " · Cancelled"
                  : plan.reminderDays
                    ? ` · Reminder ${plan.reminderDays} day${plan.reminderDays === 1 ? "" : "s"} before`
                    : ""}
            </MedPage.Detail>
          </div>
          {mayChange && current ? <PlanActions plan={plan} today={today} /> : null}
        </li>
      ))}
    </MedPage.List>
  );
}
