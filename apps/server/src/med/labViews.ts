/** One private doctor profile, shared by the desktop and its paired devices. */
import {
  MedHttpApi,
  MedLabViews,
  MedLabViewsConflictError,
  MedLabViewsInvalidError,
  labViewsIssue,
  type MedLabViewSnapshot,
} from "@t3tools/contracts/med";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { failEnvironmentInternal } from "../auth/http.ts";
import { requireReadScope, requireChangeScopes } from "./httpScopes.ts";
import * as MedDatabase from "./MedDatabase.ts";
import { TEST_IDS, testDisplayName } from "./labs.ts";

const lipids = ["cholesterol_total", "ldl", "hdl", "triglycerides"];
const glucose = [
  "glucose",
  "glucose_fasting",
  "glucose_random",
  "glucose_2h_postprandial",
  "hba1c",
];
const initial: MedLabViews = {
  version: 0,
  defaultId: null,
  presets: [
    {
      id: "cbc",
      name: "Complete Blood Count",
      testIds: [
        "hemoglobin",
        "hematocrit",
        "erythrocytes",
        "mcv",
        "mch",
        "mchc",
        "rdw",
        "leukocytes",
        "platelets",
      ],
    },
    { id: "lipids", name: "Lipid Panel", testIds: lipids },
    {
      id: "renal",
      name: "Renal Function",
      testIds: ["creatinine", "egfr", "urea", "bun", "uric_acid"],
    },
    {
      id: "liver",
      name: "Liver Function",
      testIds: [
        "sgot",
        "sgpt",
        "alp",
        "ggt",
        "bilirubin_total",
        "bilirubin_direct",
        "bilirubin_indirect",
        "albumin",
        "total_protein",
      ],
    },
    {
      id: "electrolytes",
      name: "Electrolytes",
      testIds: ["sodium", "potassium", "chloride", "calcium", "magnesium", "phosphate"],
    },
    { id: "diabetes", name: "Glucose and Diabetes", testIds: glucose },
    {
      id: "coagulation",
      name: "Coagulation",
      testIds: ["pt", "inr", "aptt", "fibrinogen", "d_dimer"],
    },
    { id: "thyroid", name: "Thyroid Function", testIds: ["tsh", "ft4", "ft3", "t4", "t3"] },
    {
      id: "vascular",
      name: "Vascular",
      testIds: [...lipids, ...glucose, "creatinine", "platelets"],
    },
    { id: "inflammation", name: "Inflammatory Markers", testIds: ["crp", "hs_crp", "esr"] },
  ],
};

// These additional whole names select rows by display only. They confer no conversions
// and never join histories, even when several entries are included by a single selection.
const otherNames: Readonly<Record<string, readonly [string, ...Array<string>]>> = {
  mcv: ["MCV", "Mean corpuscular volume"],
  mch: ["MCH", "Mean corpuscular hemoglobin"],
  mchc: ["MCHC", "Mean corpuscular hemoglobin concentration"],
  rdw: ["RDW", "Red cell distribution width"],
  egfr: ["eGFR", "Estimated glomerular filtration rate"],
  alp: ["ALP", "Alkaline phosphatase", "Fosfatase alkali"],
  ggt: ["GGT", "Gamma GT", "Gamma-GT"],
  glucose: ["Glucose", "Glukosa", "Glukosa darah", "Blood glucose"],
  pt: ["PT", "Prothrombin time", "Waktu protrombin"],
  inr: ["INR", "International normalized ratio"],
  aptt: ["aPTT", "Activated partial thromboplastin time"],
  fibrinogen: ["Fibrinogen"],
  d_dimer: ["D-dimer", "D dimer"],
  tsh: ["TSH", "Thyroid stimulating hormone"],
  ft3: ["Free T3", "FT3"],
  ft4: ["Free T4", "FT4"],
  t3: ["T3", "Total T3"],
  t4: ["T4", "Total T4"],
  crp: ["CRP", "C-reactive protein"],
  hs_crp: ["hs-CRP", "hsCRP", "High sensitivity CRP"],
  esr: ["ESR", "Erythrocyte sedimentation rate", "LED", "Laju endap darah"],
};
const displayKeys = new Map(
  Object.entries(otherNames).flatMap(([id, names]) =>
    names.map((name) => [name.toLowerCase(), id] as const),
  ),
);

