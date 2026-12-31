/** T3 Med lab selection and the doctor's shared, patient-independent view settings. */
import {
  MED_LAB_PRESET_LIMIT,
  MED_LAB_PRESET_NAME_LENGTH,
  labViewsIssue,
  type MedLabPreset,
  type MedLabViewSnapshot,
  type MedLabViews,
} from "@t3tools/contracts/med";
import { ArrowDownIcon, ArrowUpIcon, SettingsIcon } from "lucide-react";
import { useId, useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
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
import { changeMed, medQuery, useMedMayChange, useMedQuery } from "./medData";
import { MedPage } from "./MedPage";
import { MedRowMenu } from "./MedRowMenu";

export const labViewsAtom = medQuery("lab-views", (client) =>
  client.labViews.read({ headers: {} }),
);

type Choice = { readonly id: string; readonly name: string };

function move<A>(items: ReadonlyArray<A>, index: number, step: number) {
  const copy = [...items];
  const [item] = copy.splice(index, 1);
  if (item !== undefined) copy.splice(index + step, 0, item);
  return copy;
}

function OrderButtons({
  name,
  index,
  count,
  onMove,
}: {
  readonly name: string;
  readonly index: number;
  readonly count: number;
  readonly onMove: (step: number) => void;
}) {
  return (
    <div className="flex shrink-0 gap-1">
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Move ${name} up`}
        disabled={index === 0}
        onClick={() => onMove(-1)}
      >
        <ArrowUpIcon aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Move ${name} down`}
        disabled={index + 1 === count}
        onClick={() => onMove(1)}
      >
        <ArrowDownIcon aria-hidden />
      </Button>
    </div>
  );
}

