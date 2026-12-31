import {
  MED_DOCUMENT_MAX_LABS,
  type MedDocumentLab,
  writtenNumberReadings,
} from "@t3tools/contracts/med";
import { useId, useState } from "react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { randomUUID } from "../lib/utils";

export interface DraftRow {
  readonly id: string;
  readonly selected: boolean;
  readonly lab: MedDocumentLab;
}
const flags = [
  { label: "No flag", value: "" },
  { label: "High", value: "high" },
  { label: "Low", value: "low" },
  { label: "Normal", value: "normal" },
] as const;

function Draft({
  row,
  index,
  update,
  remove,
}: {
  row: DraftRow;
  index: number;
  update: (row: DraftRow) => void;
  remove: () => void;
}) {
  const id = useId();
  const { lab, selected } = row;
  function edit(fields: Partial<MedDocumentLab>) {
    update({ ...row, lab: { ...lab, ...fields } });
  }
  function result(valueText: string) {
    const readings = writtenNumberReadings(valueText);
    edit({
      valueText,
      value:
        readings.length === 1 && valueText.replace(/\D/gu, "").length <= 15
          ? (readings[0] ?? null)
          : null,
    });
  }
  return (
    <fieldset className="min-w-0 space-y-2 border-t py-3">
      <legend className="sr-only">Draft {index + 1}</legend>
      <div className="flex items-center justify-between gap-2">
        <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 font-medium">
          <Checkbox
            checked={selected}
            onCheckedChange={(value) => update({ ...row, selected: value })}
          />
          <span className="wrap-anywhere">
            Include {lab.testAsWritten || "new result"} · {index + 1}
          </span>
        </label>
        <Button
          size="sm-touch"
          variant="ghost"
          aria-label={`Remove draft ${index + 1}`}
          onClick={remove}
        >
          Remove
        </Button>
      </div>
      {!selected ? (
        <p className="text-muted-foreground wrap-anywhere">
          {[
            lab.valueText,
            lab.unit,
            lab.flag,
            lab.referenceRange,
            lab.collected,
            lab.lab,
            lab.drawRef,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : (
        <div className="grid min-w-0 grid-cols-2 gap-3">
          <label className="col-span-2 min-w-0 sm:col-span-1">
            Test as written
            <Input
              autoComplete="off"
              maxLength={256}
              value={lab.testAsWritten}
              onChange={(e) => edit({ testAsWritten: e.target.value })}
            />
          </label>
          <label className="min-w-0">
            Result as written
            <Input
              autoComplete="off"
              maxLength={256}
              value={lab.valueText}
              onChange={(e) => result(e.target.value)}
            />
          </label>
          <label className="min-w-0">
            Unit
            <Input
              autoComplete="off"
              maxLength={128}
              value={lab.unit}
              onChange={(e) => edit({ unit: e.target.value })}
            />
          </label>
          <label className="min-w-0">
            Reference range
            <Input
              autoComplete="off"
              maxLength={512}
              value={lab.referenceRange}
              onChange={(e) => edit({ referenceRange: e.target.value })}
            />
          </label>
          <div className="flex min-w-0 flex-col">
            <label htmlFor={id}>Flag</label>
            <Select
              items={flags}
              value={lab.flag ?? ""}
              onValueChange={(value) =>
                edit({ flag: flags.find((f) => f.value === value)?.value || null })
              }
            >
              <SelectTrigger id={id}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {flags.map((flag) => (
                  <SelectItem key={flag.value} value={flag.value}>
                    {flag.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <label className="col-span-2 min-w-0 sm:col-span-1">
            Collected
            <Input
              type="date"
              value={lab.collected}
              onChange={(e) => edit({ collected: e.target.value })}
            />
          </label>
          <label className="col-span-2 min-w-0 sm:col-span-1">
            Laboratory
            <Input
              autoComplete="off"
              maxLength={256}
              value={lab.lab}
              onChange={(e) => edit({ lab: e.target.value })}
            />
          </label>
          <label className="col-span-2 min-w-0">
            Draw reference (optional)
            <Input
              autoComplete="off"
              maxLength={64}
              value={lab.drawRef ?? ""}
              onChange={(e) => edit({ drawRef: e.target.value })}
            />
          </label>
        </div>
      )}
      {selected && lab.valueText && (
        <p className="text-xs text-muted-foreground">
          {lab.value === null
            ? "Text only · No number used for comparison."
            : `Number for comparison · ${lab.value}`}
        </p>
      )}
      {selected && (!lab.testAsWritten.trim() || !lab.valueText.trim() || !lab.collected) && (
        <p className="text-warning-foreground">Enter the test, result and collection date.</p>
      )}
    </fieldset>
  );
}

export function MedDocumentDrafts({
  rows,
  onChange,
}: {
  rows: readonly DraftRow[];
  onChange: (rows: readonly DraftRow[]) => void;
}) {
  const [date, setDate] = useState("");
  const selected = rows.filter((row) => row.selected);
  return (
    <section aria-label="Draft results" className="min-w-0 space-y-2">
      <h3 className="font-medium">Lab drafts · {selected.length} selected</h3>
      <p className="text-muted-foreground">
        Select a row to edit it. Check each value against the original. Verify selected results
        separately after saving. For repeated draws, enter a different sample ID or collection time
        from the report for each draw.
      </p>
      {rows.length > 1 && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0">
            Collection date
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <Button
            variant="outline"
            disabled={!date || !selected.some((row) => !row.lab.collected)}
            onClick={() =>
              onChange(
                rows.map((row) =>
                  row.selected && !row.lab.collected
                    ? { ...row, lab: { ...row.lab, collected: date } }
                    : row,
                ),
              )
            }
          >
            Fill selected blanks
          </Button>
        </div>
      )}
      {rows.map((row, index) => (
        <Draft
          key={row.id}
          index={index}
          row={row}
          update={(next) =>
            onChange(rows.map((current) => (current.id === row.id ? next : current)))
          }
          remove={() => onChange(rows.filter((current) => current.id !== row.id))}
        />
      ))}
      <Button
        variant="outline"
        disabled={rows.length >= MED_DOCUMENT_MAX_LABS}
        onClick={() =>
          onChange([
            ...rows,
            {
              id: randomUUID(),
              selected: true,
              lab: {
                testAsWritten: "",
                valueText: "",
                value: null,
                unit: "",
                referenceRange: "",
                flag: null,
                collected: "",
                lab: "",
              },
            },
          ])
        }
      >
        Add draft row
      </Button>
    </section>
  );
}
