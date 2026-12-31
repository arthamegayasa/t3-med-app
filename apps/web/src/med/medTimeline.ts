import type { MedPatientRecord, MedTimelinePatient } from "@t3tools/contracts/med";
import { earlierChats, localIsoDate } from "./medLogic";
import { valueLabel } from "./medPanelLogic";

export const categories = [
  "All",
  "Chats",
  "Notes",
  "Documents",
  "Lab",
  "Radio",
  "Others",
  "Corrections",
  "Tasks",
  "Follow-up",
] as const;
export type Category = (typeof categories)[number];

type Entry = {
  readonly id: string;
  readonly day: string;
  readonly kind: string;
  readonly title: string;
  readonly detail: string;
  readonly threadId: string | null;
  readonly filters: ReadonlyArray<Category>;
  readonly report?: MedPatientRecord["notes"][number];
};

export function matchesRecord(patient: MedPatientRecord["patient"], snapshot: MedTimelinePatient) {
  return (
    patient.id === snapshot.patientId &&
    patient.reviewVersion === snapshot.patientVersion &&
    snapshot.plans.every(
      (plan) => plan.patientId === patient.id && plan.patientVersion === patient.reviewVersion,
    )
  );
}

const noteKinds = {
  chat: "Chat",
  clinical_note: "Note",
  lab_sheet: "Lab",
  imaging_report: "Radio",
  other: "Others",
} as const;
const planKinds = {
  follow_up: "Follow-up",
  lab: "Lab task",
  imaging: "Imaging task",
  procedure: "Procedure",
  other: "Task",
} as const;

export function clinicalHistory(record: MedPatientRecord, snapshot: MedTimelinePatient) {
  const entries: Entry[] = [];
  const attachments = new Map(snapshot.attachments.map((item) => [item.noteId, item]));
  const sources = new Map(record.notes.map((note) => [note.id, note.threadId]));
  for (const chat of earlierChats(record.notes, snapshot.chats)) {
    if (chat.kind === "thread") {
      entries.push({
        id: `chat:${chat.threadId}`,
        day: chat.day,
        kind: "Chat",
        title: "Linked chat",
        detail: "",
        threadId: chat.threadId,
        filters: ["Chats"],
      });
      continue;
    }
    const { note } = chat;
    const kind = noteKinds[note.kind ?? (note.threadId ? "chat" : "clinical_note")];
    const attachment = attachments.get(note.id);
    const count = attachment?.count ?? 0;
    const filters: Category[] = ["Notes"];
    if (note.threadId || kind === "Chat") filters.push("Chats");
    if (kind === "Lab" || kind === "Radio" || kind === "Others") filters.push(kind, "Documents");
    else if (count) filters.push("Documents");
    entries.push({
      id: `note:${note.id}`,
      ...(attachment?.reportFiles ? { report: note } : {}),
      day: note.date,
      kind,
      title: note.title || "Untitled note",
      threadId: note.threadId,
      filters,
      detail: [count ? `${count} attachment${count === 1 ? "" : "s"}` : "", note.summary]
        .filter(Boolean)
        .join(" · "),
    });
  }
  for (const lab of record.labs) {
    const threadId = sources.get(lab.noteId) ?? null;
    entries.push({
      id: `lab:${lab.id}`,
      day: lab.collected,
      kind: "Lab",
      title: lab.testName,
      detail: [lab.status === "draft" ? "Draft" : "Verified", valueLabel(lab), lab.drawRef]
        .filter(Boolean)
        .join(" · "),
      threadId,
      filters: ["Lab"],
    });
    for (const revision of lab.revisions) {
      entries.push({
        id: `correction:${revision.id}`,
        day: localIsoDate(new Date(revision.replacedAt)),
        kind: "Correction",
        title: [revision.testAsWritten, lab.drawRef].filter(Boolean).join(" · "),
        threadId,
        filters: ["Corrections", "Lab"],
        detail: `Previous ${revision.status} result · ${valueLabel(revision)} · Collected ${revision.collected} · Corrected by ${revision.correctedBy ?? "unknown"}`,
      });
    }
  }
  for (const plan of record.plans) {
    entries.push({
      id: `plan:${plan.id}`,
      day: plan.doneOn ?? plan.due,
      kind: planKinds[plan.type],
      title: plan.title,
      detail: `${plan.status} · Due ${plan.due}`,
      threadId: sources.get(plan.noteId) ?? null,
      filters: plan.type === "follow_up" ? ["Tasks", "Follow-up"] : ["Tasks"],
    });
  }
  return entries.toSorted((a, b) => b.day.localeCompare(a.day));
}

export function filterHistory(history: ReadonlyArray<Entry>, category: Category, search: string) {
  const term = search.trim().toLowerCase();
  return history.filter(
    (row) =>
      (category === "All" || row.filters.includes(category)) &&
      (!term ||
        [row.kind, row.title, row.day, row.detail].some((text) =>
          text.toLowerCase().includes(term),
        )),
  );
}
