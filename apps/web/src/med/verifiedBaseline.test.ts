import type { MedLab } from "@t3tools/contracts/med";
import { expect, it } from "vite-plus/test";

import { changeLabel, labHistory, labSeries, summaryPrior } from "./medPanelLogic";
import { verifiedResults } from "./medBrief";

const first: MedLab = {
  id: "first",
  labTestId: "ldl",
  testId: "ldl",
  testName: "LDL",
  testAsWritten: "LDL",
  unit: "mg/dL",
  referenceRange: "Printed",
  flag: null,
  value: 100,
  valueText: "100",
  status: "verified",
  collected: "2026-01-01",
  isBaseline: true,
  valueInBaselineUnit: null,
  changeFromBaseline: null,
  changePercent: null,
  changeUnit: null,
  notCompared: "first_result",
  noteId: "synthetic",
  reviewVersion: "r1",
  lab: "",
  revisions: [],
};
const later: MedLab = {
  ...first,
  id: "later",
  collected: "2026-02-01",
  value: 90,
  valueText: "90",
  isBaseline: false,
  valueInBaselineUnit: 90,
  changeFromBaseline: -10,
  changePercent: -10,
  changeUnit: "mg/dL",
  notCompared: null,
};

it("keeps drafts in the table without using even a stale comparison on either chart", () => {
  const draft = { ...later, status: "draft" as const, id: "draft" };
  const rows = [first, later, draft];
  expect(labSeries(rows)?.points.map((point) => point.id)).toEqual(["first", "later"]);
  expect(labSeries([{ ...first, status: "draft" }, later])).toBeNull();
  expect(changeLabel(draft)).not.toContain("10");
  const history = labHistory(rows).rows[0]!;
  expect(history.results).toHaveLength(3);
  expect(history.previous?.id).toBe("first");
  expect(summaryPrior([first, later])).toEqual(first);
  expect(summaryPrior([first, later, draft])).toEqual(later);
  expect(history.trend?.points.map((point) => point.id)).toEqual(["first", "later"]);
});

it("rejects dates with multiple verified draws and skips incompatible units", () => {
  const duplicate = { ...later, id: "duplicate", valueInBaselineUnit: null };
  expect(labSeries([first, later, duplicate])).toBeNull();
  expect(labHistory([first, later, duplicate]).rows[0]?.previous).toBeNull();
  expect(summaryPrior([first, later, duplicate])).toBeUndefined();
  const mismatch = { ...later, unit: "other", valueInBaselineUnit: null, changeUnit: null };
  expect(labSeries([first, mismatch])?.points.map((p) => p.id)).toEqual(["first"]);
  expect(labHistory([first, mismatch]).rows[0]?.previous).toBeNull();
  expect(summaryPrior([first, { ...mismatch, changeFromBaseline: null }])).toBeUndefined();
});

it("keeps an unordered pair separate from previous values in the patient brief", () => {
  const patient = {
    id: "synthetic",
    name: "Synthetic",
    urn: "test",
    status: "active" as const,
    alsoWrittenAs: [],
    lastChatAt: null,
    dateOfBirth: null,
    sex: null,
    diagnoses: "",
  };
  const pair = (...rows: MedLab[]) =>
    verifiedResults({
      patient,
      notes: [],
      threads: [],
      draftLabs: 0,
      draftPlans: 0,
      upcomingPlans: [],
      verifiedLabs: rows.map((row) => ({
        ...row,
        patientId: patient.id,
        status: "verified" as const,
      })),
    })[0]!;
  const repeated = { ...first, id: "repeat" };
  expect(pair(first, repeated).sameDay?.id).toBe("first");
  expect(pair(first, repeated).previous).toBeUndefined();
  expect(pair(first, repeated, later).previous).toBeUndefined();
  expect(pair(first, { ...later, unit: "other" }).previous).toBeUndefined();
  expect(pair(first, { ...later, value: null }).previous).toBeUndefined();
  expect(pair(first, later).previous?.id).toBe("first");
});
