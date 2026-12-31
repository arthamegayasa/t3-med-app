import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type MedPatientSummary, type MedWaitingNote, urnKey } from "@t3tools/contracts/med";
import * as Atom from "effect/reactivity/Atom";
import { UnlinkIcon } from "lucide-react";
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
import { readPrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope } from "../state/session";
import {
  changeMed,
  medQuery,
  type MedSend,
  patientsAtom,
  refreshMedData,
  useMedQuery,
  useToday,
} from "./medData";
import { draftLabLabel, draftPlanLabel } from "./medChangeLogic";
import { filterPatients } from "./medLogic";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";

const identityAtom = Atom.family((threadId: string) =>
  medQuery(`identity:${threadId}`, (client) =>
    client.patients.identity({ headers: {}, params: { threadId } }),
  ),
);

interface Source {
  readonly environmentId: EnvironmentId;
  readonly threadId: string | null;
  readonly linkedPatientId: string | null;
  readonly note?: MedWaitingNote;
  readonly sourceCurrent?: boolean;
}

function canConfirm(environmentId: EnvironmentId) {
  return (
    readPrimaryEnvironmentId() === environmentId &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
  );
}

export function MedPatientConfirmation(source: Source) {
  // Navigation and a changed Inbox note must also discard a half-completed review.
  const key = JSON.stringify([
    source.environmentId,
    source.threadId,
    source.linkedPatientId,
    source.note?.id,
    source.note?.reviewVersion,
  ]);
  return <ConfirmationButton key={key} {...source} />;
}

function ConfirmationButton(source: Source) {
  const [open, setOpen] = useState(false);
  const label = source.note
    ? "Review and assign"
    : source.linkedPatientId
      ? "Unlink patient"
      : "Link patient";
  return (
    <>
      <Button
        variant={source.note ? "outline" : "ghost-muted"}
        size={source.linkedPatientId ? "icon-sm" : "compact"}
        title={label}
        aria-label={label}
        disabled={source.sourceCurrent === false || (!!source.note && !source.note.reviewVersion)}
        onClick={() => {
          if (!canConfirm(source.environmentId)) return;
          refreshMedData();
          setOpen(true);
        }}
      >
        {source.linkedPatientId ? <UnlinkIcon aria-hidden /> : label}
      </Button>
      {open && <Review {...source} close={() => setOpen(false)} />}
    </>
  );
}

type Target =
  | { patientId: string; patientVersion: string }
  | { create: { name: string; urn: string | null } };