/** The manual picker uses only this patient's test groups. Preset editing uses the global catalogue. */
export function LabTestPicker({
  choices,
  selected,
  onChange,
  ordered = false,
}: {
  readonly choices: ReadonlyArray<Choice>;
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (ids: ReadonlyArray<string>) => void;
  readonly ordered?: boolean;
}) {
  const [search, setSearch] = useState("");
  const order = new Map(selected.map((id, index) => [id, index]));
  const query = search.trim().toLowerCase();
  const visible = choices.filter((choice) => choice.name.toLowerCase().includes(query));
  if (ordered) {
    visible.sort(
      (a, b) => (order.get(a.id) ?? selected.length) - (order.get(b.id) ?? selected.length),
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Input
        type="search"
        aria-label="Search tests"
        placeholder="Search tests"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        autoComplete="off"
      />
      <div className="flex flex-wrap items-center gap-1">
        <span role="status" className="mr-auto text-xs text-muted-foreground">
          {selected.length} selected
        </span>
        <Button variant="ghost" size="sm" onClick={() => onChange(choices.map(({ id }) => id))}>
          Select all
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onChange([])}>
          Clear all
        </Button>
      </div>
      <ul
        aria-label="Tests"
        className="m-0 max-h-[38dvh] list-none divide-y overflow-y-auto border-y p-0"
      >
        {visible.length === 0 ? (
          <li className="py-4 text-sm text-muted-foreground">No tests found.</li>
        ) : null}
        {visible.map(({ id, name }) => {
          const index = order.get(id);
          return (
            <li key={id} className="flex min-h-11 items-center gap-2 px-1 hover:bg-muted/40">
              <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  aria-label={name}
                  checked={index !== undefined}
                  onCheckedChange={(checked) =>
                    onChange(checked ? [...selected, id] : selected.filter((test) => test !== id))
                  }
                />
                <span className="wrap-anywhere">{name}</span>
              </label>
              {ordered && index !== undefined && !query ? (
                <OrderButtons
                  name={name}
                  index={index}
                  count={selected.length}
                  onMove={(step) => onChange(move(selected, index, step))}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PresetEditor({
  initial,
  views,
  catalogue,
  onChange,
  onCancel,
}: {
  readonly initial: MedLabPreset;
  readonly views: MedLabViews;
  readonly catalogue: MedLabViewSnapshot["catalogue"];
  readonly onChange: (views: MedLabViews) => void;
  readonly onCancel: () => void;
}) {
  const field = useId();
  const [name, setName] = useState(initial.name);
  const [testIds, setTestIds] = useState(initial.testIds);
  const preset = { id: initial.id, name: name.trim(), testIds };
  const exists = views.presets.some((entry) => entry.id === initial.id);
  const updated = {
    ...views,
    presets: exists
      ? views.presets.map((entry) => (entry.id === preset.id ? preset : entry))
      : [...views.presets, preset],
  };
  const issue = labViewsIssue(updated, catalogue);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{exists ? "Edit preset" : "New preset"}</DialogTitle>
          <DialogDescription>
            Select and order the tests. Keep patient information out of preset names.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={field}>Preset name</Label>
            <Input
              id={field}
              value={name}
              maxLength={MED_LAB_PRESET_NAME_LENGTH}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
            />
          </div>
          <LabTestPicker choices={catalogue} ordered selected={testIds} onChange={setTestIds} />
          {issue && name ? (
            <p role="status" className="text-sm text-warning-foreground">
              {issue}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={issue !== null} onClick={() => onChange(updated)}>
            Apply changes
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SettingsForm({
  snapshot,
  onClose,
  refresh,
  saving,
  setSaving,
}: {
  readonly snapshot: MedLabViewSnapshot;
  readonly onClose: () => void;
  readonly refresh: () => void;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
}) {
  // Keep the exact version the editor opened. A background refresh must never rebase an edit.
  const [opened, setOpened] = useState(snapshot.views);
  const [draft, setDraft] = useState(opened);
  const [editor, setEditor] = useState<MedLabPreset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const field = useId();
  const stale = draft.version !== snapshot.views.version;
  const full = draft.presets.length >= MED_LAB_PRESET_LIMIT;
  const names = new Map(snapshot.catalogue.map((test) => [test.id, test.name]));
  const defaults = [
    { value: "all", label: "All Labs" },
    { value: "abnormal", label: "Abnormal Results" },
    ...draft.presets.map(({ id, name }) => ({ value: id, label: name })),
  ];
  function remove(id: string) {
    setDraft({
      ...draft,
      defaultId: draft.defaultId === id ? null : draft.defaultId,
      presets: draft.presets.filter((entry) => entry.id !== id),
    });
  }
  async function save() {
    if (stale || saving) return;
    setSaving(true);
    setError(null);
    const result = await changeMed((client) =>
      client.labViews.save({ headers: {}, payload: draft }),
    );
    setSaving(false);
    if (result.ok) onClose();
    else setError(result.message);
  }
  return (
    <>
      <DialogPanel inert={saving}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={field}>Default lab view</Label>
          <Select
            items={defaults}
            value={draft.defaultId ?? "all"}
            onValueChange={(value) =>
              setDraft({ ...draft, defaultId: value === "all" ? null : value })
            }
          >
            <SelectTrigger id={field}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {defaults.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  <span className="wrap-anywhere">{label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Presets</h3>
          <Button
            variant="outline"
            size="sm"
            disabled={full}
            onClick={() => setEditor({ id: randomUUID(), name: "", testIds: [] })}
          >
            New preset
          </Button>
        </div>
        {full ? <p className="text-xs text-muted-foreground">Preset limit reached.</p> : null}
        <ul className="m-0 list-none divide-y p-0">
          {draft.presets.map((preset, index) => (
            <li key={preset.id} className="flex items-center gap-1 py-2">
              <button
                type="button"
                className="min-w-0 flex-1 cursor-pointer rounded-md py-1 text-left hover:underline"
                aria-label={`Edit ${preset.name}`}
                onClick={() => setEditor(preset)}
              >
                <span className="block text-sm font-medium wrap-anywhere">{preset.name}</span>
                <span className="block text-xs wrap-anywhere text-muted-foreground">
                  {preset.testIds.map((id) => names.get(id) ?? "Unavailable test").join(" · ")}
                </span>
              </button>
              <OrderButtons
                name={preset.name}
                index={index}
                count={draft.presets.length}
                onMove={(step) => setDraft({ ...draft, presets: move(draft.presets, index, step) })}
              />
              <MedRowMenu
                label={`Actions for ${preset.name}`}
                actions={[
                  { label: "Edit", onSelect: () => setEditor(preset) },
                  ...(full
                    ? []
                    : [
                        {
                          label: "Duplicate",
                          onSelect: () =>
                            setEditor({
                              ...preset,
                              id: randomUUID(),
                              name: `${preset.name.slice(0, MED_LAB_PRESET_NAME_LENGTH - 5)} copy`,
                            }),
                        },
                      ]),
                  { label: "Delete", onSelect: () => remove(preset.id) },
                ]}
              />
            </li>
          ))}
        </ul>
        {editor ? (
          <PresetEditor
            initial={editor}
            views={draft}
            catalogue={snapshot.catalogue}
            onChange={(next) => {
              setDraft(next);
              setEditor(null);
            }}
            onCancel={() => setEditor(null)}
          />
        ) : null}
      </DialogPanel>
      {stale || error ? (
        <div className="flex flex-wrap items-center gap-2 px-6 pb-3 text-sm">
          <p role="alert" className="flex-1 text-error-foreground">
            {stale
              ? "These presets changed elsewhere. Reload to discard your edits and see the latest version."
              : error}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (stale) {
                setOpened(snapshot.views);
                setDraft(snapshot.views);
                setError(null);
              }
              refresh();
            }}
          >
            {stale ? "Reload latest" : "Retry read"}
          </Button>
        </div>
      ) : null}
      <DialogFooter>
        <Button variant="outline" disabled={saving} onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={saving || stale || draft === opened} onClick={() => void save()}>
          {saving ? "Saving…" : "Save settings"}
        </Button>
      </DialogFooter>
    </>
  );
}

function LabViewSettingsDialog({ onClose }: { readonly onClose: () => void }) {
  const query = useMedQuery(labViewsAtom);
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>Lab presets</DialogTitle>
          <DialogDescription>
            Save settings to apply changes across patients and paired devices. Results stay
            unchanged.
          </DialogDescription>
        </DialogHeader>
        {query.data ? (
          <SettingsForm
            snapshot={query.data}
            onClose={onClose}
            refresh={query.refresh}
            saving={saving}
            setSaving={setSaving}
          />
        ) : (
          <DialogPanel>
            <MedPage.Query query={query}>{() => null}</MedPage.Query>
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function LabPresetSettings() {
  const mayChange = useMedMayChange();
  if (!mayChange) return null;
  return (
    <SettingsSection id="med-labs" title="Lab results">
      <SettingsRow
        title="Lab presets"
        description="Choose which tests appear together and which view opens first for all patients."
        control={<LabViewSettingsButton label="Edit presets" />}
      />
    </SettingsSection>
  );
}

export function LabViewSettingsButton({ label = "Settings" }: { label?: string }) {
  const [open, setOpen] = useState(false);
  const mayChange = useMedMayChange();
  if (!mayChange) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen(true)}
        aria-label="Lab preset settings"
      >
        <SettingsIcon aria-hidden /> {label}
      </Button>
      {open ? <LabViewSettingsDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}
