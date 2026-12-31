import type { MedPatientHome, MedVerifiedLab } from "@t3tools/contracts/med";
import { expect, it } from "vite-plus/test";

import { discussionPrompt, intakePrompt } from "./medBrief";

const lab: MedVerifiedLab = {
  id: "r1",
  patientId: "a",
  labTestId: "ldl",
  noteId: "source",
  testName: "LDL cholesterol",
  testAsWritten: "LDL",
  collected: "2026-05-12",
  valueText: "112",
  value: 112,
  unit: "mg/dL",
  lab: "Synthetic laboratory",
  referenceRange: "< 100",
  flag: "high",
  status: "verified",
  reviewVersion: "v1",
};
const home: MedPatientHome = {
  patient: {
    id: "a",
    urn: "00-02",
    name: "Synthetic A",
    status: "active",
    alsoWrittenAs: [],
    lastChatAt: null,
    dateOfBirth: null,
    sex: null,
    diagnoses: "Recorded history",
  },
  verifiedLabs: [lab],
  threads: [],
  notes: [],
  draftLabs: 0,
  draftPlans: 0,
  upcomingPlans: [],
};
const selected = new Set(["lab-ldl"]);
const today = "2026-05-15";

it("keeps both same-day draws without inventing their sequence or a trend", () => {
  const prompt = discussionPrompt(
    { ...home, verifiedLabs: [lab, { ...lab, id: "r2", value: 108, valueText: "108" }] },
    selected,
  );
  expect(prompt).toContain("112 mg/dL");
  expect(prompt).toContain("108 mg/dL");
  expect(prompt).toContain("Same day · order unknown");
  expect(prompt).not.toContain("Previous ·");
  expect(prompt).toContain("Source note unknown");
  expect(prompt).toContain("Synthetic laboratory");
  expect(prompt).toContain("Reference < 100 · Flag high");
});

it("compares only dated, numeric results for this patient with matching units", () => {
  const compare = (prior: Partial<MedVerifiedLab>) =>
    discussionPrompt(
      {
        ...home,
        verifiedLabs: [
          lab,
          { ...lab, id: "r0", collected: "2026-01-17", value: 121, valueText: "121", ...prior },
        ],
      },
      selected,
      { purpose: "compare", today },
    );
  expect(compare({})).toContain("Previous · 2026-01-17 · 121 mg/dL");
  expect(compare({})).toContain("Compare results");
  expect(compare({ patientId: "b" })).toBeNull();
  expect(compare({ unit: "mmol/L" })).toBeNull();
  expect(compare({ unit: "" })).toBeNull();
  expect(compare({ value: null, valueText: ">120" })).toBeNull();
  expect(compare({ collected: "2026-05-12" })).toBeNull();
  expect(compare({ collected: "2026-02-30" })).toBeNull();
  expect(compare({ collected: "2026-05-16" })).toBeNull();
});

it("prepares a dated visit brief without treating a plan as done or a draft as evidence", () => {
  const plan = {
    id: "follow",
    patientId: "a",
    title: "Follow-up",
    noteId: "source",
    due: "2026-05-25",
    doneOn: null,
    updatedAt: "2026-05-11T12:00:00Z",
    type: "follow_up" as const,
    status: "planned" as const,
    reviewVersion: "v1",
  };
  const record = {
    ...home,
    draftLabs: 1,
    verifiedLabs: [
      lab,
      { ...lab, id: "later", collected: "2026-05-18", valueText: "888" },
      { ...lab, id: "wrong", patientId: "b", valueText: "666" },
    ],
    upcomingPlans: [
      plan,
      { ...plan, id: "draft", title: "Draft text", status: "draft" as const },
      { ...plan, id: "other", title: "Other patient", patientId: "b" },
    ],
  };
  const keys = new Set(["diagnoses", "lab-ldl", "plan-follow", "plan-draft", "plan-other"]);
  const visit = discussionPrompt(record, keys, { purpose: "visit", today });
  expect(visit).toContain("Prepare visit · URN 00-02 (Synthetic A)");
  expect(visit).toContain("2026-05-15");
  expect(visit).toContain("Patient profile · date unknown");
  expect(visit).toContain("Planned · due 2026-05-25");
  expect(visit).toContain("112 mg/dL");
  expect(visit).not.toMatch(/888|666|Other patient|Draft text/);
  const summary = discussionPrompt(record, selected, { purpose: "summary", today });
  expect(summary).toContain("Summarize case");
  expect(summary).toContain("Drafts are excluded");
  expect(summary).toContain("unknown");
  expect(summary).not.toMatch(/Recorded history|Follow-up/);
  expect(discussionPrompt({ ...record, patient: { ...home.patient, urn: null } }, keys)).toBeNull();
});

it("requires the doctor's confirmed link before filing even with an exact identity match", () => {
  const intake = intakePrompt(home.patient);
  expect(intake).toContain("Even an exact match");
  expect(intake).toContain("doctor-confirmed patient in linked");
  expect(intake).toContain("Stop without filing");
  expect(intake).toContain("patient_file");
  expect(intakePrompt({ ...home.patient, urn: "" })).toBeNull();
});
