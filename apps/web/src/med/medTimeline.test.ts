import type { MedPatientRecord, MedTimelinePatient } from "@t3tools/contracts/med";
import { expect, it } from "vite-plus/test";

import { clinicalHistory, filterHistory, matchesRecord } from "./medTimeline";

const record: MedPatientRecord = {
  patient: {
    id: "p",
    reviewVersion: "v1",
    name: "Synthetic",
    urn: null,
    status: "active",
    alsoWrittenAs: [],
    lastChatAt: null,
    sex: null,
    dateOfBirth: null,
    diagnoses: "",
  },
  notes: [
    {
      id: "n",
      threadId: "thread",
      title: "Report",
      summary: "Synthetic report",
      kind: "imaging_report",
      date: "2027-01-01",
      needsYou: "",
      needsYouHandledAt: null,
    },
  ],
  labs: [
    {
      id: "l",
      noteId: "n",
      reviewVersion: "l1",
      labTestId: "test",
      testId: null,
      testName: "Test",
      testAsWritten: "Test",
      unit: "U",
      value: 2,
      valueText: "2",
      referenceRange: "",
      flag: null,
      lab: "",
      status: "draft",
      collected: "2027-01-02",
      isBaseline: false,
      valueInBaselineUnit: null,
      changeFromBaseline: null,
      changePercent: null,
      changeUnit: null,
      notCompared: null,
      revisions: [
        {
          id: "r",
          testAsWritten: "Test",
          correctedBy: "doctor",
          replacedAt: "2027-01-04T12:30:00.000Z",
          collected: "2027-01-02",
          value: 1,
          valueText: "1",
          unit: "U",
          referenceRange: "",
          flag: null,
          status: "verified",
        },
      ],
    },
  ],
  plans: [
    {
      id: "plan",
      patientId: "p",
      noteId: "n",
      reviewVersion: "plan1",
      title: "Review",
      due: "2027-01-01",
      type: "follow_up",
      status: "done",
      doneOn: "2027-01-03",
      updatedAt: "2027-01-03T12:00:00.000Z",
    },
  ],
};
const snapshot: MedTimelinePatient = {
  patientId: "p",
  patientVersion: "v1",
  attachments: [{ noteId: "n", count: 2, reportFiles: 2 }],
  plans: [],
  chats: [{ threadId: "second", linkedAt: "2026-12-28T12:00:00.000Z" }],
};

it("dates completed visits by completion, labels previous readings and preserves document and chat sources", () => {
  const history = clinicalHistory(record, snapshot);
  expect(history.map((row) => row.kind)).toEqual([
    "Correction",
    "Follow-up",
    "Lab",
    "Radio",
    "Chat",
  ]);
  expect(history[1]?.day).toBe("2027-01-03");
  expect(filterHistory(history, "Corrections", "test")[0]?.detail).toContain(
    "Previous verified result · 1 U",
  );
  expect(filterHistory(history, "Lab", "draft").map((row) => row.id)).toEqual(["lab:l"]);
  expect(filterHistory(history, "Documents", "report")[0]).toMatchObject({
    threadId: "thread",
    report: { id: "n" },
    detail: expect.stringContaining("2 attachments"),
  });
  expect(filterHistory(history, "Chats", "").map((row) => row.threadId)).toEqual([
    "thread",
    "second",
  ]);
  expect(filterHistory(history, "Tasks", "").map((row) => row.title)).toEqual(["Review"]);
});

it("rejects mismatched identity and stale versions before combining the two patient queries", () => {
  expect(matchesRecord(record.patient, snapshot)).toBe(true);
  expect(matchesRecord(record.patient, { ...snapshot, patientId: "other" })).toBe(false);
  expect(matchesRecord(record.patient, { ...snapshot, patientVersion: "v2" })).toBe(false);
});
