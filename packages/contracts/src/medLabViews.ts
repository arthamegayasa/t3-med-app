/** The doctor's display settings. No patient, report or result data is part of a preset. */
import * as Schema from "effect/Schema";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { EnvironmentAuthenticatedAuth, EnvironmentInternalError } from "./environmentHttp.ts";
import { EnvironmentScopeRequiredError } from "./environmentConnectHttp.ts";

export const MED_LAB_PRESET_LIMIT = 64;
export const MED_LAB_PRESET_NAME_LENGTH = 40;
export const MED_LAB_PRESET_TEST_LIMIT = 512;

const Key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/));
export const MedLabPreset = Schema.Struct({
  id: Key,
  name: Schema.String.check(Schema.isMaxLength(MED_LAB_PRESET_NAME_LENGTH)),
  testIds: Schema.Array(Key).check(Schema.isMaxLength(MED_LAB_PRESET_TEST_LIMIT)),
});
export type MedLabPreset = typeof MedLabPreset.Type;

export const MedLabViews = Schema.Struct({
  /** 0 means the initial templates have never been changed. */
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** null opens All Labs, "abnormal" opens flagged tests. */
  defaultId: Schema.NullOr(Key),
  presets: Schema.Array(MedLabPreset).check(Schema.isMaxLength(MED_LAB_PRESET_LIMIT)),
});
export type MedLabViews = typeof MedLabViews.Type;

export const MedLabViewSnapshot = Schema.Struct({
  views: MedLabViews,
  catalogue: Schema.Array(
    Schema.Struct({
      id: Key,
      name: Schema.String,
      /** Catalogue entries for display selection only, never used for numerical comparison. */
      labTestIds: Schema.Array(Schema.String),
    }),
  ),
});
export type MedLabViewSnapshot = typeof MedLabViewSnapshot.Type;

/** The editor and the server apply the same rules. A refusal never repeats user input. */
export function labViewsIssue(
  views: MedLabViews,
  catalogue: MedLabViewSnapshot["catalogue"],
): string | null {
  const ids = new Set(["abnormal"]);
  const names = new Set(["all labs", "abnormal results", "filter tests"]);
  const available = new Set(catalogue.map((test) => test.id));
  if (views.presets.length > MED_LAB_PRESET_LIMIT) {
    return `Keep at most ${MED_LAB_PRESET_LIMIT} lab presets.`;
  }
  for (const preset of views.presets) {
    const key = preset.name.trim().replace(/\s+/g, " ").toLowerCase();
    if (!key || names.has(key)) return "Enter a unique preset name.";
    if (preset.name.length > MED_LAB_PRESET_NAME_LENGTH || /[\r\n\t]/.test(preset.name)) {
      return `Use one line of up to ${MED_LAB_PRESET_NAME_LENGTH} characters.`;
    }
    if (ids.has(preset.id) || preset.id === "all" || preset.id === "manual") {
      return "Preset identifiers must be unique.";
    }
    ids.add(preset.id);
    names.add(key);
    if (!preset.testIds.length) return "Select at least one test.";
    if (preset.testIds.length > MED_LAB_PRESET_TEST_LIMIT) {
      return `Select at most ${MED_LAB_PRESET_TEST_LIMIT} tests.`;
    }
    if (
      new Set(preset.testIds).size !== preset.testIds.length ||
      preset.testIds.some((id) => !available.has(id))
    ) {
      return "Select each test once from the lab catalogue.";
    }
  }
  if (views.defaultId !== null && !ids.has(views.defaultId)) return "Choose an existing default.";
  return null;
}

export class MedLabViewsConflictError extends Schema.TaggedError<MedLabViewsConflictError>()(
  "MedLabViewsConflictError",
  {},
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return "Lab presets changed elsewhere. Reload the latest presets before editing again.";
  }
}

export class MedLabViewsInvalidError extends Schema.TaggedError<MedLabViewsInvalidError>()(
  "MedLabViewsInvalidError",
  { reason: Schema.String },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return this.reason;
  }
}

const headers = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
});
const readErrors = [EnvironmentScopeRequiredError, EnvironmentInternalError] as const;

export class MedLabViewsHttpApi extends HttpApiGroup.make("labViews")
  .add(
    HttpApiEndpoint.get("read", "/api/med/lab-views", {
      headers,
      success: MedLabViewSnapshot,
      error: readErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.put("save", "/api/med/lab-views", {
      headers,
      payload: MedLabViews,
      success: MedLabViews,
      error: [...readErrors, MedLabViewsConflictError, MedLabViewsInvalidError],
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}