class LabViewsStorageError extends Schema.TaggedError<LabViewsStorageError>()(
  "LabViewsStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}
const storageError = (operation: string) => (cause: unknown) =>
  new LabViewsStorageError({ operation, cause });

export class LabViews extends Context.Service<
  LabViews,
  {
    readonly read: () => Effect.Effect<MedLabViewSnapshot, LabViewsStorageError>;
    readonly save: (
      input: MedLabViews,
    ) => Effect.Effect<
      MedLabViews,
      LabViewsStorageError | MedLabViewsConflictError | MedLabViewsInvalidError
    >;
  }
>()("t3/med/labViews") {}

const Settings = Schema.fromJsonString(
  Schema.Struct({
    defaultId: MedLabViews.fields.defaultId,
    presets: MedLabViews.fields.presets,
  }),
);
const decodeSettings = Schema.decodeUnknownEffect(Settings);
const encodeSettings = Schema.encodeEffect(Settings);

const make = Effect.gen(function* () {
  const sql = yield* MedDatabase.MedDatabase;
  const catalogue = Effect.fn("LabViews.catalogue")(function* () {
    const tests = new Map<string, { id: string; name: string; labTestIds: Array<string> }>();
    for (const id of TEST_IDS) {
      tests.set(id, { id, name: testDisplayName(id) ?? id, labTestIds: [] });
    }
    for (const [id, [name]] of Object.entries(otherNames)) {
      tests.set(id, { id, name, labTestIds: [] });
    }
    const extra = yield* sql<{ readonly id: string; readonly name: string }>`
      SELECT id, name FROM lab_tests WHERE test_id IS NULL
    `.pipe(Effect.mapError(storageError("catalogue")));
    for (const row of extra) {
      const id = displayKeys.get(row.name.trim().toLowerCase()) ?? `catalogue_${row.id}`;
      const test = tests.get(id);
      if (test) test.labTestIds.push(row.id);
      else tests.set(id, { id, name: row.name, labTestIds: [row.id] });
    }
    return [...tests.values()].toSorted((a, b) => a.name.localeCompare(b.name, "en"));
  });

  const read = Effect.fn("LabViews.read")(function* () {
    const [row] = yield* sql<{ readonly version: number; readonly settings: string }>`
      SELECT version, settings FROM med_lab_views WHERE id = 1
    `.pipe(Effect.mapError(storageError("read")));
    const views = row
      ? {
          version: row.version,
          ...(yield* decodeSettings(row.settings).pipe(Effect.mapError(storageError("decode")))),
        }
      : initial;
    return { views, catalogue: yield* catalogue() };
  });

  const save = Effect.fn("LabViews.save")(function* (input: MedLabViews) {
    const issue = labViewsIssue(input, yield* catalogue());
    if (issue) return yield* new MedLabViewsInvalidError({ reason: issue });
    const selection = {
      defaultId: input.defaultId,
      presets: input.presets.map(({ id, name, testIds }) => ({ id, name: name.trim(), testIds })),
    };
    const settings = yield* encodeSettings(selection).pipe(Effect.mapError(storageError("encode")));
    // Compare and write in one statement. Only a reader of version zero may insert.
    const [written] = yield* (
      input.version === 0
        ? sql<{ readonly version: number }>`
          INSERT INTO med_lab_views (id, version, settings) VALUES (1, 1, ${settings})
          ON CONFLICT (id) DO NOTHING RETURNING version`
        : sql<{ readonly version: number }>`
          UPDATE med_lab_views SET settings = ${settings}, version = version + 1
          WHERE id = 1 AND version = ${input.version} RETURNING version`
    ).pipe(Effect.mapError(storageError("save")));
    if (!written) return yield* new MedLabViewsConflictError({});
    return { ...selection, version: written.version };
  });
  return LabViews.of({ read, save });
});

export const layer = Layer.effect(LabViews, make);

const failStorage = () => failEnvironmentInternal("internal_error");

export const layerLabViews = HttpApiBuilder.group(
  MedHttpApi,
  "labViews",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* LabViews;
    return handlers
      .handle(
        "read",
        Effect.fn("med.labViews.read")(function* (args) {
          yield* requireReadScope(args.endpoint.identifier);
          return yield* service
            .read()
            .pipe(Effect.catchTags({ LabViewsStorageError: failStorage }));
        }),
      )
      .handle(
        "save",
        Effect.fn("med.labViews.save")(function* (args) {
          yield* requireChangeScopes(args.endpoint.identifier);
          return yield* service
            .save(args.payload)
            .pipe(Effect.catchTags({ LabViewsStorageError: failStorage }));
        }),
      );
  }),
).pipe(Layer.provide(layer));