function PatientPicker({
  patients,
  reserved,
  choose,
}: {
  readonly patients: readonly MedPatientSummary[];
  readonly reserved: string | null;
  readonly choose: (target: Target) => void;
}) {
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [urn, setUrn] = useState("");
  const duplicate = hasUrn(patients, urn);
  if (creating && !reserved)
    return (
      <>
        <label>
          Patient name
          <Input autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          URN (optional)
          <Input autoComplete="off" value={urn} onChange={(e) => setUrn(e.target.value)} />
        </label>
        {duplicate && (
          <p role="alert">This URN already belongs to a patient. Search for the existing record.</p>
        )}
        <Button
          disabled={!name.trim() || duplicate || (!!urn.trim() && !urnKey(urn))}
          onClick={() => choose({ create: { name: name.trim(), urn: urn.trim() || null } })}
        >
          Review new patient
        </Button>
        <Button variant="outline" onClick={() => setCreating(false)}>
          Choose existing patient
        </Button>
      </>
    );
  const matches = filterPatients(patients, search).filter((p) => !reserved || p.id === reserved);
  return (
    <>
      {reserved && (
        <MedPage.Note>
          Only the patient previously associated with this chat can be linked.
        </MedPage.Note>
      )}
      <Input
        type="search"
        autoComplete="off"
        aria-label="Search name or URN"
        placeholder="Search name or URN"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {!reserved && (
        <Button variant="outline" onClick={() => setCreating(true)}>
          Create new patient
        </Button>
      )}
      {matches.length === 0 && <MedPage.Note>No matching patient.</MedPage.Note>}
      <MedPagedList key={search} items={matches} label="patients">
        {(visible) => (
          <MedPage.List aria-label="Patients">
            {visible.map((patient) => (
              <li key={patient.id} className="flex items-center gap-3 py-2">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="wrap-anywhere">{patient.name}</span>
                  <MedPage.Urn urn={patient.urn} />
                  {patient.status === "archived" && <MedPage.Detail>Archived</MedPage.Detail>}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Choose ${patient.name}`}
                  disabled={!patient.reviewVersion || patient.status === "archived"}
                  onClick={() =>
                    patient.reviewVersion &&
                    choose({ patientId: patient.id, patientVersion: patient.reviewVersion })
                  }
                >
                  Choose
                </Button>
              </li>
            ))}
          </MedPage.List>
        )}
      </MedPagedList>
    </>
  );
}

function hasUrn(patients: readonly MedPatientSummary[], urn: string | null) {
  const key = urnKey(urn ?? "");
  return key !== "" && patients.some((p) => p.urn && urnKey(p.urn) === key);
}

function Review({
  environmentId,
  threadId,
  linkedPatientId,
  note,
  sourceCurrent = true,
  close,
}: Source & { readonly close: () => void }) {
  const identity = useEnvironmentQuery(threadId === null ? null : identityAtom(threadId));
  const directory = useMedQuery(patientsAtom);
  const today = useToday();
  const [choice, setChoice] = useState<{ target: Target; threadVersion: string | null } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [unlinkReview, setUnlinkReview] = useState<{
    threadVersion: string;
    patientVersion: string;
  } | null>(null);

  const current =
    threadId === null
      ? { threadVersion: null, patient: null, conflicted: false, reservedPatientId: null }
      : identity.data;
  const unlinking = linkedPatientId !== null;
  const patients = directory.data?.patients ?? [];
  const linked = patients.find((p) => p.id === linkedPatientId);
  const reserved = current?.reservedPatientId ?? null;
  const blocked =
    (!note && !threadId) ||
    current?.conflicted ||
    (!note && (current?.patient?.id ?? null) !== linkedPatientId) ||
    (note && (!note.reviewVersion || note.threadId !== threadId)) ||
    (current?.patient && current.patient.id !== reserved) ||
    (unlinking &&
      (!linked?.reviewVersion ||
        reserved !== linkedPatientId ||
        linked.name !== current?.patient?.name)) ||
    (reserved !== null && !current?.threadVersion) ||
    (reserved === null && !!current?.threadVersion);
  const pending = identity.isPending || directory.isPending || !sourceCurrent;
  const ready = directory.isSuccess && (threadId === null || identity.isSuccess);
  // An unlink has no patient picker, so freeze the versions when review first becomes possible.
  if (
    !unlinkReview &&
    ready &&
    !pending &&
    !blocked &&
    linked?.reviewVersion &&
    current?.threadVersion
  ) {
    setUnlinkReview({ threadVersion: current.threadVersion, patientVersion: linked.reviewVersion });
  }
  const target = choice?.target;
  const selected =
    target &&
    ("create" in target
      ? target.create
      : patients.find(
          (p) =>
            p.id === target.patientId &&
            p.reviewVersion === target.patientVersion &&
            p.status !== "archived",
        ));
  const stale = unlinking
    ? unlinkReview?.threadVersion !== current?.threadVersion ||
      unlinkReview?.patientVersion !== linked?.reviewVersion
    : choice !== null &&
      (choice.threadVersion !== current?.threadVersion ||
        !selected ||
        ("create" in choice.target
          ? hasUrn(patients, choice.target.create.urn) || reserved !== null
          : reserved !== null && choice.target.patientId !== reserved));
  async function confirm() {
    if (saving || blocked || pending || stale || !current || !ready) return;
    if (!canConfirm(environmentId)) {
      close();
      return;
    }
    let send: MedSend<unknown>;
    if (unlinking && unlinkReview && threadId) {
      const payload = {
        confirmed: true as const,
        threadId,
        threadVersion: unlinkReview.threadVersion,
        patientVersion: unlinkReview.patientVersion,
        patientId: linkedPatientId,
      };
      send = (client) => client.patients.unlinkIdentity({ headers: {}, payload });
    } else if (choice) {
      const payload = {
        confirmed: true as const,
        threadId,
        threadVersion: choice.threadVersion,
        target: choice.target,
        ...(note?.reviewVersion ? { noteId: note.id, noteVersion: note.reviewVersion } : {}),
      };
      send = (client) => client.patients.confirmIdentity({ headers: {}, payload });
    } else return;
    setSaving(true);
    const result = await changeMed(send);
    if (result.ok) close();
    else {
      setProblem(result.message);
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogPopup showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>
            {note ? "Assign Inbox note" : unlinking ? "Unlink patient" : "Link patient"}
          </DialogTitle>
          <DialogDescription>
            {note
              ? threadId
                ? "Confirming assigns this note and links its source chat to the patient. Drafts stay unverified."
                : "Confirming assigns only this note. Drafts stay unverified."
              : unlinking
                ? "Unlinking ends this chat’s access. Filed records stay with this patient. You cannot reuse this chat for another patient."
                : "Check the patient against this chat before confirming. An exact URN still needs your confirmation."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {note && (
              <div className="flex flex-col gap-1 wrap-anywhere">
                <strong>{note.title}</strong>
                <MedPage.Detail>{note.date}</MedPage.Detail>
                <MedPage.Detail>{note.summary}</MedPage.Detail>
                <MedPage.Detail>{note.needsYou}</MedPage.Detail>
                {note.draftLabRows.map((row) => (
                  <MedPage.Detail key={row.id}>{draftLabLabel(row, today)}</MedPage.Detail>
                ))}
                {note.draftPlanRows.map((row) => (
                  <MedPage.Detail key={row.id}>{draftPlanLabel(row, today)}</MedPage.Detail>
                ))}
              </div>
            )}
            {problem ? (
              <p role="alert">{problem} Close and review again.</p>
            ) : identity.error || directory.error ? (
              <MedPage.Failed
                error={identity.error ?? directory.error ?? ""}
                onRetry={refreshMedData}
              />
            ) : pending || !current || !directory.data ? (
              <MedPage.Loading />
            ) : blocked || stale ? (
              <p role="alert">
                The patient or chat changed or has conflicting links. Close and review again.
              </p>
            ) : linked ? (
              <>
                <strong className="wrap-anywhere">{linked.name}</strong>
                <MedPage.Urn urn={linked.urn} />
              </>
            ) : selected ? (
              <div className="flex flex-col items-start gap-2">
                <strong className="wrap-anywhere">{selected.name}</strong>
                <MedPage.Urn urn={selected.urn} />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  onClick={() => setChoice(null)}
                >
                  Change patient
                </Button>
              </div>
            ) : (
              <PatientPicker
                patients={patients}
                reserved={reserved}
                choose={(target) => setChoice({ target, threadVersion: current.threadVersion })}
              />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={saving}>
            {unlinking ? "Cancel" : "Keep unassigned"}
          </Button>
          {(choice || unlinking) && !blocked && !stale && !problem && ready && (
            <Button disabled={saving || pending} onClick={confirm}>
              {unlinking
                ? "Confirm unlink"
                : target && "create" in target
                  ? note
                    ? "Create and assign"
                    : "Confirm creation and link"
                  : note
                    ? "Confirm assignment"
                    : "Confirm link"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
