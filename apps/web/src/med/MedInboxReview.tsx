import type { MedWaitingNote } from "@t3tools/contracts/med";
import { useState } from "react";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { useMedEnvironmentId, useMedMayChange, useToday } from "./medData";
import { draftsLabel, formatDay } from "./medLogic";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";
import { MedDocumentSourceButton } from "./MedDocumentIntake";
import { MedPatientConfirmation } from "./MedPatientConfirmation";

const categories = [
  { value: "all", label: "All types" },
  { value: "lab_sheet", label: "Lab" },
  { value: "imaging_report", label: "Radio" },
  { value: "other", label: "Others" },
  { value: "clinical_note", label: "Clinical note" },
  { value: "chat", label: "Chat" },
] as const;
const draftStates = [
  { value: "any", label: "Any status" },
  { value: "with", label: "Has drafts" },
  { value: "without", label: "No drafts" },
] as const;

function InboxFilter<T extends string>({
  label,
  items,
  value,
  onChange,
}: {
  readonly label: string;
  readonly items: readonly { value: T; label: string }[];
  readonly value: T;
  readonly onChange: (next: T) => void;
}) {
  return (
    <Select<T>
      value={value}
      items={items}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label} className="min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function MedInboxReview({
  inbox,
  current,
}: {
  readonly inbox: readonly MedWaitingNote[];
  readonly current: boolean;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<(typeof categories)[number]["value"]>("all");
  const [draftState, setDraftState] = useState<(typeof draftStates)[number]["value"]>("any");
  const environmentId = useMedEnvironmentId();
  const mayChange = useMedMayChange();
  const today = useToday();
  if (!environmentId) return null;
  if (!inbox.length) return <MedPage.Note>No notes are waiting for a patient.</MedPage.Note>;
  const wanted = search.trim().toLowerCase();
  const matches = inbox.filter((note) => {
    if (category !== "all" && note.kind !== category) return false;
    const hasDrafts = note.draftLabs > 0 || note.draftPlans > 0;
    if (draftState !== "any" && hasDrafts !== (draftState === "with")) return false;
    return (
      !wanted ||
      [note.title, note.date, note.summary, note.needsYou].some((text) =>
        text.toLowerCase().includes(wanted),
      )
    );
  });
  return (
    <section aria-label="Inbox" className="@container flex min-w-0 flex-col gap-2">
      <MedPage.Lead>
        <span role="status">
          Inbox ·{" "}
          {matches.length === inbox.length ? inbox.length : `${matches.length} of ${inbox.length}`}{" "}
          unassigned
        </span>
      </MedPage.Lead>
      <div className="grid grid-cols-2 gap-2 @min-[36rem]:grid-cols-[minmax(0,1fr)_10rem_10rem]">
        <Input
          className="col-span-2 min-w-0 @min-[36rem]:col-span-1"
          type="search"
          aria-label="Search Inbox"
          placeholder="Search Inbox by title, date or text"
          autoComplete="off"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <InboxFilter
          label="Inbox category"
          items={categories}
          value={category}
          onChange={setCategory}
        />
        <InboxFilter
          label="Inbox draft status"
          items={draftStates}
          value={draftState}
          onChange={setDraftState}
        />
      </div>
      {matches.length === 0 && <MedPage.Note>No matching notes.</MedPage.Note>}
      <MedPagedList key={`${category}:${draftState}:${search}`} items={matches} label="Inbox notes">
        {(visible) => (
          <MedPage.List aria-label="Inbox notes">
            {visible.map((note) => (
              <MedPage.ThreadRow
                key={note.id}
                threadId={note.threadId}
                below={
                  mayChange || note.hasDocument ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <MedDocumentSourceButton note={note} current={current} />
                      {mayChange ? (
                        <MedPatientConfirmation
                          environmentId={environmentId}
                          threadId={note.threadId}
                          linkedPatientId={null}
                          note={note}
                          sourceCurrent={current}
                        />
                      ) : null}
                    </div>
                  ) : undefined
                }
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <MedPage.Primary className="whitespace-normal wrap-anywhere">
                    {note.title}
                  </MedPage.Primary>
                  <MedPage.Detail>
                    {note.needsYou.trim() ||
                      note.summary ||
                      draftsLabel(note.draftLabs, note.draftPlans) ||
                      "No patient yet"}
                  </MedPage.Detail>
                </span>
                <MedPage.Aside>{formatDay(note.date, today)}</MedPage.Aside>
              </MedPage.ThreadRow>
            ))}
          </MedPage.List>
        )}
      </MedPagedList>
    </section>
  );
}
