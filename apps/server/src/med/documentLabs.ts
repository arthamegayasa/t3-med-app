import { type MedDocumentLab, writtenNumberReadings } from "@t3tools/contracts/med";

import { resolveTest } from "./labs.ts";

const flags = new Map<string, MedDocumentLab["flag"]>([
  ["H", "high"],
  ["L", "low"],
  ["N", "normal"],
  ["HIGH", "high"],
  ["LOW", "low"],
  ["NORMAL", "normal"],
]);

const spaceRow =
  /^(.{1,80}?)\s+((?:[<>≤≥]=?\s*)?[+-]?\d[\d.,]*)\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?$/u;
const result = /^(?:[<>]=?|[≤≥])?\s*[+-]?\d+(?:[.,]\d+)*$/u;
const unitText = /^(?:(?:mg|g)?%|(?:[a-zµμ]+|x?10\^\d{1,2})?\/[a-zµμ]+)$/iu;
const rangeText = /^(?:[+-]?\d+(?:[.,]\d+)?\s*[-–]|[<>]=?|[≤≥])\s*[+-]?\d+(?:[.,]\d+)?$/u;

export function readDocumentLab(line: string): MedDocumentLab | null {
  const table = line.includes("|");
  const cells = table ? line.split("|").map((cell) => cell.trim()) : spaceRow.exec(line)?.slice(1);
  if (!cells || cells.length > 5) return null;
  const [testAsWritten, valueText, unit, range = "", marker = ""] = cells;
  if (!testAsWritten || !resolveTest(testAsWritten) || !valueText || !result.test(valueText)) {
    return null;
  }
  if (!unit || !unitText.test(unit)) return null;

  const flagOnly = !table && !marker && flags.has(range.toUpperCase());
  const referenceRange = flagOnly ? "" : range;
  const flagText = flagOnly ? range : marker;
  const flag = flags.get(flagText.toUpperCase()) ?? null;
  if ((referenceRange && !rangeText.test(referenceRange)) || (flagText && !flag)) return null;

  // Long digit strings can round to a different result even if the separators are clear.
  const readings =
    valueText.replace(/\D/gu, "").length <= 15 ? writtenNumberReadings(valueText) : [];
  return {
    testAsWritten,
    valueText,
    value: readings.length === 1 ? (readings[0] ?? null) : null,
    unit,
    referenceRange,
    flag,
    collected: "",
    lab: "",
  };
}
