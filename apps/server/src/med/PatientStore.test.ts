import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { urnKey, writtenNumberReadings } from "@t3tools/contracts/med";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-store-test-" });
    return PatientStore.layer.pipe(
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
    );
  }),
);

const failureTag = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "succeeded" as const }),
  );

// The tag of a refused input and the field it names.
const refusedField = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.match({
      onFailure: (error) => [error._tag, "field" in error ? error.field : undefined],
      onSuccess: () => ["succeeded", undefined],
    }),
  );

const chatNote = (
  store: PatientStore.PatientStore["Service"],
  patientId: string | null,
  threadId = "thread-1",
) => store.upsertThreadNote({ threadId, patientId, title: "Visit", date: "2026-11-11" });

type Store = PatientStore.PatientStore["Service"];

const uncomparedDraft = {
  status: "draft",
  isBaseline: false,
  baseline: null,
  valueInBaselineUnit: null,
  changeFromBaseline: null,
  changePercent: null,
  changeUnit: null,
  notCompared: null,
} as const;

// Review only the shown versions from one note. Read back in filing order, even for backdated results.
const verifyLabs = Effect.fnUntraced(function* (
  store: Store,
  labs: ReadonlyArray<PatientStore.Lab>,
) {
  assert.isNotEmpty(labs);
  for (const lab of labs) assert.deepInclude(lab, uncomparedDraft);
  const { sourceNoteId, patientId } = labs[0]!;
  const verified = yield* store.verifyNote(sourceNoteId, { labs, plans: [] });
  assert.sameMembers(
    [...verified.labIds],
    labs.map((lab) => lab.id),
  );
  const current = yield* store.listLabs({ patientId: patientId!, sourceNoteId });
  return labs.map(({ id }) => {
    const row = current.find((lab) => lab.id === id)!;
    assert.strictEqual(row.status, "verified");
    return row;
  });
});

const confirmLink = Effect.fnUntraced(function* (
  store: Store,
  threadId: string,
  patientId: string,
) {
  const { reviewVersion } = yield* store.getPatient(patientId);
  const { threadVersion } = yield* store.getThreadIdentity(threadId);
  return yield* store.confirmIdentity({
    threadId,
    threadVersion,
    target: { patientId, patientVersion: reviewVersion },
  });
});

const unlink = Effect.fnUntraced(function* (store: Store, threadId: string) {
  const { patient, threadVersion } = yield* store.getThreadIdentity(threadId);
  yield* store.unlinkThread({
    threadId,
    threadVersion: threadVersion!,
    patientId: patient!.id,
    patientVersion: patient!.reviewVersion,
  });
});

const assignInbox = Effect.fnUntraced(function* (store: Store, noteId: string, patientId: string) {
  const source = (yield* store.listNeedsYou()).inbox.find((note) => note.id === noteId)!;
  const { threadId, reviewVersion: noteVersion } = source;
  const threadVersion =
    threadId === null ? null : (yield* store.getThreadIdentity(threadId)).threadVersion;
  const { reviewVersion: patientVersion } = yield* store.getPatient(patientId);
  const assigned = yield* store.confirmIdentity({
    threadId,
    threadVersion,
    noteId,
    noteVersion,
    target: { patientId, patientVersion },
  });
  return (yield* store.getPatientRecord({ patientId })).notes.find(
    (note) => note.id === assigned.noteId,
  )!;
});

const fileLinked = (
  store: Store,
  input: Parameters<Store["fileFromThread"]>[0] & { readonly patientId: string },
) =>
  confirmLink(store, input.threadId, input.patientId).pipe(
    Effect.andThen(store.fileFromThread(input)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PatientStore", (it) => {
  it("builds the same URN key however the URN is punctuated", () => {
    assert.strictEqual(urnKey("00-12-34-56"), "00123456");
    assert.strictEqual(urnKey("00123456"), "00123456");
    assert.strictEqual(urnKey(" rm.12/ab "), "RM12AB");
  });

  it.effect("finds a patient by URN on an exact key match only", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan Sudarma", urn: "00-12-34-56" });

      assert.strictEqual(wayan.status, "new");
      assert.strictEqual(wayan.urn, "00-12-34-56");
      assert.strictEqual(wayan.urnKey, "00123456");
      assert.deepStrictEqual(
        Option.map(yield* store.findPatientByUrn("00123456"), (patient) => patient.id),
        Option.some(wayan.id),
      );
      assert.isTrue(Option.isNone(yield* store.findPatientByUrn("0012345")));
      assert.isTrue(Option.isNone(yield* store.findPatientByUrn("001234567")));
      assert.isTrue(Option.isNone(yield* store.findPatientByUrn("Wayan Sudarma")));
      assert.isTrue(Option.isNone(yield* store.findPatientByUrn("--")));
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses a second patient with the same URN key and allows many without a URN", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      yield* store.createPatient({ name: "Wayan Sudarma", urn: "00-12-34-56" });
      const made = yield* store.createPatient({ name: "Made" });
      yield* store.createPatient({ name: "Ketut" });

      assert.strictEqual(
        yield* failureTag(store.createPatient({ name: "Someone else", urn: "00 12 34 56" })),
        "PatientUrnTakenError",
      );
      assert.strictEqual(
        yield* failureTag(store.updatePatient(made.id, { urn: "00123456" })),
        "PatientUrnTakenError",
      );
      assert.strictEqual(made.urnKey, null);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("searches by name and by other spellings without regard to case", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({
        name: "I Wayan Sudarma",
        alsoWrittenAs: ["Pak Yan"],
      });
      yield* store.createPatient({ name: "Ni Made Ayu" });
      const ids = (query: string) =>
        store
          .searchPatients(query)
          .pipe(Effect.map((patients) => patients.map((patient) => patient.id)));

      assert.deepStrictEqual(yield* ids("sudar"), [wayan.id]);
      assert.deepStrictEqual(yield* ids("PAK YAN"), [wayan.id]);
      assert.deepStrictEqual(yield* ids("  wayan "), [wayan.id]);
      assert.deepStrictEqual(yield* ids("ketut"), []);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("matches a patient by URN only and offers a name's patients as candidates", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({
        name: "I Wayan Sudarma",
        urn: "00-12-34-56",
        alsoWrittenAs: ["Pak Yan"],
      });
      const arta = yield* store.createPatient({ name: "Wayan Arta" });
      const found = (query: Parameters<typeof store.findPatient>[0]) =>
        store.findPatient(query).pipe(
          Effect.map(({ match, candidates }) => ({
            match: Option.getOrNull(Option.map(match, (patient) => patient.id)),
            candidates: candidates.map((patient) => patient.id),
          })),
        );

      assert.deepStrictEqual(yield* found({ urn: "00123456" }), {
        match: wayan.id,
        candidates: [],
      });
      assert.strictEqual(
        yield* failureTag(found({ urn: "00123456", name: "Arta" })),
        "PatientIdentityMismatchError",
      );
      assert.deepStrictEqual(yield* found({ urn: "99", name: "wayan" }), {
        match: null,
        candidates: [wayan.id, arta.id],
      });
      assert.deepStrictEqual(yield* found({ name: "pak yan" }), {
        match: null,
        candidates: [wayan.id],
      });
      assert.deepStrictEqual(yield* found({ urn: "99" }), { match: null, candidates: [] });
      assert.deepStrictEqual(yield* refusedField(store.findPatient({ urn: " ", name: "" })), [
        "BlankFieldError",
        "urn or name",
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lists patients by their last chat, falling back to when they were created", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const first = yield* store.createPatient({ name: "First" });
      yield* TestClock.adjust(Duration.minutes(1));
      const second = yield* store.createPatient({ name: "Second" });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* store.createPatient({ name: "Third" });
      // A patient's last chat: the latest change to a note of theirs or to a thread's link to them.
      const lastChats = store
        .listPatients()
        .pipe(
          Effect.map((patients) => patients.map((patient) => [patient.name, patient.lastChatAt])),
        );
      assert.deepStrictEqual(yield* lastChats, [
        ["Third", null],
        ["Second", null],
        ["First", null],
      ]);

      yield* TestClock.adjust(Duration.minutes(1));
      const note = yield* store.upsertThreadNote({
        threadId: "thread-1",
        patientId: first.id,
        title: "Follow-up",
        date: "2026-11-11",
      });
      assert.deepStrictEqual(yield* lastChats, [
        ["First", note.updatedAt],
        ["Third", null],
        ["Second", null],
      ]);

      // A chat that files nothing still counts: its thread's link is the patient's last chat.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* store.findPatientFromThread({ threadId: "thread-2", name: "second" });
      assert.deepStrictEqual((yield* lastChats)[2], ["Second", null]);
      yield* confirmLink(store, "thread-2", second.id);
      const linkedAt = (yield* store.getPatientHome(second.id)).threads[0]?.linkedAt;
      assert.isTrue(linkedAt !== undefined && linkedAt > note.updatedAt);
      assert.deepStrictEqual(yield* lastChats, [
        ["Second", linkedAt],
        ["First", note.updatedAt],
        ["Third", null],
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("updates only the fields given and keeps the URN key in step with the URN", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const created = yield* store.createPatient({ name: "Wayan", urn: "A-1", sex: "male" });
      const updated = yield* store.updatePatient(created.id, {
        name: "I Wayan Sudarma",
        urn: "b 22",
        dateOfBirth: "1961-03-04",
        diagnoses: "Ischaemic stroke",
        status: "archived",
      });

      assert.deepInclude(updated, {
        id: created.id,
        name: "I Wayan Sudarma",
        urn: "b 22",
        urnKey: "B22",
        sex: "male",
        dateOfBirth: "1961-03-04",
        diagnoses: "Ischaemic stroke",
        status: "archived",
      });
      assert.isTrue(Option.isNone(yield* store.findPatientByUrn("A1")));
      assert.deepInclude(yield* store.updatePatient(created.id, { urn: null }), {
        urn: null,
        urnKey: null,
      });
      assert.deepStrictEqual(
        (yield* store.updatePatient(created.id, { name: "Wayan Sudarma", addSpelling: "Pak Yan" }))
          .alsoWrittenAs,
        ["Wayan", "I Wayan Sudarma", "Pak Yan"],
      );
      assert.strictEqual(
        yield* failureTag(store.updatePatient("missing", { name: "Nobody" })),
        "PatientNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("adds a spelling once, whatever its case, and never the name itself", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan Sudarma" });
      yield* store.addPatientSpelling(patient.id, "W. Sudarma");
      yield* store.addPatientSpelling(patient.id, " w. sudarma ");
      yield* store.addPatientSpelling(patient.id, "WAYAN SUDARMA");
      const spelled = yield* store.addPatientSpelling(patient.id, "Pak Yan");

      assert.deepStrictEqual(spelled.alsoWrittenAs, ["W. Sudarma", "Pak Yan"]);
      assert.deepStrictEqual((yield* store.getPatient(patient.id)).alsoWrittenAs, [
        "W. Sudarma",
        "Pak Yan",
      ]);

      // The doctor's own list replaces the spellings, and wins over the old name a rename keeps.
      const edit = (fields: Parameters<Store["updatePatient"]>[1]) =>
        store
          .updatePatient(patient.id, fields)
          .pipe(Effect.map(({ name, alsoWrittenAs }) => [name, ...alsoWrittenAs]));
      assert.deepStrictEqual(
        yield* edit({ alsoWrittenAs: ["Pak Yan", " pak  yan ", "Wayan Sudarma", "", "Yan"] }),
        ["Wayan Sudarma", "Pak Yan", "Yan"],
      );
      assert.deepStrictEqual(yield* edit({ name: "I Wayan Sudarma", alsoWrittenAs: [] }), [
        "I Wayan Sudarma",
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("marks a patient's first result as baseline and compares later ones with it", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const target = {
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
      };
      const initial = yield* store.fileLabs({
        ...target,
        results: [{ testAsWritten: "LDL", value: 162, unit: "mg/dL", collected: "2026-01-10" }],
      });
      const next = yield* store.fileLabs({
        ...target,
        results: [
          { testAsWritten: "Kolesterol LDL", value: 78, unit: "mg/dl", collected: "2026-04-10" },
        ],
      });

      const [first, later] = yield* verifyLabs(store, [...initial, ...next]);
      assert.deepInclude(first, {
        patientId: patient.id,
        testId: "ldl",
        status: "verified",
        isBaseline: true,
        valueInBaselineUnit: null,
        changeFromBaseline: null,
        changePercent: null,
      });
      assert.deepInclude(later, {
        labTestId: first!.labTestId,
        testAsWritten: "Kolesterol LDL",
        unit: "mg/dl",
        status: "verified",
        isBaseline: false,
        valueInBaselineUnit: 78,
      });
      // Worked by hand: 78 - 162 = -84; -84 / 162 = -51.9 %.
      assert.closeTo(later!.changeFromBaseline!, -84, 1e-9);
      assert.closeTo(later!.changePercent!, -51.9, 0.1);
      assert.deepStrictEqual(
        (yield* store.listLabTests()).map(({ name, testId, alsoWrittenAs }) => ({
          name,
          testId,
          alsoWrittenAs,
        })),
        [{ name: "LDL", testId: "ldl", alsoWrittenAs: ["Kolesterol LDL"] }],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("converts a later result to the baseline's unit before comparing", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const drafts = yield* store.fileLabs({
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
        results: [
          { testAsWritten: "LDL", value: 190, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 2.6, unit: "mmol/L", collected: "2026-04-10" },
        ],
      });

      const [, later] = yield* verifyLabs(store, drafts);
      // Published pair: 2.6 mmol/L is 100 mg/dL; 100 - 190 = -90; -90 / 190 = -47.4 %.
      assert.closeTo(later!.valueInBaselineUnit!, 100, 1);
      assert.closeTo(later!.changeFromBaseline!, -90, 1);
      assert.closeTo(later!.changePercent!, -47.4, 0.6);
      assert.strictEqual(later!.value, 2.6);
      assert.strictEqual(later!.unit, "mmol/L");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("leaves the comparison empty when no verified conversion exists", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const drafts = yield* store.fileLabs({
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
        results: [
          { testAsWritten: "LDL", value: 162, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 2.0, unit: "g/L", collected: "2026-02-10" },
          { testAsWritten: "Kreatinin (urin)", value: 100, unit: "mg/dL", collected: "2026-01-10" },
          {
            testAsWritten: "Kreatinin (urin)",
            value: 8.8,
            unit: "mmol/L",
            collected: "2026-02-10",
          },
          {
            testAsWritten: "kreatinin  (URIN)",
            value: 120,
            unit: "mg/dL",
            collected: "2026-03-10",
          },
        ],
      });
      const labs = yield* verifyLabs(store, drafts);
      const comparison = labs.map((lab) => [
        lab.isBaseline,
        lab.valueInBaselineUnit,
        lab.changeFromBaseline,
        lab.changePercent,
      ]);

      assert.deepStrictEqual(comparison, [
        [true, null, null, null],
        [false, null, null, null],
        [true, null, null, null],
        [false, null, null, null],
        [false, 120, 20, 20],
      ]);
      assert.strictEqual(labs[2]!.testId, null);
      assert.strictEqual(labs[4]!.labTestId, labs[2]!.labTestId);
      assert.notStrictEqual(labs[2]!.labTestId, labs[0]!.labTestId);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lets an older result take over as baseline and recomputes the other rows", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const target = {
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
      };
      const original = yield* store.fileLabs({
        ...target,
        results: [
          { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" },
          { testAsWritten: "LDL", value: 80, unit: "mg/dL", collected: "2026-06-10" },
        ],
      });
      yield* verifyLabs(store, original);
      const backdated = yield* store.fileLabs({
        ...target,
        results: [{ testAsWritten: "LDL", value: 200, unit: "mg/dL", collected: "2026-01-10" }],
      });

      assert.deepStrictEqual(
        (yield* store.listLabs({ patientId: patient.id })).map((lab) => [
          lab.status,
          lab.isBaseline,
          lab.changeFromBaseline,
          lab.changePercent,
        ]),
        [
          ["draft", false, null, null],
          ["verified", true, null, null],
          ["verified", false, -20, -20],
        ],
      );
      const [older] = yield* verifyLabs(store, backdated);
      assert.isTrue(older!.isBaseline);
      assert.deepStrictEqual(
        (yield* store.listLabs({ patientId: patient.id })).map((lab) => [
          lab.collected,
          lab.isBaseline,
          lab.valueInBaselineUnit,
          lab.changeFromBaseline,
          lab.changePercent,
        ]),
        [
          ["2026-01-10", true, null, null, null],
          ["2026-04-10", false, 100, -100, -50],
          ["2026-06-10", false, 80, -120, -60],
        ],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("takes the earliest numeric result of one batch as baseline", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const drafts = yield* store.fileLabs({
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
        results: [
          { testAsWritten: "LDL", value: null, valueText: "hemolysed", collected: "2026-03-01" },
          { testAsWritten: "LDL", value: 150, unit: "mg/dL", collected: "2026-05-01" },
          {
            testAsWritten: "LDL",
            value: 160,
            valueText: "160.0",
            unit: "mg/dL",
            collected: "2026-04-01",
          },
        ],
      });

      const labs = yield* verifyLabs(store, drafts);
      assert.deepStrictEqual(
        labs.map((lab) => [
          lab.valueText,
          lab.isBaseline,
          lab.changeFromBaseline,
          lab.changePercent,
        ]),
        [
          ["hemolysed", false, null, null],
          ["150", false, -10, -6.25],
          ["160.0", true, null, null],
        ],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("never shares a baseline between tests or between patients", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const wayanLabs = yield* store.fileLabs({
        patientId: wayan.id,
        sourceNoteId: (yield* chatNote(store, wayan.id)).id,
        results: [
          { testAsWritten: "GDP", value: 100, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "GDS", value: 180, unit: "mg/dL", collected: "2026-02-10" },
        ],
      });
      const madeLabs = yield* store.fileLabs({
        patientId: made.id,
        sourceNoteId: (yield* chatNote(store, made.id)).id,
        results: [{ testAsWritten: "GDP", value: 90, unit: "mg/dL", collected: "2026-03-10" }],
      });

      const filed = yield* verifyLabs(store, wayanLabs);
      const [other] = yield* verifyLabs(store, madeLabs);
      assert.deepStrictEqual(
        filed.map((lab) => [lab.testId, lab.isBaseline]),
        [
          ["glucose_fasting", true],
          ["glucose_random", true],
        ],
      );
      assert.isTrue(other!.isBaseline);
      assert.strictEqual(other!.labTestId, filed[0]!.labTestId);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files Inbox results as written, with no baseline", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const note = yield* store.upsertThreadNote({
        threadId: "thread-1",
        patientId: null,
        title: "Unknown patient",
        date: "2026-11-11",
      });
      const [lab] = yield* store.fileLabs({
        patientId: null,
        sourceNoteId: note.id,
        results: [
          {
            testAsWritten: "HbA1c",
            value: 6.5,
            valueText: "6.50",
            unit: "%",
            referenceRange: "< 5.7",
            flag: "high",
            collected: "2026-11-10",
            lab: "Prodia",
          },
        ],
      });

      assert.deepInclude(lab, {
        patientId: null,
        testId: "hba1c",
        testName: "HbA1c",
        value: 6.5,
        valueText: "6.50",
        unit: "%",
        referenceRange: "< 5.7",
        flag: "high",
        collected: "2026-11-10",
        lab: "Prodia",
        sourceNoteId: note.id,
        status: "draft",
        isBaseline: false,
        valueInBaselineUnit: null,
        changeFromBaseline: null,
        changePercent: null,
      });
      assert.deepStrictEqual(yield* store.listLabs({ inbox: true, sourceNoteId: note.id }), [lab!]);

      // Two Inbox sheets may be two patients': the same test in both never shares a baseline.
      yield* store.fileLabs({
        patientId: null,
        sourceNoteId: (yield* chatNote(store, null, "thread-2")).id,
        results: [{ testAsWritten: "HbA1c", value: 9.1, unit: "%", collected: "2026-11-01" }],
      });
      assert.deepStrictEqual(
        (yield* store.listLabs({ inbox: true })).map((row) => [
          row.collected,
          row.isBaseline,
          row.valueInBaselineUnit,
          row.changeFromBaseline,
          row.changePercent,
        ]),
        [
          ["2026-11-01", false, null, null, null],
          ["2026-11-10", false, null, null, null],
        ],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files nothing when one result of the batch is refused, and names the field", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const note = yield* chatNote(store, patient.id);
      const inbox = yield* chatNote(store, null);
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-01-10" };
      const target = { patientId: patient.id, sourceNoteId: note.id };
      const filing = (input: object) =>
        refusedField(store.fileLabs({ ...target, results: [ldl], ...input }));
      const second = (result: object) => filing({ results: [ldl, { ...ldl, ...result }] });

      assert.deepStrictEqual(yield* second({ flag: "critical" }), [
        "InvalidChoiceError",
        "results[1].flag",
      ]);
      assert.deepStrictEqual(yield* second({ collected: "10/01/2026" }), [
        "InvalidDateError",
        "results[1].collected",
      ]);
      for (const testAsWritten of ["", "   "]) {
        assert.deepStrictEqual(yield* second({ testAsWritten }), [
          "BlankFieldError",
          "results[1].testAsWritten",
        ]);
      }
      for (const result of [
        { value: null },
        { value: null, valueText: "  " },
        { value: Number.NaN },
        { value: Number.POSITIVE_INFINITY, valueText: "> 1000" },
        { value: "100" },
      ]) {
        assert.deepStrictEqual(yield* second(result), ["InvalidLabValueError", "results[1].value"]);
      }
      for (const sourceNoteId of [undefined, " "]) {
        assert.deepStrictEqual(yield* filing({ sourceNoteId }), [
          "BlankFieldError",
          "sourceNoteId",
        ]);
      }
      assert.strictEqual((yield* filing({ patientId: "missing" }))[0], "PatientNotFoundError");
      assert.strictEqual((yield* filing({ sourceNoteId: "missing" }))[0], "NoteNotFoundError");
      assert.strictEqual(
        (yield* filing({ sourceNoteId: inbox.id }))[0],
        "NotePatientMismatchError",
      );
      assert.deepStrictEqual(yield* store.listLabs({ patientId: patient.id }), []);
      assert.deepStrictEqual(yield* store.listLabTests(), []);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps a result that is not a number as the sheet writes it", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const labs = yield* store.fileLabs({
        patientId: patient.id,
        sourceNoteId: (yield* chatNote(store, patient.id)).id,
        results: [
          {
            testAsWritten: "HBsAg",
            value: null,
            valueText: "Non-reactive",
            collected: "2026-01-10",
          },
          {
            testAsWritten: "LDL",
            value: 100,
            valueText: " ",
            unit: "mg/dL",
            collected: "2026-01-10",
          },
        ],
      });

      assert.deepStrictEqual(
        labs.map((lab) => [lab.value, lab.valueText]),
        [
          [null, "Non-reactive"],
          [100, "100"],
        ],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses a patient without a name or with a value outside its choices", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const updating = (fields: object) => refusedField(store.updatePatient(patient.id, fields));

      for (const name of ["", "  "]) {
        assert.deepStrictEqual(yield* refusedField(store.createPatient({ name })), [
          "BlankFieldError",
          "name",
        ]);
        assert.deepStrictEqual(yield* updating({ name }), ["BlankFieldError", "name"]);
      }
      assert.deepStrictEqual(
        yield* refusedField(store.createPatient({ name: "Made", sex: "unknown" as never })),
        ["InvalidChoiceError", "sex"],
      );
      assert.deepStrictEqual(yield* updating({ sex: "unknown" }), ["InvalidChoiceError", "sex"]);
      assert.deepStrictEqual(yield* updating({ status: "deleted" }), [
        "InvalidChoiceError",
        "status",
      ]);
      assert.deepStrictEqual(
        (yield* store.listPatients()).map(({ name, status, sex }) => ({ name, status, sex })),
        [{ name: "Wayan", status: "new", sex: null }],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps the old name as a spelling when a patient is renamed", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({
        name: "Wayan",
        alsoWrittenAs: ["I Wayan Sudarma", "Pak Yan"],
      });
      const renamed = yield* store.updatePatient(patient.id, { name: " i wayan  sudarma " });

      assert.strictEqual(renamed.name, "i wayan sudarma");
      assert.deepStrictEqual(renamed.alsoWrittenAs, ["Pak Yan", "Wayan"]);
      // A change of case alone is the same spelling, and a field left out renames nothing.
      assert.deepStrictEqual(
        (yield* store.updatePatient(patient.id, { name: "I Wayan Sudarma" })).alsoWrittenAs,
        ["Pak Yan", "Wayan"],
      );
      assert.deepStrictEqual(
        (yield* store.updatePatient(patient.id, { diagnoses: "Stroke" })).alsoWrittenAs,
        ["Pak Yan", "Wayan"],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps one chat note per thread and patient", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const note = { threadId: "thread-1", title: "Follow-up", date: "2026-11-11" };
      const first = yield* store.upsertThreadNote({
        ...note,
        patientId: wayan.id,
        summary: "LDL down on statin.",
        needsYou: "Confirm the LDL unit.",
      });
      yield* TestClock.adjust(Duration.minutes(1));
      const again = yield* store.upsertThreadNote({
        ...note,
        patientId: wayan.id,
        title: "Follow-up and labs",
        summary: "LDL down on statin; HbA1c stable.",
      });
      const inbox = yield* store.upsertThreadNote({ ...note, patientId: null });
      const other = yield* store.upsertThreadNote({ ...note, patientId: made.id });

      assert.deepInclude(first, { kind: "chat", patientId: wayan.id, threadId: "thread-1" });
      assert.deepInclude(again, {
        id: first.id,
        title: "Follow-up and labs",
        summary: "LDL down on statin; HbA1c stable.",
        needsYou: "Confirm the LDL unit.",
        createdAt: first.createdAt,
      });
      assert.notStrictEqual(again.updatedAt, first.updatedAt);
      assert.deepInclude(inbox, { patientId: null, summary: "", needsYou: "" });
      assert.strictEqual(new Set([first.id, inbox.id, other.id]).size, 3);
      assert.strictEqual(
        (yield* store.upsertThreadNote({ ...note, patientId: null, summary: "Still unknown." })).id,
        inbox.id,
      );
      assert.strictEqual(
        yield* failureTag(store.upsertThreadNote({ ...note, patientId: "missing" })),
        "PatientNotFoundError",
      );
      assert.strictEqual(
        yield* failureTag(store.upsertThreadNote({ ...note, patientId: null, date: "today" })),
        "InvalidDateError",
      );

      // The kind says what the thread brought; it never makes a second note.
      assert.deepInclude(
        yield* store.upsertThreadNote({ ...note, patientId: made.id, kind: "lab_sheet" }),
        { id: other.id, kind: "lab_sheet" },
      );
      assert.strictEqual(
        (yield* store.upsertThreadNote({ ...note, patientId: made.id })).kind,
        "lab_sheet",
      );
      assert.deepStrictEqual(
        yield* refusedField(
          store.upsertThreadNote({ ...note, patientId: made.id, kind: "memo" as never }),
        ),
        ["InvalidChoiceError", "kind"],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files plans as drafts", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const note = yield* store.upsertThreadNote({
        threadId: "thread-1",
        patientId: patient.id,
        title: "Follow-up",
        date: "2026-11-11",
      });
      const filed = yield* store.filePlans({
        patientId: patient.id,
        sourceNoteId: note.id,
        plans: [
          { title: "Repeat lipid panel", due: "2026-12-01", type: "lab" },
          { title: "Clinic visit", due: "2026-11-25", type: "follow_up" },
        ],
      });

      assert.deepStrictEqual(
        filed.map(({ title, due, type, status, patientId, sourceNoteId }) => ({
          title,
          due,
          type,
          status,
          patientId,
          sourceNoteId,
        })),
        [
          {
            title: "Repeat lipid panel",
            due: "2026-12-01",
            type: "lab",
            status: "draft",
            patientId: patient.id,
            sourceNoteId: note.id,
          },
          {
            title: "Clinic visit",
            due: "2026-11-25",
            type: "follow_up",
            status: "draft",
            patientId: patient.id,
            sourceNoteId: note.id,
          },
        ],
      );
      assert.deepStrictEqual(
        (yield* store.listPlans({ patientId: patient.id })).map((plan) => plan.title),
        ["Clinic visit", "Repeat lipid panel"],
      );
      const mri = { title: "MRI", due: "2026-12-10", type: "imaging" } as const;
      const filing = (input: object) =>
        refusedField(
          store.filePlans({ patientId: patient.id, sourceNoteId: note.id, plans: [mri], ...input }),
        );
      assert.deepStrictEqual(yield* filing({ plans: [mri, { ...mri, due: "next month" }] }), [
        "InvalidDateError",
        "plans[1].due",
      ]);
      assert.deepStrictEqual(yield* filing({ plans: [{ ...mri, type: "surgery" }] }), [
        "InvalidChoiceError",
        "plans[0].type",
      ]);
      assert.deepStrictEqual(yield* filing({ plans: [{ ...mri, title: " " }] }), [
        "BlankFieldError",
        "plans[0].title",
      ]);
      assert.deepStrictEqual(yield* filing({ sourceNoteId: undefined }), [
        "BlankFieldError",
        "sourceNoteId",
      ]);
      assert.strictEqual((yield* filing({ patientId: null }))[0], "NotePatientMismatchError");
      assert.strictEqual((yield* store.listPlans({ patientId: patient.id })).length, 2);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "moves an Inbox note to a patient with its labs and plans, then sets baselines on verification",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const patient = yield* store.createPatient({ name: "Wayan" });
        const original = yield* store.fileLabs({
          patientId: patient.id,
          sourceNoteId: (yield* chatNote(store, patient.id, "thread-0")).id,
          results: [{ testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" }],
        });
        yield* verifyLabs(store, original);
        const inbox = { patientId: null, title: "Unknown patient", date: "2026-11-11" };
        const note = yield* store.upsertThreadNote({ ...inbox, threadId: "thread-1" });
        const stays = yield* store.upsertThreadNote({ ...inbox, threadId: "thread-2" });
        yield* store.fileLabs({
          patientId: null,
          sourceNoteId: note.id,
          results: [
            { testAsWritten: "LDL", value: 200, unit: "mg/dL", collected: "2026-01-10" },
            { testAsWritten: "HbA1c", value: 6.5, unit: "%", collected: "2026-01-10" },
          ],
        });
        yield* store.filePlans({
          patientId: null,
          sourceNoteId: note.id,
          plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab" }],
        });
        yield* store.fileLabs({
          patientId: null,
          sourceNoteId: stays.id,
          results: [{ testAsWritten: "LDL", value: 50, unit: "mg/dL", collected: "2025-01-10" }],
        });

        const moved = yield* assignInbox(store, note.id, patient.id);

        assert.deepInclude(moved, { id: note.id, patientId: patient.id });
        // The doctor's move is what links a thread that named no URN.
        assert.deepStrictEqual(
          Option.map(yield* store.getThreadPatient("thread-1"), (linked) => linked.id),
          Option.some(patient.id),
        );
        assert.isTrue(Option.isNone(yield* store.getThreadPatient("thread-2")));
        const assigned = yield* store.listLabs({ patientId: patient.id, sourceNoteId: moved.id });
        assert.lengthOf(assigned, 2);
        yield* verifyLabs(store, assigned);
        assert.deepStrictEqual(
          (yield* store.listLabs({ patientId: patient.id })).map((lab) => [
            lab.testId,
            lab.collected,
            lab.isBaseline,
            lab.changeFromBaseline,
            lab.changePercent,
          ]),
          [
            ["ldl", "2026-01-10", true, null, null],
            ["hba1c", "2026-01-10", true, null, null],
            ["ldl", "2026-04-10", false, -100, -50],
          ],
        );
        assert.deepStrictEqual(
          (yield* store.listPlans({ patientId: patient.id })).map((plan) => plan.sourceNoteId),
          [note.id],
        );
        assert.deepStrictEqual(
          (yield* store.listLabs({ inbox: true, sourceNoteId: stays.id })).map((lab) => [
            lab.patientId,
            lab.isBaseline,
          ]),
          [[null, false]],
        );

        const { reviewVersion: patientVersion } = yield* store.getPatient(patient.id);
        const noteVersion = (yield* store.listNeedsYou()).inbox[0]!.reviewVersion;
        const moving = ({ noteId, patientId }: { noteId: string; patientId: string }) =>
          failureTag(
            store.confirmIdentity({
              threadId: stays.threadId,
              threadVersion: null,
              noteId,
              noteVersion,
              target: { patientId, patientVersion },
            }),
          );
        assert.strictEqual(
          yield* moving({ noteId: note.id, patientId: patient.id }),
          "NoteNotInInboxError",
        );
        assert.strictEqual(
          yield* moving({ noteId: "missing", patientId: patient.id }),
          "NoteNotFoundError",
        );
        assert.strictEqual(
          yield* moving({ noteId: stays.id, patientId: "missing" }),
          "PatientNotFoundError",
        );
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect("merges an Inbox note into the chat note its thread already has for the patient", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const note = { threadId: "thread-1", title: "Visit", date: "2026-11-11" };
      const existing = yield* store.upsertThreadNote({
        ...note,
        patientId: patient.id,
        summary: "LDL down on statin.",
        needsYou: "Confirm the LDL unit.",
      });
      const original = yield* store.fileLabs({
        patientId: patient.id,
        sourceNoteId: existing.id,
        results: [{ testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" }],
      });
      yield* verifyLabs(store, original);
      const inbox = yield* store.upsertThreadNote({
        ...note,
        patientId: null,
        summary: "An older sheet was found.",
        needsYou: "Whose sheet is this?",
      });
      yield* store.fileLabs({
        patientId: null,
        sourceNoteId: inbox.id,
        results: [{ testAsWritten: "LDL", value: 200, unit: "mg/dL", collected: "2026-01-10" }],
      });
      yield* store.filePlans({
        patientId: null,
        sourceNoteId: inbox.id,
        plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab" }],
      });
      yield* sql`
        INSERT INTO note_files (id, note_id, name, path, created_at, updated_at)
        VALUES ('f1', ${inbox.id}, 'sheet.pdf', 'sheet.pdf', '2026-11-11', '2026-11-11')
      `;

      const merged = yield* assignInbox(store, inbox.id, patient.id);

      assert.deepInclude(merged, {
        id: existing.id,
        patientId: patient.id,
        summary: "LDL down on statin.\n\nAn older sheet was found.",
        needsYou: "Confirm the LDL unit.\n\nWhose sheet is this?",
      });
      const mergedLabs = () =>
        store
          .listLabs({ patientId: patient.id })
          .pipe(
            Effect.map((rows) =>
              rows.map((lab) => [
                lab.collected,
                lab.sourceNoteId,
                lab.status,
                lab.isBaseline,
                lab.changeFromBaseline,
                lab.changePercent,
              ]),
            ),
          );
      assert.deepStrictEqual(yield* mergedLabs(), [
        ["2026-01-10", existing.id, "draft", false, null, null],
        ["2026-04-10", existing.id, "verified", true, null, null],
      ]);
      assert.deepStrictEqual(
        (yield* store.listPlans({ patientId: patient.id })).map((plan) => plan.sourceNoteId),
        [existing.id],
      );
      assert.deepStrictEqual(yield* sql`SELECT note_id AS "noteId" FROM note_files`, [
        { noteId: existing.id },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM notes`, [{ id: existing.id }]);
      assert.deepStrictEqual(yield* store.listLabs({ inbox: true }), []);
      assert.deepStrictEqual(yield* store.listPlans({ inbox: true }), []);
      const review = (yield* store.getPatientHome(patient.id)).notes.find(
        (row) => row.id === existing.id,
      )!;
      assert.deepInclude(
        yield* store.verifyNote(existing.id, {
          labs: review.draftLabRows,
          plans: review.draftPlanRows,
        }),
        {
          labsVerified: 1,
          plansPlanned: 1,
          patientActivated: false,
        },
      );
      assert.deepStrictEqual(yield* mergedLabs(), [
        ["2026-01-10", existing.id, "verified", true, null, null],
        ["2026-04-10", existing.id, "verified", false, -100, -50],
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lists the labs and plans of one patient or of the Inbox, never of everyone", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const notes: Array<string> = [];
      for (const [threadId, patientId] of [
        ["thread-1", wayan.id],
        ["thread-2", wayan.id],
        ["thread-3", made.id],
        ["thread-4", null],
      ] as const) {
        const target = {
          patientId,
          sourceNoteId: (yield* chatNote(store, patientId, threadId)).id,
        };
        yield* store.fileLabs({ ...target, results: [ldl] });
        yield* store.filePlans({ ...target, plans: [plan] });
        notes.push(target.sourceNoteId);
      }
      const listed = (filter: Parameters<typeof store.listLabs>[0]) =>
        Effect.all([store.listLabs(filter), store.listPlans(filter)]).pipe(
          Effect.map((lists) => lists.map((rows) => rows.map((row) => row.sourceNoteId))),
          Effect.orElseSucceed(() => [[], []]),
        );

      assert.deepStrictEqual(yield* listed({ patientId: wayan.id }), [
        [notes[0], notes[1]],
        [notes[0], notes[1]],
      ]);
      assert.deepStrictEqual(yield* listed({ patientId: wayan.id, sourceNoteId: notes[1] }), [
        [notes[1]],
        [notes[1]],
      ]);
      assert.deepStrictEqual(yield* listed({ patientId: made.id }), [[notes[2]], [notes[2]]]);
      assert.deepStrictEqual(yield* listed({ inbox: true }), [[notes[3]], [notes[3]]]);
      assert.deepStrictEqual(yield* listed({ patientId: wayan.id, sourceNoteId: notes[2] }), [
        [],
        [],
      ]);
      // A caller that leaves the scope out is given nothing, never every patient's rows.
      assert.deepStrictEqual(yield* listed({} as never), [[], []]);
      assert.deepStrictEqual(yield* listed({ sourceNoteId: notes[0] } as never), [[], []]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("counts filing, verifying and moving as a patient's latest activity", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const ofWayan = { patientId: wayan.id, sourceNoteId: (yield* chatNote(store, wayan.id)).id };
      yield* TestClock.adjust(Duration.minutes(1));
      const ofMade = {
        patientId: made.id,
        sourceNoteId: (yield* chatNote(store, made.id, "thread-2")).id,
      };
      const inbox = yield* chatNote(store, null, "thread-2");
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      yield* store.fileLabs({ patientId: null, sourceNoteId: inbox.id, results: [ldl] });
      const latest = Effect.gen(function* () {
        yield* TestClock.adjust(Duration.minutes(1));
        return (yield* store.listPatients())[0]?.name;
      });
      assert.strictEqual(yield* latest, "Made");

      yield* store.fileLabs({ ...ofWayan, results: [ldl] });
      assert.strictEqual(yield* latest, "Wayan");
      yield* store.filePlans({ ...ofMade, plans: [plan] });
      assert.strictEqual(yield* latest, "Made");
      yield* store.verifyNote(ofWayan.sourceNoteId);
      assert.strictEqual(yield* latest, "Wayan");
      yield* assignInbox(store, inbox.id, made.id);
      assert.strictEqual(yield* latest, "Made");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps a failed query a typed failure that names the step", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      const failedStep = <A, R>(effect: Effect.Effect<A, { readonly _tag: string }, R>) =>
        effect.pipe(
          Effect.match({
            onFailure: (error) => [error._tag, "operation" in error ? error.operation : undefined],
            onSuccess: () => ["succeeded", undefined],
          }),
        );

      // Each write below succeeds and the read of the new row after it fails.
      yield* sql`ALTER TABLE notes RENAME COLUMN local_file TO unavailable_local_file`;
      assert.deepStrictEqual(yield* failedStep(chatNote(store, null)), [
        "PatientStoreError",
        "readNote:query",
      ]);
      yield* sql`ALTER TABLE notes RENAME TO unavailable_notes`;
      assert.deepStrictEqual(yield* failedStep(store.createPatient({ name: "Wayan" })), [
        "PatientStoreError",
        "readPatient:query",
      ]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM patients`, []);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("verifies the drafts of one note and makes a new patient active", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const noteOf = (threadId: string, patientId: string | null) =>
        store.upsertThreadNote({ threadId, patientId, title: "Visit", date: "2026-11-11" });
      const first = yield* noteOf("thread-1", patient.id);
      const second = yield* noteOf("thread-2", patient.id);
      const inbox = yield* noteOf("thread-3", null);
      const target = { patientId: patient.id, sourceNoteId: first.id };
      yield* store.fileLabs({ ...target, results: [ldl, { ...ldl, testAsWritten: "HDL" }] });
      yield* store.filePlans({ ...target, plans: [plan] });
      yield* store.fileLabs({ ...target, sourceNoteId: second.id, results: [ldl] });
      yield* store.filePlans({ ...target, sourceNoteId: second.id, plans: [plan] });
      const statuses = Effect.gen(function* () {
        const labs = yield* store.listLabs({ patientId: patient.id });
        const plans = yield* store.listPlans({ patientId: patient.id });
        return {
          patient: (yield* store.getPatient(patient.id)).status,
          first: [...labs, ...plans]
            .filter((row) => row.sourceNoteId === first.id)
            .map((row) => row.status),
          second: [...labs, ...plans]
            .filter((row) => row.sourceNoteId === second.id)
            .map((row) => row.status),
        };
      });

      assert.deepInclude(yield* store.verifyNote(first.id), {
        labsVerified: 2,
        plansPlanned: 1,
        patientActivated: true,
      });
      assert.deepStrictEqual(yield* statuses, {
        patient: "active",
        first: ["verified", "verified", "planned"],
        second: ["draft", "draft"],
      });
      assert.deepInclude(yield* store.verifyNote(first.id), {
        labsVerified: 0,
        plansPlanned: 0,
        patientActivated: false,
      });

      yield* store.updatePatient(patient.id, { status: "archived" });
      assert.deepInclude(yield* store.verifyNote(second.id), {
        labsVerified: 1,
        plansPlanned: 1,
        patientActivated: false,
      });
      assert.strictEqual((yield* statuses).patient, "archived");
      assert.strictEqual(yield* failureTag(store.verifyNote(inbox.id)), "NoteInInboxError");
      assert.strictEqual(yield* failureTag(store.verifyNote("missing")), "NoteNotFoundError");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("records each file of a note once and refuses one without a name or a path", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const note = yield* chatNote(store, null);
      const sheet = { name: "lipid-panel.pdf", path: "patient-files/lipid-panel.pdf" };
      const scan = { name: "mri.pdf", path: "patient-files/mri.pdf" };

      const first = yield* store.addNoteFiles({ noteId: note.id, files: [sheet] });
      const again = yield* store.addNoteFiles({ noteId: note.id, files: [sheet, scan] });

      assert.deepStrictEqual(
        first.map((file) => [file.noteId, file.name, file.path]),
        [[note.id, sheet.name, sheet.path]],
      );
      assert.deepStrictEqual(
        again.map((file) => file.path),
        [sheet.path, scan.path],
      );
      assert.strictEqual(again[0]?.id, first[0]?.id);
      assert.deepStrictEqual(
        yield* refusedField(
          store.addNoteFiles({ noteId: note.id, files: [scan, { name: " ", path: "x.pdf" }] }),
        ),
        ["BlankFieldError", "files[1].name"],
      );
      assert.deepStrictEqual(
        yield* refusedField(
          store.addNoteFiles({ noteId: note.id, files: [{ name: "x.pdf", path: "" }] }),
        ),
        ["BlankFieldError", "files[0].path"],
      );
      assert.strictEqual(
        yield* failureTag(store.addNoteFiles({ noteId: "missing", files: [sheet] })),
        "NoteNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files a linked thread's message in one step: note, labs, plans and files", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const { patient } = yield* store.confirmIdentity({
        threadId: "thread-1",
        threadVersion: null,
        target: { create: { name: "Wayan", urn: "00-12-34-56" } },
      });
      const message = { threadId: "thread-1", patientId: patient.id, title: "Lipid follow-up" };
      const sheet = { name: "lipid-panel.pdf", path: "patient-files/lipid-panel.pdf" };

      const filed = yield* store.fileFromThread({
        ...message,
        summary: "LDL down on statin.",
        date: "2026-11-11",
        labs: [
          { testAsWritten: "LDL", value: 190, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 2.6, unit: "mmol/L", collected: "2026-04-10" },
        ],
        plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab" }],
        files: [sheet],
      });

      assert.deepInclude(filed.note, {
        patientId: patient.id,
        threadId: "thread-1",
        kind: "chat",
        title: "Lipid follow-up",
        summary: "LDL down on statin.",
        date: "2026-11-11",
      });
      assert.deepStrictEqual(
        filed.labs.map((lab) => [lab.sourceNoteId, lab.status, lab.isBaseline]),
        [
          [filed.note.id, "draft", false],
          [filed.note.id, "draft", false],
        ],
      );
      const verified = yield* verifyLabs(store, filed.labs);
      assert.isTrue(verified[0]!.isBaseline);
      // Published pair: 2.6 mmol/L is 100 mg/dL; 100 - 190 = -90; -90 / 190 = -47.4 %.
      assert.closeTo(verified[1]!.valueInBaselineUnit!, 100, 1);
      assert.closeTo(verified[1]!.changeFromBaseline!, -90, 1);
      assert.closeTo(verified[1]!.changePercent!, -47.4, 0.6);
      assert.deepStrictEqual(
        filed.plans.map((plan) => [plan.patientId, plan.sourceNoteId, plan.status, plan.due]),
        [[patient.id, filed.note.id, "draft", "2026-12-01"]],
      );
      assert.deepStrictEqual(
        filed.files.map((file) => [file.noteId, file.path]),
        [[filed.note.id, sheet.path]],
      );
      assert.deepStrictEqual(
        Option.map(yield* store.getThreadPatient("thread-1"), (linked) => linked.id),
        Option.some(patient.id),
      );

      // The thread's next message goes to the same note, which keeps the date it has.
      const next = yield* store.fileFromThread({
        ...message,
        summary: "LDL down on statin; HbA1c stable.",
        kind: "lab_sheet",
        labs: [{ testAsWritten: "HbA1c", value: 6.5, unit: "%", collected: "2026-04-10" }],
        files: [sheet],
      });
      assert.deepInclude(next.note, {
        id: filed.note.id,
        summary: "LDL down on statin; HbA1c stable.",
        kind: "lab_sheet",
        date: "2026-11-11",
      });
      assert.strictEqual(next.files.length, 1);
      assert.strictEqual((yield* store.listLabs({ patientId: patient.id })).length, 3);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files a thread's message to the Inbox, and nothing when a part is refused", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const evening = Date.parse("2026-11-11T20:00:00.000Z");
      yield* TestClock.setTime(evening);

      const inbox = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: null,
        title: "Unknown patient",
        needsYou: "Named only as Wayan; candidates: Wayan Sudarma, Wayan Arta.",
        labs: [ldl],
        plans: [plan],
      });

      assert.deepInclude(inbox.note, {
        patientId: null,
        needsYou: "Named only as Wayan; candidates: Wayan Sudarma, Wayan Arta.",
        // The calendar day where the server runs, which is not UTC's after 16:00 UTC in Bali.
        date: new Intl.DateTimeFormat("en-CA").format(evening),
      });
      assert.deepStrictEqual(
        inbox.labs.map((lab) => [lab.patientId, lab.isBaseline]),
        [[null, false]],
      );
      assert.deepStrictEqual(
        inbox.plans.map((filed) => filed.patientId),
        [null],
      );
      assert.isTrue(Option.isNone(yield* store.getThreadPatient("thread-1")));

      const refused = (input: Partial<Parameters<typeof store.fileFromThread>[0]>) =>
        refusedField(
          store.fileFromThread({ threadId: "thread-2", patientId: null, title: "Visit", ...input }),
        );
      assert.deepStrictEqual(
        yield* refused({ labs: [ldl, { ...ldl, testAsWritten: " " }], plans: [plan] }),
        ["BlankFieldError", "labs[1].testAsWritten"],
      );
      assert.deepStrictEqual(yield* refused({ labs: [ldl], plans: [{ ...plan, due: "soon" }] }), [
        "InvalidDateError",
        "plans[0].due",
      ]);
      assert.deepStrictEqual(yield* refused({ files: [{ name: "x.pdf", path: " " }] }), [
        "BlankFieldError",
        "files[0].path",
      ]);
      assert.deepStrictEqual(yield* refused({ title: " " }), ["BlankFieldError", "title"]);
      assert.deepStrictEqual(yield* refused({ date: "today" }), ["InvalidDateError", "date"]);
      assert.deepStrictEqual(yield* refused({ kind: "memo" as never }), [
        "InvalidChoiceError",
        "kind",
      ]);
      assert.deepStrictEqual(yield* refused({ patientId: "missing", labs: [ldl] }), [
        "ThreadNotLinkedError",
        undefined,
      ]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM notes WHERE thread_id = 'thread-2'`, []);
      assert.strictEqual((yield* store.listLabs({ inbox: true })).length, 1);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("reads one patient's record, with the labs of one test when a test is named", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const other = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const sheet = { name: "lipid-panel.pdf", path: "patient-files/lipid-panel.pdf" };
      const first = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "First visit",
        date: "2026-01-12",
        labs: [
          { ...ldl, testAsWritten: "Kolesterol LDL", value: 162, collected: "2026-01-10" },
          {
            testAsWritten: "Anti-dsDNA",
            value: null,
            valueText: "negative",
            collected: "2026-01-10",
          },
        ],
        files: [sheet],
      });
      const second = yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: patient.id,
        title: "Follow-up",
        date: "2026-04-12",
        labs: [ldl, { testAsWritten: "HbA1c", value: 6.5, unit: "%", collected: "2026-04-10" }],
        plans: [{ title: "Repeat lipid panel", due: "2026-07-01", type: "lab" }],
      });
      yield* fileLinked(store, {
        threadId: "thread-3",
        patientId: other.id,
        title: "Someone else",
        labs: [ldl],
        plans: [{ title: "Clinic visit", due: "2026-05-01", type: "follow_up" }],
      });
      const labsOf = (test?: string) =>
        store
          .getPatientRecord({ patientId: patient.id, test })
          .pipe(Effect.map((record) => record.labs.map((lab) => [lab.testName, lab.collected])));

      const record = yield* store.getPatientRecord({ patientId: patient.id });

      assert.strictEqual(record.patient.id, patient.id);
      assert.deepStrictEqual(
        record.labs.map((lab) => [lab.testAsWritten, lab.collected]),
        [
          ["Kolesterol LDL", "2026-01-10"],
          ["Anti-dsDNA", "2026-01-10"],
          ["LDL", "2026-04-10"],
          ["HbA1c", "2026-04-10"],
        ],
      );
      assert.deepStrictEqual(
        record.plans.map((plan) => plan.title),
        ["Repeat lipid panel"],
      );
      assert.deepStrictEqual(
        record.notes.map((note) => [note.id, note.files.map((file) => file.path)]),
        [
          [second.note.id, []],
          [first.note.id, [sheet.path]],
        ],
      );
      const ldlHistory = [
        ["Kolesterol LDL", "2026-01-10"],
        ["Kolesterol LDL", "2026-04-10"],
      ];
      assert.deepStrictEqual(yield* labsOf("ldl"), ldlHistory);
      assert.deepStrictEqual(yield* labsOf("LDL-C"), ldlHistory);
      assert.deepStrictEqual(yield* labsOf(" anti-dsdna "), [["Anti-dsDNA", "2026-01-10"]]);
      assert.deepStrictEqual(yield* labsOf("Troponin"), []);
      assert.strictEqual(
        yield* failureTag(store.getPatientRecord({ patientId: "missing" })),
        "PatientNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lists the plans still ahead by due date, with the patient's name and URN", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made", urn: "00-77-88-99" });
      const verified = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: wayan.id,
        title: "Visit",
        plans: [
          { title: "Repeat lipid panel", due: "2026-12-01", type: "lab" },
          { title: "MRI brain", due: "2026-11-20", type: "imaging" },
        ],
      });
      yield* store.verifyNote(verified.note.id);
      yield* sql`UPDATE plans SET status = 'done' WHERE title = 'MRI brain'`;
      yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: made.id,
        title: "Visit",
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      yield* store.fileFromThread({
        threadId: "thread-3",
        patientId: null,
        title: "Unknown patient",
        plans: [{ title: "EEG", due: "2026-11-22", type: "procedure" }],
      });
      const upcoming = (range?: Parameters<typeof store.listUpcomingPlans>[0]) =>
        store
          .listUpcomingPlans(range)
          .pipe(
            Effect.map((plans) =>
              plans.map((plan) => [
                plan.due,
                plan.title,
                plan.patientName,
                plan.patientUrn,
                plan.status,
              ]),
            ),
          );
      const eeg = ["2026-11-22", "EEG", null, null, "draft"];
      const visit = ["2026-11-25", "Clinic visit", "Made", "00-77-88-99", "draft"];
      const lipids = ["2026-12-01", "Repeat lipid panel", "Wayan", null, "planned"];

      assert.deepStrictEqual(yield* upcoming(), [eeg, visit, lipids]);
      assert.deepStrictEqual(yield* upcoming({ from: "2026-11-25" }), [visit, lipids]);
      assert.deepStrictEqual(yield* upcoming({ to: "2026-11-25" }), [eeg, visit]);
      assert.deepStrictEqual(yield* upcoming({ from: "2026-11-23", to: "2026-11-30" }), [visit]);
      assert.deepStrictEqual(yield* refusedField(store.listUpcomingPlans({ from: "next week" })), [
        "InvalidDateError",
        "from",
      ]);
      assert.deepStrictEqual(yield* upcoming({ from: "2026-11-25", to: "2026-11-25" }), [visit]);
      const backwards = yield* store
        .listUpcomingPlans({ from: "2026-12-01", to: "2026-11-01" })
        .pipe(Effect.flip);
      assert.strictEqual(backwards._tag, "DateRangeError");
      assert.strictEqual(backwards.message, "from must not be later than to.");

      yield* store.updatePatient(made.id, { status: "archived" });
      assert.deepStrictEqual(yield* upcoming(), [eeg, lipids]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps the last two verified readings per test on the right patient's home", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const a = yield* store.createPatient({ name: "Example A" });
      const b = yield* store.createPatient({ name: "Example B" });
      for (const [index, patientId, test, status] of [
        [1, a.id, "LDL", "verified"],
        [2, a.id, "LDL", "verified"],
        [3, a.id, "LDL", "verified"],
        [4, a.id, "LDL", "removed"],
        [5, a.id, "LDL", "draft"],
        [6, b.id, "LDL", "verified"],
        [7, a.id, "HDL", "verified"],
      ] as const) {
        const collected = `2026-03-0${index}`;
        const filed = yield* fileLinked(store, {
          patientId,
          threadId: `thread-${index}`,
          title: "Example results",
          date: collected,
          labs: [{ testAsWritten: test, value: 100 + index, unit: "mg/dL", collected }],
        });
        if (status !== "draft") yield* store.verifyNote(filed.note.id);
        if (status === "removed")
          yield* store.setLabRemoved({ labId: filed.labs[0]!.id, removed: true });
      }
      const home = yield* store.getPatientHome(a.id);
      assert.deepStrictEqual(
        home.verifiedLabs.map((row) => [row.testId, row.value, row.status]),
        [
          ["ldl", 102, "verified"],
          ["ldl", 103, "verified"],
          ["hdl", 107, "verified"],
        ],
      );
      assert.strictEqual(home.draftLabs, 1);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("reads a patient's home: notes, linked threads, draft counts and plans ahead", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-08-21" };
      const admission = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: wayan.id,
        title: "Admission",
        date: "2026-08-21",
        summary: "Admission labs filed",
        labs: [ldl],
        plans: [
          { title: "MRI brain", due: "2026-11-20", type: "imaging" },
          { title: "Clinic visit", due: "2026-11-14", type: "follow_up" },
        ],
      });
      yield* store.verifyNote(admission.note.id);
      yield* sql`UPDATE plans SET status = 'done' WHERE title = 'MRI brain'`;
      yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: wayan.id,
        title: "Labs 6 Nov",
        date: "2026-11-06",
        needsYou: "Is the unit mg/dL?",
        labs: [
          { ...ldl, value: 78, collected: "2026-11-06" },
          { ...ldl, testAsWritten: "HDL", collected: "2026-11-06" },
        ],
        plans: [{ title: "Repeat lipid panel", due: "2026-12-01", type: "lab" }],
      });
      yield* fileLinked(store, {
        threadId: "thread-3",
        patientId: made.id,
        title: "Visit",
        labs: [ldl],
        plans: [{ title: "EEG", due: "2026-11-22", type: "procedure" }],
      });
      // A chat about Wayan whose only note is still in the Inbox, and one that filed nothing.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* confirmLink(store, "thread-8", wayan.id);
      yield* store.fileFromThread({ threadId: "thread-8", patientId: null, title: "Unsorted" });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* confirmLink(store, "thread-9", wayan.id);

      const home = yield* store.getPatientHome(wayan.id);

      assert.strictEqual(home.patient.id, wayan.id);
      assert.deepStrictEqual(
        home.notes.map((note) => [
          note.title,
          note.threadId,
          note.date,
          note.summary,
          note.needsYou,
        ]),
        [
          ["Labs 6 Nov", "thread-2", "2026-11-06", "", "Is the unit mg/dL?"],
          ["Admission", "thread-1", "2026-08-21", "Admission labs filed", ""],
        ],
      );
      // Every thread linked to the patient, latest link first, with or without a note of theirs.
      assert.deepStrictEqual(
        home.threads.map((thread) => thread.threadId),
        ["thread-9", "thread-8", "thread-1", "thread-2"],
      );
      assert.deepStrictEqual(
        (yield* store.getPatientHome(made.id)).threads.map((thread) => thread.threadId),
        ["thread-3"],
      );
      assert.deepStrictEqual([home.draftLabs, home.draftPlans], [2, 1]);
      assert.deepStrictEqual(
        home.upcomingPlans.map((plan) => [plan.due, plan.title, plan.status]),
        [
          ["2026-11-14", "Clinic visit", "planned"],
          ["2026-12-01", "Repeat lipid panel", "draft"],
        ],
      );
      assert.strictEqual(
        yield* failureTag(store.getPatientHome("missing")),
        "PatientNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lists what waits for the doctor: the Inbox, open questions and drafts", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const quiet = yield* store.createPatient({ name: "Ketut" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const message = { title: "Visit", date: "2026-11-11" };
      const drafts = yield* fileLinked(store, {
        ...message,
        threadId: "thread-1",
        patientId: wayan.id,
        labs: [ldl, { ...ldl, testAsWritten: "HDL" }],
        plans: [plan],
      });
      const cleared = yield* fileLinked(store, {
        ...message,
        threadId: "thread-2",
        patientId: wayan.id,
        labs: [ldl],
      });
      yield* store.verifyNote(cleared.note.id);
      const question = yield* fileLinked(store, {
        ...message,
        threadId: "thread-3",
        patientId: made.id,
        needsYou: "Is the HbA1c unit % or mmol/mol?",
      });
      yield* fileLinked(store, { ...message, threadId: "thread-4", patientId: quiet.id });
      const inbox = yield* store.fileFromThread({
        ...message,
        threadId: "thread-5",
        patientId: null,
        needsYou: "Named only as Wayan.",
        plans: [plan],
      });

      const waiting = yield* store.listNeedsYou();

      // The sidebar's numbers are the lengths of the lists its rows open.
      assert.deepStrictEqual(yield* store.getCounts(), {
        inbox: waiting.inbox.length,
        patients: (yield* store.listPatients()).length,
        needsYou: waiting.patients.flatMap((entry) => entry.notes).length,
        upcoming: (yield* store.listUpcomingPlans()).length,
      });
      assert.deepStrictEqual(yield* store.getCounts(), {
        inbox: 1,
        patients: 3,
        needsYou: 2,
        upcoming: 2,
      });
      assert.deepStrictEqual(
        waiting.inbox.map((note) => [note.id, note.needsYou, note.draftLabs, note.draftPlans]),
        [[inbox.note.id, "Named only as Wayan.", 0, 1]],
      );
      assert.deepStrictEqual(
        waiting.patients
          .map(({ patient, draftLabs, draftPlans, notes }) => ({
            name: patient.name,
            draftLabs,
            draftPlans,
            notes: notes.map((note) => [note.id, note.needsYou, note.draftLabs, note.draftPlans]),
          }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        [
          {
            name: "Made",
            draftLabs: 0,
            draftPlans: 0,
            notes: [[question.note.id, "Is the HbA1c unit % or mmol/mol?", 0, 0]],
          },
          {
            name: "Wayan",
            draftLabs: 2,
            draftPlans: 1,
            notes: [[drafts.note.id, "", 2, 1]],
          },
        ],
      );

      yield* store.updatePatient(wayan.id, { status: "archived" });
      const afterArchiving = yield* store.listNeedsYou();
      assert.deepStrictEqual(
        afterArchiving.patients.map(({ patient }) => patient.name),
        ["Made"],
      );
      assert.strictEqual(afterArchiving.inbox.length, 1);
      // An archived patient stays in the directory and leaves the sidebar's count.
      assert.strictEqual((yield* store.listPatients()).length, 3);
      assert.deepStrictEqual(yield* store.getCounts(), {
        inbox: 1,
        patients: 2,
        needsYou: 1,
        upcoming: 1,
      });
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("moves a thread's own Inbox note, and verifies its note for the linked patient", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const other = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const inbox = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: null,
        title: "Unknown patient",
        labs: [{ ...ldl, value: 200, collected: "2026-01-10" }],
      });
      const elsewhere = yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: patient.id,
        title: "Visit",
        labs: [ldl],
      });
      const toPatient = {
        threadId: "thread-1",
        threadVersion: null,
        target: { patientId: patient.id, patientVersion: patient.reviewVersion },
        noteId: inbox.note.id,
        noteVersion: inbox.note.reviewVersion,
      };
      const unlinked = yield* store
        .verifyThreadNote({ threadId: "thread-1", reviewRef: undefined })
        .pipe(Effect.flip);
      assert.strictEqual(unlinked._tag, "ThreadHasNoPatientError");
      assert.include(unlinked.message, "doctor");
      assert.strictEqual(
        yield* failureTag(store.confirmIdentity({ ...toPatient, threadId: "thread-3" })),
        "PatientIdentityConflictError",
      );
      assert.strictEqual((yield* store.listLabs({ inbox: true })).length, 1);

      const confirmed = yield* store.confirmIdentity(toPatient);
      assert.strictEqual(confirmed.noteId, inbox.note.id);
      const record = yield* store.getPatientRecord({ patientId: patient.id });
      const moved = {
        note: record.notes.find((note) => note.id === confirmed.noteId)!,
        labs: record.labs.filter((lab) => lab.sourceNoteId === confirmed.noteId),
      };
      assert.deepInclude(moved.note, { id: inbox.note.id, patientId: patient.id });
      assert.deepStrictEqual(
        moved.labs.map((lab) => [lab.collected, lab.isBaseline, lab.sourceNoteId]),
        [["2026-01-10", false, inbox.note.id]],
      );
      assert.deepStrictEqual(
        Option.map(yield* store.getThreadPatient("thread-1"), (linked) => linked.id),
        Option.some(patient.id),
      );
      assert.strictEqual(
        yield* failureTag(store.confirmIdentity(toPatient)),
        "NoteNotInInboxError",
      );

      // Only this thread's note is verified: thread-2's result for the same patient stays a draft.
      const reviewRef = yield* store.threadReviewRef(moved.note, { labs: moved.labs, plans: [] });
      assert.deepInclude(yield* store.verifyThreadNote({ threadId: "thread-1", reviewRef }), {
        labsVerified: 1,
        plansPlanned: 0,
        patientActivated: true,
      });
      assert.deepStrictEqual(
        (yield* store.listLabs({ patientId: patient.id })).map((lab) => [
          lab.collected,
          lab.status,
          lab.isBaseline,
          lab.changeFromBaseline,
          lab.sourceNoteId,
        ]),
        [
          ["2026-01-10", "verified", true, null, inbox.note.id],
          ["2026-04-10", "draft", false, null, elsewhere.note.id],
        ],
      );

      const [followUp] = yield* verifyLabs(
        store,
        yield* store.listLabs({
          patientId: patient.id,
          sourceNoteId: elsewhere.note.id,
        }),
      );
      assert.deepInclude(followUp, { isBaseline: false, changeFromBaseline: -100 });

      // A thread linked to a patient it has filed nothing for has no note to verify.
      yield* confirmLink(store, "thread-3", other.id);
      const noNote = yield* store
        .verifyThreadNote({ threadId: "thread-3", reviewRef })
        .pipe(Effect.flip);
      assert.strictEqual(noNote._tag, "ThreadNoteNotFoundError");
      assert.strictEqual(noNote.message, `This thread has filed no note for patient ${other.id}.`);

      const again = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: null,
        title: "Another",
      });
      assert.strictEqual(
        yield* failureTag(assignInbox(store, again.note.id, other.id)),
        "PatientIdentityConflictError",
      );
      assert.strictEqual((yield* store.listNeedsYou()).inbox[0]!.id, again.note.id);
      assert.strictEqual((yield* assignInbox(store, again.note.id, patient.id)).id, inbox.note.id);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("keeps even exact URN matches read-only and refuses contradictory names", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({
        name: "Wayan Sudarma",
        urn: "00-12-34-56",
        alsoWrittenAs: ["Pak Yan"],
      });
      const threadId = "thread-1";
      const lookup = (query: { readonly urn?: string; readonly name?: string }) =>
        store.findPatientFromThread({ threadId, ...query });
      const noMatch = { match: Option.none(), candidates: [], linked: Option.none() };

      assert.deepInclude(yield* lookup({}), noMatch);
      assert.deepInclude(yield* lookup({ name: "wayan" }), { ...noMatch, candidates: [patient] });
      assert.deepInclude(yield* lookup({ urn: "99-99", name: "wayan" }), {
        ...noMatch,
        candidates: [patient],
      });
      for (const query of [{ urn: "00123456" }, { urn: "00 12 34 56", name: " pak  yan " }]) {
        assert.deepInclude(yield* lookup(query), { ...noMatch, match: Option.some(patient) });
        assert.isTrue(Option.isNone(yield* store.getThreadPatient(threadId)));
      }
      assert.strictEqual(
        yield* failureTag(lookup({ urn: "00123456", name: "Made" })),
        "PatientIdentityMismatchError",
      );
      assert.deepStrictEqual(yield* store.listThreadPatients(), []);
      assert.deepStrictEqual(yield* store.listPatients(), [patient]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files to a patient only from a thread linked to that patient, and never links", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan Sudarma", urn: "00-12-34-56" });
      const made = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const file = (patientId: string | null) =>
        store.fileFromThread({ threadId: "thread-1", patientId, title: "Visit", labs: [ldl] });
      const refusal =
        "The doctor has not confirmed this patient for this thread. Ask the doctor to confirm in T3 Med or file a draft to the Inbox.";

      // A name's candidate is not evidence: the thread is linked to nobody.
      const candidate = (yield* store.findPatientFromThread({ threadId: "thread-1", name: "made" }))
        .candidates[0]!;
      const toCandidate = yield* file(candidate.id).pipe(Effect.flip);
      assert.strictEqual(toCandidate._tag, "ThreadNotLinkedError");
      assert.strictEqual(toCandidate.message, refusal);
      assert.isTrue(Option.isNone(yield* store.getThreadPatient("thread-1")));

      yield* store.findPatientFromThread({ threadId: "thread-1", urn: "00-12-34-56" });
      assert.strictEqual(yield* failureTag(file(wayan.id)), "ThreadNotLinkedError");
      yield* confirmLink(store, "thread-1", wayan.id);
      assert.strictEqual((yield* file(wayan.id)).note.patientId, wayan.id);
      const toOther = yield* file(made.id).pipe(Effect.flip);
      assert.strictEqual(toOther.message, refusal);
      assert.deepStrictEqual(
        Option.map(yield* store.getThreadPatient("thread-1"), (linked) => linked.id),
        Option.some(wayan.id),
      );
      assert.deepStrictEqual(yield* store.listLabs({ patientId: made.id }), []);
      assert.strictEqual((yield* store.listLabs({ patientId: wayan.id })).length, 1);

      // The Inbox is always open, and filing there changes no link.
      assert.strictEqual((yield* file(null)).note.patientId, null);
      assert.deepStrictEqual(
        Option.map(yield* store.getThreadPatient("thread-1"), (linked) => linked.id),
        Option.some(wayan.id),
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("files a repeated lab or plan once and returns the row it already has", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const ldl = { testAsWritten: "LDL", value: 190, unit: "mg/dL", collected: "2026-01-10" };
      const antibody = {
        testAsWritten: "Anti-dsDNA",
        value: null,
        valueText: "negative",
        collected: "2026-01-10",
      };
      const plan = { title: "Repeat lipid panel", due: "2026-12-01", type: "lab" } as const;
      const message = {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Lipid follow-up",
        labs: [ldl, antibody],
        plans: [plan],
      };
      const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

      const first = yield* fileLinked(store, message);
      // The same message again, as an agent sends it after a timeout; LDL-C is the same test.
      const retry = yield* store.fileFromThread({
        ...message,
        labs: [{ ...ldl, testAsWritten: "LDL-C" }, antibody],
      });

      assert.deepStrictEqual(ids(retry.labs), ids(first.labs));
      assert.deepStrictEqual(ids(retry.plans), ids(first.plans));
      assert.strictEqual((yield* store.listLabs({ patientId: patient.id })).length, 2);
      assert.strictEqual((yield* store.listPlans({ patientId: patient.id })).length, 1);

      // Another value, text, unit, date or due date is another row; a repeat inside one call is not.
      const changed = yield* store.fileFromThread({
        ...message,
        labs: [
          { ...ldl, value: 191 },
          { ...ldl, valueText: "190,0" },
          { ...ldl, unit: "mg%" },
          { ...ldl, collected: "2026-01-11" },
          { ...ldl, collected: "2026-01-11" },
          { ...antibody, valueText: "positive" },
        ],
        plans: [
          { ...plan, due: "2026-12-02" },
          { ...plan, title: " Repeat lipid panel ", type: "follow_up" },
        ],
      });
      assert.strictEqual(new Set([...ids(first.labs), ...ids(changed.labs)]).size, 7);
      assert.strictEqual(changed.labs[3]!.id, changed.labs[4]!.id);
      assert.strictEqual((yield* store.listLabs({ patientId: patient.id })).length, 7);
      assert.deepStrictEqual(
        (yield* store.listPlans({ patientId: patient.id })).map((filed) => [filed.due, filed.type]),
        [
          ["2026-12-01", "lab"],
          ["2026-12-02", "lab"],
        ],
      );
      assert.strictEqual(changed.plans[1]!.id, first.plans[0]!.id);

      // The same result on another thread's note is that note's own row.
      const elsewhere = yield* fileLinked(store, { ...message, threadId: "thread-2" });
      assert.notStrictEqual(elsewhere.labs[0]!.id, first.labs[0]!.id);
      assert.strictEqual((yield* store.listLabs({ patientId: patient.id })).length, 9);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("adds each filing's question to needsYou, and keeps the title it has", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const file = (input: Partial<Parameters<Store["fileFromThread"]>[0]>) =>
        store
          .fileFromThread({ threadId: "thread-1", patientId: null, ...input })
          .pipe(Effect.map(({ note }) => [note.title, note.summary, note.needsYou]));
      const unit = "Is the HbA1c unit % or mmol/mol?";
      const whose = "Named only as Wayan.";

      assert.deepStrictEqual(yield* refusedField(file({ summary: "No title yet." })), [
        "BlankFieldError",
        "title",
      ]);
      assert.deepStrictEqual(
        yield* file({ title: "Lab sheet", summary: "First.", needsYou: unit }),
        ["Lab sheet", "First.", unit],
      );
      // A later filing without a title or summary changes neither; its question is one more line.
      assert.deepStrictEqual(yield* file({ needsYou: whose }), [
        "Lab sheet",
        "First.",
        `${unit}\n${whose}`,
      ]);
      assert.deepStrictEqual(yield* file({ needsYou: ` ${unit} `, summary: "Second." }), [
        "Lab sheet",
        "Second.",
        `${unit}\n${whose}`,
      ]);
      assert.deepStrictEqual(yield* file({ title: "Lipid sheet" }), [
        "Lipid sheet",
        "Second.",
        `${unit}\n${whose}`,
      ]);
      assert.deepStrictEqual(yield* refusedField(file({ title: " " })), [
        "BlankFieldError",
        "title",
      ]);

      const reviewed = (yield* store.listNeedsYou()).inbox[0]!.reviewVersion;
      assert.strictEqual(
        (yield* file({ clearNeedsYou: true }).pipe(Effect.flip))._tag,
        "QuestionReviewRequiredError",
      );
      // A reviewed clear may leave one new question. The old review cannot clear that one.
      assert.deepStrictEqual(
        yield* file({ clearNeedsYou: true, noteVersion: reviewed, needsYou: whose }),
        ["Lipid sheet", "Second.", whose],
      );
      assert.deepStrictEqual(yield* file({ clearNeedsYou: false }), [
        "Lipid sheet",
        "Second.",
        whose,
      ]);
      assert.strictEqual(
        (yield* file({ clearNeedsYou: true, noteVersion: reviewed, summary: "Stale" }).pipe(
          Effect.flip,
        ))._tag,
        "QuestionReviewRequiredError",
      );
      const current = (yield* store.listNeedsYou()).inbox[0]!;
      assert.strictEqual(current.needsYou, whose);
      assert.deepStrictEqual(
        yield* file({ clearNeedsYou: true, noteVersion: current.reviewVersion }),
        ["Lipid sheet", "Second.", ""],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("says which baseline a result was compared with, or why it was not compared", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const results = [
        { testAsWritten: "LDL", value: 190, unit: "mg/dL", collected: "2026-01-10" },
        { testAsWritten: "LDL", value: 2.6, unit: "mmol/L", collected: "2026-04-10" },
        { testAsWritten: "LDL", value: 2.0, unit: "g/L", collected: "2026-05-10" },
        { testAsWritten: "LDL", value: 150, collected: "2026-06-10" },
        { testAsWritten: "LDL", value: null, valueText: "hemolysed", collected: "2026-07-10" },
        { testAsWritten: "HDL", value: 40, collected: "2026-01-10" },
        { testAsWritten: "HDL", value: 45, unit: "mg%", collected: "2026-04-10" },
        {
          testAsWritten: "Anti-dsDNA",
          value: null,
          valueText: "negative",
          collected: "2026-01-10",
        },
      ];
      const comparison = (labs: ReadonlyArray<PatientStore.Lab>) =>
        labs.map((lab) => [lab.baseline, lab.changeUnit, lab.notCompared]);
      const expected = [
        [null, null, "first_result"],
        [{ value: 190, unit: "mg/dL", collected: "2026-01-10" }, "mg/dL", null],
        [null, null, "no_verified_conversion"],
        [null, null, "result_has_no_unit"],
        [null, null, "result_has_no_number"],
        // A unitless result cannot anchor a later one. The first usable HDL becomes the baseline.
        [null, null, "result_has_no_unit"],
        [null, null, "first_result"],
        [null, null, "result_has_no_number"],
      ];

      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Lipids",
        labs: results,
      });
      const verified = yield* verifyLabs(store, filed.labs);
      assert.deepStrictEqual(comparison(verified), expected);
      assert.isFalse(verified[5]!.isBaseline);
      assert.isTrue(verified[6]!.isBaseline);
      // Published pair: 2.6 mmol/L is 100 mg/dL, so the change of -90 is in mg/dL.
      assert.closeTo(verified[1]!.changeFromBaseline!, -90, 1);

      // A record read says the same, and a retried filing returns the rows with their comparison.
      const record = yield* store.getPatientRecord({ patientId: patient.id });
      assert.sameDeepMembers(comparison(record.labs), expected);
      const retry = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: patient.id,
        labs: results,
      });
      assert.deepStrictEqual(comparison(retry.labs), expected);

      // The baseline's unit is given as it was written; the change is in that unit, spelled out.
      const hemoglobin = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: patient.id,
        labs: [
          { testAsWritten: "Hb", value: 12, unit: "gr/dl", collected: "2026-01-10" },
          { testAsWritten: "Hb", value: 110, unit: "g/L", collected: "2026-04-10" },
        ],
      });
      const verifiedHb = yield* verifyLabs(store, hemoglobin.labs);
      assert.deepStrictEqual(comparison(verifiedHb), [
        [null, null, "first_result"],
        [{ value: 12, unit: "gr/dl", collected: "2026-01-10" }, "g/dL", null],
      ]);
      // Worked by hand: 110 g/L is 11 g/dL; 11 - 12 = -1.
      assert.closeTo(verifiedHb[1]!.changeFromBaseline!, -1, 1e-9);

      // Inbox results belong to no patient, so nothing is there to compare them with.
      const inbox = yield* store.fileFromThread({
        threadId: "thread-2",
        patientId: null,
        title: "Unknown patient",
        labs: [results[0]!, results[1]!],
      });
      assert.deepStrictEqual(comparison(inbox.labs), [
        [null, null, "in_inbox"],
        [null, null, "in_inbox"],
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("corrects a filed result: a draft again, baselines redone, the old values kept", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Labs",
        labs: [
          { testAsWritten: "LDL", value: 160, unit: "mg/dL", collected: "2026-01-10" },
          {
            testAsWritten: "LDL",
            value: 8,
            unit: "mg/dL",
            referenceRange: "< 100",
            collected: "2026-03-10",
          },
          { testAsWritten: "HDL", value: 40, unit: "mg/dL", collected: "2026-02-10" },
        ],
      });
      const [first, typo, hdl] = yield* verifyLabs(store, filed.labs);
      const read = (labId: string) =>
        store
          .listLabs({ patientId: patient.id })
          .pipe(Effect.map((labs) => labs.find((lab) => lab.id === labId)!));
      const returnToDraft = Effect.fnUntraced(function* (lab: PatientStore.Lab) {
        yield* store.setLabVerified({
          labId: lab.id,
          reviewVersion: lab.reviewVersion,
          verified: false,
        });
        const draft = yield* read(lab.id);
        assert.deepInclude(draft, uncomparedDraft);
        return draft;
      });
      yield* TestClock.adjust(Duration.minutes(1));

      // The sheet says 80, not 8.
      const corrected = yield* store.correctLab({
        labId: typo!.id,
        reviewVersion: typo!.reviewVersion,
        value: 80,
        valueText: "80",
      });
      assert.deepInclude(corrected, {
        id: typo!.id,
        value: 80,
        valueText: "80",
        referenceRange: "< 100",
        ...uncomparedDraft,
      });
      assert.deepStrictEqual(corrected.revisions, [
        {
          id: corrected.revisions[0]!.id,
          correctedBy: "doctor",
          testAsWritten: "LDL",
          value: 8,
          valueText: "8",
          unit: "mg/dL",
          referenceRange: "< 100",
          flag: null,
          collected: "2026-03-10",
          status: "verified",
          replacedAt: corrected.updatedAt,
        },
      ]);
      assert.deepStrictEqual(
        [(yield* read(first!.id)).status, (yield* read(hdl!.id)).status],
        ["verified", "verified"],
      );
      assert.strictEqual((yield* store.getPatientHome(patient.id)).draftLabs, 1);

      const [confirmed] = yield* verifyLabs(store, [corrected]);
      assert.deepInclude(confirmed, {
        isBaseline: false,
        changeFromBaseline: -80,
        changePercent: -50,
      });

      // Edit a draft so undo will recover the draft as it was before each change.
      const draft = yield* returnToDraft(confirmed!);
      const earlier = yield* store.correctLab({
        labId: typo!.id,
        reviewVersion: draft.reviewVersion,
        collected: "2026-01-02",
      });
      assert.deepInclude(earlier, { collected: "2026-01-02", ...uncomparedDraft });
      assert.isTrue((yield* read(first!.id)).isBaseline);
      const [backdated] = yield* verifyLabs(store, [earlier]);
      assert.isTrue(backdated!.isBaseline);
      assert.deepInclude(yield* read(first!.id), { isBaseline: false, changeFromBaseline: 80 });
      assert.deepStrictEqual(
        earlier.revisions.map((revision) => [revision.collected, revision.value, revision.status]),
        [
          ["2026-03-10", 80, "draft"],
          ["2026-03-10", 8, "verified"],
        ],
      );

      // Another test: both tests' baselines are worked out again.
      const withdrawn = yield* returnToDraft(backdated!);
      assert.deepInclude(yield* read(first!.id), { isBaseline: true, changeFromBaseline: null });
      const renamed = yield* store.correctLab({
        labId: typo!.id,
        reviewVersion: withdrawn.reviewVersion,
        testAsWritten: "HDL",
      });
      assert.deepInclude(renamed, {
        labTestId: hdl!.labTestId,
        testId: "hdl",
        testAsWritten: "HDL",
        ...uncomparedDraft,
      });
      const [confirmedHdl] = yield* verifyLabs(store, [renamed]);
      assert.isTrue(confirmedHdl!.isBaseline);
      assert.deepInclude(yield* read(first!.id), { isBaseline: true, changeFromBaseline: null });
      assert.deepInclude(yield* read(hdl!.id), { isBaseline: false, changeFromBaseline: -40 });

      // A correction that changes nothing records nothing.
      assert.lengthOf((yield* store.correctLab({ labId: typo!.id, unit: "mg/dL" })).revisions, 3);

      // Undone one step at a time, back to what was first filed and verified.
      const restoredDate = yield* store.undoLabCorrection({
        labId: typo!.id,
        reviewVersion: confirmedHdl!.reviewVersion,
      });
      assert.deepInclude(restoredDate, {
        labTestId: first!.labTestId,
        collected: "2026-01-02",
        ...uncomparedDraft,
      });
      assert.deepInclude(yield* read(hdl!.id), { isBaseline: true, changeFromBaseline: null });
      const [restoredBaseline] = yield* verifyLabs(store, [restoredDate]);
      assert.isTrue(restoredBaseline!.isBaseline);
      assert.strictEqual((yield* read(first!.id)).changeFromBaseline, 80);
      const restoredValue = yield* store.undoLabCorrection({
        labId: typo!.id,
        reviewVersion: restoredBaseline!.reviewVersion,
      });
      assert.deepInclude(restoredValue, {
        collected: "2026-03-10",
        value: 80,
        ...uncomparedDraft,
      });
      const [restoredReading] = yield* verifyLabs(store, [restoredValue]);
      assert.strictEqual(restoredReading!.changeFromBaseline, -80);
      const undone = yield* store.undoLabCorrection({
        labId: typo!.id,
        reviewVersion: restoredReading!.reviewVersion,
      });
      assert.deepInclude(undone, { value: 8, valueText: "8", status: "verified", revisions: [] });
      assert.strictEqual(
        yield* failureTag(store.undoLabCorrection({ labId: typo!.id })),
        "NoLabCorrectionError",
      );

      assert.deepStrictEqual(
        yield* refusedField(store.correctLab({ labId: typo!.id, collected: "2026-02-30" })),
        ["InvalidDateError", "collected"],
      );
      // The number and the text as written are replaced together, and never both left out.
      assert.deepStrictEqual(
        yield* refusedField(store.correctLab({ labId: typo!.id, value: null })),
        ["InvalidLabValueError", "value"],
      );
      assert.deepInclude(
        yield* store.correctLab({ labId: typo!.id, value: null, valueText: "haemolysed" }),
        { value: null, valueText: "haemolysed", changeFromBaseline: null },
      );
      assert.strictEqual(
        yield* failureTag(store.correctLab({ labId: "missing", value: 1 })),
        "LabNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("removes a lab or plan from every list, count and baseline, and puts it back", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Labs",
        labs: [
          { testAsWritten: "LDL", value: 160, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 80, unit: "mg/dL", collected: "2026-03-10" },
        ],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      const [first, second] = filed.labs;
      const plan = filed.plans[0]!;
      const seen = Effect.gen(function* () {
        const home = yield* store.getPatientHome(patient.id);
        const waiting = yield* store.listNeedsYou();
        return {
          labs: (yield* store.getPatientRecord({ patientId: patient.id })).labs.map((lab) => [
            lab.id,
            lab.isBaseline,
            lab.changeFromBaseline,
          ]),
          plans: (yield* store.listPlans({ patientId: patient.id })).length,
          drafts: [home.draftLabs, home.draftPlans],
          ahead: [home.upcomingPlans.length, (yield* store.listUpcomingPlans()).length],
          upcoming: (yield* store.getCounts()).upcoming,
          waiting: waiting.patients.map((entry) => [entry.draftLabs, entry.draftPlans]),
        };
      });
      const whole = {
        labs: [
          [first!.id, false, null],
          [second!.id, false, null],
        ],
        plans: 1,
        drafts: [2, 1],
        ahead: [1, 1],
        upcoming: 1,
        waiting: [[2, 1]],
      };
      assert.deepStrictEqual(yield* seen, whole);

      const hidden = yield* store.setLabRemoved({
        labId: first!.id,
        reviewVersion: first!.reviewVersion,
        removed: true,
      });
      const hiddenAgain = yield* store.setLabRemoved({
        labId: first!.id,
        reviewVersion: hidden.reviewVersion,
        removed: true,
      });
      assert.deepStrictEqual(hiddenAgain, hidden);
      const hiddenPlan = yield* store.setPlanRemoved({
        planId: plan.id,
        reviewVersion: plan.reviewVersion,
        removed: true,
      });
      assert.deepStrictEqual(yield* seen, {
        labs: [[second!.id, false, null]],
        plans: 0,
        drafts: [1, 0],
        ahead: [0, 0],
        upcoming: 0,
        waiting: [[1, 0]],
      });
      // What is removed is neither corrected, changed nor verified.
      assert.strictEqual(
        yield* failureTag(store.correctLab({ labId: first!.id, value: 1 })),
        "LabNotFoundError",
      );
      assert.strictEqual(
        yield* failureTag(store.updatePlan({ planId: plan.id, status: "done" })),
        "PlanNotFoundError",
      );
      assert.deepInclude(yield* store.verifyNote(filed.note.id, { labs: [second!], plans: [] }), {
        labsVerified: 1,
        plansPlanned: 0,
        patientActivated: true,
      });

      // A whole-note verification must also skip the removed rows.
      assert.deepInclude(yield* store.verifyNote(filed.note.id), {
        labsVerified: 0,
        plansPlanned: 0,
      });
      yield* store.setLabRemoved({
        labId: first!.id,
        reviewVersion: hidden.reviewVersion,
        removed: false,
      });
      yield* store.setPlanRemoved({
        planId: plan.id,
        reviewVersion: hiddenPlan.reviewVersion,
        removed: false,
      });
      assert.deepStrictEqual(yield* seen, {
        ...whole,
        labs: [
          [first!.id, false, null],
          [second!.id, true, null],
        ],
        drafts: [1, 1],
        waiting: [[1, 1]],
      });

      // A restored draft cannot displace the verified baseline until explicitly reviewed.
      const [restored] = yield* store.listLabs({ patientId: patient.id });
      assert.strictEqual(restored!.id, first!.id);
      const [baseline] = yield* verifyLabs(store, [restored!]);
      const verified = {
        ...whole,
        labs: [
          [first!.id, true, null],
          [second!.id, false, -80],
        ],
        drafts: [0, 1],
        waiting: [[0, 1]],
      };
      assert.deepStrictEqual(yield* seen, verified);
      const removed = yield* store.setLabRemoved({
        labId: first!.id,
        reviewVersion: baseline!.reviewVersion,
        removed: true,
      });
      assert.deepStrictEqual(yield* seen, { ...verified, labs: [[second!.id, true, null]] });
      yield* store.setLabRemoved({
        labId: first!.id,
        reviewVersion: removed.reviewVersion,
        removed: false,
      });
      assert.deepStrictEqual(yield* seen, verified);

      assert.strictEqual(
        yield* failureTag(store.setLabRemoved({ labId: plan.id, removed: true })),
        "LabNotFoundError",
      );
      assert.strictEqual(
        yield* failureTag(store.setPlanRemoved({ planId: "missing", removed: false })),
        "PlanNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("marks a plan done with its day, cancels, reopens and changes it", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Plans",
        plans: [
          { title: "Clinic visit", due: "2026-11-25", type: "follow_up" },
          { title: "EEG", due: "2026-11-27", type: "procedure" },
        ],
      });
      const [visit, eeg] = filed.plans;
      const today = (yield* store.upsertThreadNote({
        threadId: "thread-9",
        patientId: null,
        title: "Today",
      })).date;

      // A draft that is closed and reopened is a draft again: reopening verifies nothing.
      assert.deepInclude(yield* store.updatePlan({ planId: eeg!.id, status: "done" }), {
        status: "done",
        doneOn: today,
      });
      assert.deepInclude(yield* store.updatePlan({ planId: eeg!.id, status: "open" }), {
        status: "draft",
        doneOn: null,
      });

      yield* store.verifyNote(filed.note.id);
      const done = yield* store.updatePlan({
        planId: visit!.id,
        status: "done",
        doneOn: "2026-11-20",
      });
      assert.deepInclude(done, { status: "done", doneOn: "2026-11-20", due: "2026-11-25" });
      assert.deepStrictEqual(
        (yield* store.listUpcomingPlans()).map((plan) => plan.id),
        [eeg!.id],
      );
      assert.deepInclude(yield* store.updatePlan({ planId: visit!.id, doneOn: "2026-11-21" }), {
        status: "done",
        doneOn: "2026-11-21",
      });
      assert.deepInclude(yield* store.updatePlan({ planId: visit!.id, status: "cancelled" }), {
        status: "cancelled",
        doneOn: null,
      });
      assert.deepInclude(yield* store.updatePlan({ planId: visit!.id, status: "open" }), {
        status: "planned",
        doneOn: null,
      });

      // The doctor's own change of a confirmed plan stays confirmed; an agent's is a draft again.
      assert.deepInclude(
        yield* store.updatePlan({
          planId: visit!.id,
          title: "  Clinic visit, with MRI ",
          due: "2026-12-02",
        }),
        { title: "Clinic visit, with MRI", due: "2026-12-02", status: "planned" },
      );
      assert.deepInclude(
        yield* store.updatePlan({ planId: visit!.id, threadId: "thread-1", due: "2026-12-03" }),
        { due: "2026-12-03", status: "draft" },
      );

      const refused = (fields: Omit<Parameters<Store["updatePlan"]>[0], "planId">) =>
        refusedField(store.updatePlan({ planId: visit!.id, ...fields }));
      assert.deepStrictEqual(yield* refused({ due: "2026-13-01" }), ["InvalidDateError", "due"]);
      assert.deepStrictEqual(yield* refused({ title: " " }), ["BlankFieldError", "title"]);
      assert.deepStrictEqual(yield* refused({ status: "done", doneOn: "20 Nov" }), [
        "InvalidDateError",
        "doneOn",
      ]);
      assert.deepStrictEqual(yield* refused({ doneOn: "2026-11-20" }), [
        "PlanNotDoneError",
        undefined,
      ]);
      assert.deepStrictEqual(yield* refused({ status: "planned" as never }), [
        "InvalidChoiceError",
        "status",
      ]);
      assert.strictEqual(
        yield* failureTag(store.updatePlan({ planId: "missing", status: "done" })),
        "PlanNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("verifies one draft result or plan, and returns it to draft", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Visit",
        labs: [ldl, { ...ldl, testAsWritten: "HDL" }],
        plans: [plan, { ...plan, title: "EEG" }],
      });
      const inbox = yield* store.fileFromThread({
        threadId: "thread-2",
        patientId: null,
        title: "Unknown",
        labs: [ldl],
        plans: [plan],
      });
      const statuses = Effect.gen(function* () {
        const labs = yield* store.listLabs({ patientId: patient.id });
        const plans = yield* store.listPlans({ patientId: patient.id });
        return [
          (yield* store.getPatient(patient.id)).status,
          ...filed.labs.map((filedLab) => labs.find((lab) => lab.id === filedLab.id)?.status),
          ...filed.plans.map((filedPlan) => plans.find((row) => row.id === filedPlan.id)?.status),
        ];
      });
      const set = (row: "lab" | "plan", id: string, verified: boolean) =>
        Effect.gen(function* () {
          const current = yield* store.getPatientRecord({ patientId: patient.id });
          const rows = row === "lab" ? current.labs : current.plans;
          const reviewVersion = rows.find((item) => item.id === id)?.reviewVersion ?? "missing";
          if (row === "lab") yield* store.setLabVerified({ labId: id, verified, reviewVersion });
          else yield* store.setPlanVerified({ planId: id, verified, reviewVersion });
        });

      yield* set("lab", filed.labs[0]!.id, true);
      assert.deepStrictEqual(yield* statuses, ["active", "verified", "draft", "draft", "draft"]);
      yield* set("plan", filed.plans[1]!.id, true);
      yield* set("plan", filed.plans[1]!.id, true);
      assert.deepStrictEqual(yield* statuses, ["active", "verified", "draft", "draft", "planned"]);
      yield* set("lab", filed.labs[0]!.id, false);
      yield* set("plan", filed.plans[1]!.id, false);
      assert.deepStrictEqual(yield* statuses, ["active", "draft", "draft", "draft", "draft"]);

      // A plan that is done is neither a draft nor planned, so this leaves it alone.
      yield* store.updatePlan({ planId: filed.plans[0]!.id, status: "done" });
      yield* set("plan", filed.plans[0]!.id, false);
      yield* set("plan", filed.plans[0]!.id, true);
      assert.strictEqual((yield* statuses)[3], "done");

      assert.strictEqual(
        yield* failureTag(set("lab", inbox.labs[0]!.id, true)),
        "NoteInInboxError",
      );
      assert.strictEqual(
        yield* failureTag(set("plan", inbox.plans[0]!.id, true)),
        "NoteInInboxError",
      );
      assert.strictEqual(yield* failureTag(set("lab", "missing", true)), "LabNotFoundError");
      assert.strictEqual(yield* failureTag(set("plan", "missing", false)), "PlanNotFoundError");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("moves a patient's note back to the Inbox with its labs and plans as drafts", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const earlier = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "January",
        labs: [{ testAsWritten: "LDL", value: 160, unit: "mg/dL", collected: "2026-01-10" }],
      });
      const later = yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: patient.id,
        title: "March",
        labs: [{ testAsWritten: "LDL", value: 80, unit: "mg/dL", collected: "2026-03-10" }],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      yield* store.verifyNote(earlier.note.id, { labs: earlier.labs, plans: earlier.plans });
      yield* store.verifyNote(later.note.id, { labs: later.labs, plans: later.plans });
      const labs = (owner: PatientStore.RowOwner) =>
        store
          .listLabs(owner)
          .pipe(
            Effect.map((rows) =>
              rows.map((lab) => [
                lab.value,
                lab.status,
                lab.isBaseline,
                lab.changeFromBaseline,
                lab.notCompared,
              ]),
            ),
          );
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), [
        [160, "verified", true, null, "first_result"],
        [80, "verified", false, -80, null],
      ]);

      // The note that held the baseline leaves: the patient's other result takes over.
      const moved = yield* store.moveNoteToInbox({ noteId: earlier.note.id });
      assert.deepInclude(moved, { id: earlier.note.id, patientId: null, threadId: "thread-1" });
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), [
        [80, "verified", true, null, "first_result"],
      ]);
      assert.deepStrictEqual(yield* labs({ inbox: true }), [
        [160, "draft", false, null, "in_inbox"],
      ]);
      // Withdrawing a note does not transfer the conversation.
      assert.strictEqual(
        Option.getOrNull(yield* store.getThreadPatient("thread-1"))?.id,
        patient.id,
      );

      const returned = yield* store.moveNoteToInbox({ noteId: later.note.id });
      assert.strictEqual(returned.id, later.note.id);
      assert.deepStrictEqual(
        (yield* store.listLabs({ inbox: true, sourceNoteId: returned.id })).map((lab) => [
          lab.value,
          lab.status,
          lab.patientId,
        ]),
        [[80, "draft", null]],
      );
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), []);
      assert.deepStrictEqual(
        (yield* store.listPlans({ inbox: true })).map((plan) => [plan.title, plan.status]),
        [["Clinic visit", "draft"]],
      );
      assert.lengthOf((yield* store.getPatientRecord({ patientId: patient.id })).notes, 0);

      // And forward again, as the existing move does.
      yield* assignInbox(store, earlier.note.id, patient.id);
      yield* assignInbox(store, later.note.id, patient.id);
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), [
        [160, "draft", false, null, null],
        [80, "draft", false, null, null],
      ]);
      const [january, march] = yield* store.listLabs({ patientId: patient.id });
      yield* verifyLabs(store, [march!]);
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), [
        [160, "draft", false, null, null],
        [80, "verified", true, null, "first_result"],
      ]);
      yield* verifyLabs(store, [january!]);
      assert.deepStrictEqual(yield* labs({ patientId: patient.id }), [
        [160, "verified", true, null, "first_result"],
        [80, "verified", false, -80, null],
      ]);

      assert.strictEqual(
        yield* failureTag(
          store
            .moveNoteToInbox({ noteId: earlier.note.id })
            .pipe(Effect.andThen(store.moveNoteToInbox({ noteId: earlier.note.id }))),
        ),
        "NoteAlreadyInInboxError",
      );
      assert.strictEqual(
        yield* failureTag(store.moveNoteToInbox({ noteId: "missing" })),
        "NoteNotFoundError",
      );
      assert.strictEqual(
        (yield* store.getThreadIdentity("thread-1")).reservedPatientId,
        patient.id,
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("merges a returned note into the Inbox note its thread already has", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const forPatient = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "For Wayan",
        summary: "Filed for Wayan",
        labs: [{ testAsWritten: "LDL", value: 160, unit: "mg/dL", collected: "2026-01-10" }],
        files: [{ name: "sheet.pdf", path: "C:\\sheets\\sheet.pdf" }],
      });
      const inInbox = yield* store.fileFromThread({
        threadId: "thread-1",
        patientId: null,
        title: "Unknown",
        summary: "Someone else",
        plans: [{ title: "EEG", due: "2026-11-27", type: "procedure" }],
      });

      const merged = yield* store.moveNoteToInbox({ noteId: forPatient.note.id });
      assert.deepInclude(merged, {
        id: inInbox.note.id,
        patientId: null,
        title: "Unknown",
        summary: "Someone else\n\nFiled for Wayan",
      });
      assert.deepStrictEqual(
        (yield* store.listLabs({ inbox: true })).map((lab) => lab.sourceNoteId),
        [inInbox.note.id],
      );
      assert.lengthOf(yield* store.listPlans({ inbox: true, sourceNoteId: inInbox.note.id }), 1);
      assert.lengthOf(yield* store.addNoteFiles({ noteId: inInbox.note.id, files: [] }), 1);
      assert.strictEqual(
        yield* failureTag(store.moveNoteToInbox({ noteId: forPatient.note.id })),
        "NoteNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lets a thread change only its patient's rows and what its own notes filed", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const ldl = { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-04-10" };
      const plan = { title: "Clinic visit", due: "2026-11-25", type: "follow_up" } as const;
      const ofWayan = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: wayan.id,
        title: "Wayan",
        labs: [ldl],
        plans: [plan],
      });
      const ofMade = yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: made.id,
        title: "Made",
        labs: [ldl],
        plans: [plan],
      });
      const inbox = yield* store.fileFromThread({
        threadId: "thread-3",
        patientId: null,
        title: "Unknown",
        labs: [ldl],
        plans: [plan],
      });
      const attempts = (threadId: string, filed: typeof ofWayan) =>
        Effect.all([
          failureTag(store.correctLab({ threadId, labId: filed.labs[0]!.id, value: 101 })),
          failureTag(store.setLabRemoved({ threadId, labId: filed.labs[0]!.id, removed: false })),
          failureTag(
            store.setPlanRemoved({ threadId, planId: filed.plans[0]!.id, removed: false }),
          ),
          failureTag(store.updatePlan({ threadId, planId: filed.plans[0]!.id, due: "2026-11-26" })),
        ]);
      const allowed = ["succeeded", "succeeded", "succeeded", "succeeded"];
      const refused = Array.from({ length: 4 }, () => "RowOutOfReachError");

      // Another thread linked to the same patient reaches the patient's rows too.
      yield* confirmLink(store, "thread-4", wayan.id);
      assert.deepStrictEqual(yield* attempts("thread-1", ofWayan), allowed);
      assert.deepStrictEqual(yield* attempts("thread-4", ofWayan), allowed);
      assert.deepStrictEqual(yield* attempts("thread-3", inbox), allowed);

      assert.deepStrictEqual(yield* attempts("thread-1", ofMade), refused);
      assert.deepStrictEqual(yield* attempts("thread-1", inbox), refused);
      assert.deepStrictEqual(yield* attempts("thread-9", ofWayan), refused);
      assert.deepStrictEqual(
        (yield* store.listLabs({ patientId: made.id })).map((lab) => [lab.value, lab.revisions]),
        [[100, []]],
      );

      yield* unlink(store, "thread-1");
      assert.deepStrictEqual(yield* attempts("thread-1", ofWayan), refused);
      assert.deepStrictEqual(yield* attempts("thread-4", ofWayan), allowed);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("makes a plan a draft whenever an agent changed its title or due date", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Plans",
        plans: [
          { title: "Clinic visit", due: "2026-11-25", type: "follow_up" },
          { title: "EEG", due: "2026-11-27", type: "procedure" },
          { title: "MRI", due: "2026-11-28", type: "imaging" },
          { title: "Lipids", due: "2026-11-29", type: "lab" },
        ],
      });
      yield* store.verifyNote(filed.note.id);
      const [visit, eeg, mri, lipids] = filed.plans.map((plan) => plan.id);
      const threadId = "thread-1";

      // Closed and retitled in one call, then reopened: the doctor never saw the new title.
      yield* store.updatePlan({ threadId, planId: visit!, status: "done", title: "Home visit" });
      assert.deepInclude(yield* store.updatePlan({ threadId, planId: visit!, status: "open" }), {
        title: "Home visit",
        status: "draft",
      });

      // Changed while closed, in a call of its own, and reopened by the doctor.
      yield* store.updatePlan({ planId: eeg!, status: "cancelled" });
      yield* store.updatePlan({ threadId, planId: eeg!, due: "2026-12-05" });
      assert.deepInclude(yield* store.updatePlan({ planId: eeg!, status: "open" }), {
        due: "2026-12-05",
        status: "draft",
      });

      // Changed, then moved from done to cancelled before it is opened again.
      yield* store.updatePlan({ threadId, planId: mri!, status: "done", title: "MRI brain" });
      yield* store.updatePlan({ threadId, planId: mri!, status: "cancelled" });
      assert.strictEqual(
        (yield* store.updatePlan({ threadId, planId: mri!, status: "open" })).status,
        "draft",
      );

      // Done or cancelled by an agent with nothing else changed takes effect, and reopening
      // gives the confirmed plan back. The doctor's own change of a title confirms it still.
      yield* store.updatePlan({ threadId, planId: lipids!, status: "done" });
      assert.strictEqual(
        (yield* store.updatePlan({ threadId, planId: lipids!, status: "open" })).status,
        "planned",
      );
      yield* store.updatePlan({ planId: lipids!, status: "cancelled", title: "Lipid panel" });
      assert.deepInclude(yield* store.updatePlan({ threadId, planId: lipids!, status: "open" }), {
        title: "Lipid panel",
        status: "planned",
      });
    }).pipe(Effect.provide(layerStore)),
  );

  it("reads a written result as a number in Indonesian and in English notation", () => {
    const readings = (text: string) => [...writtenNumberReadings(text)].toSorted((a, b) => a - b);
    assert.deepStrictEqual(readings("165"), [165]);
    assert.deepStrictEqual(readings(" -0.5 "), [-0.5]);
    assert.deepStrictEqual(readings("2,6"), [2.6]);
    assert.deepStrictEqual(readings("2.6"), [2.6]);
    assert.deepStrictEqual(readings("9800"), [9800]);
    assert.deepStrictEqual(readings("9.800"), [9.8, 9800]);
    assert.deepStrictEqual(readings("9,800"), [9.8, 9800]);
    assert.deepStrictEqual(readings("1.234.567,5"), [1234567.5]);
    assert.deepStrictEqual(readings("1,234,567.5"), [1234567.5]);
    assert.deepStrictEqual(readings("12.34"), [12.34]);
    for (const text of ["negative", "<0,5", "1+", "", "1,2,3", "1.2.3", "12 mg/dL", "4,5-5,5"]) {
      assert.deepStrictEqual(readings(text), [], text);
    }
  });

  it.effect("refuses a conflicting lab number before filing any part of the message", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const result = { testAsWritten: "Creatinine", collected: "2026-01-10", unit: "mg/dL" };
      const file = (valueText: string, value: number | null) =>
        fileLinked(store, {
          threadId: "thread-1",
          patientId: patient.id,
          title: "Lab sheet",
          labs: [
            { ...result, value: 1.1, valueText: "1,1" },
            { ...result, collected: "2026-02-10", value, valueText },
          ],
          plans: [{ title: "Repeat", type: "lab", due: "2026-03-10" }],
        });
      assert.strictEqual(yield* failureTag(file("1,2", 12)), "LabValueMismatchError");
      assert.strictEqual(yield* failureTag(file("9.800", 9800)), "LabValueMismatchError");
      assert.strictEqual(yield* failureTag(file("9.800", 9.8)), "LabValueMismatchError");
      assert.strictEqual(yield* failureTag(file("<0,5", 0.5)), "LabValueMismatchError");
      assert.deepInclude(yield* store.getPatientRecord({ patientId: patient.id }), {
        notes: [],
        labs: [],
        plans: [],
      });
      const filed = yield* file("9.800", null);
      assert.strictEqual(
        yield* failureTag(
          store.correctLab({
            threadId: "thread-1",
            labId: filed.labs[1]!.id,
            value: 9800,
            valueText: "9.800",
          }),
        ),
        "LabValueMismatchError",
      );
      assert.deepInclude(filed.labs[1]!, {
        valueText: "9.800",
        value: null,
        changeFromBaseline: null,
      });
      assert.deepInclude(
        yield* store.correctLab({ labId: filed.labs[0]!.id, valueText: "1.200" }),
        {
          value: null,
          valueText: "1.200",
        },
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("corrects the number and the result as written together, never one alone", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Labs",
        labs: [
          { testAsWritten: "LDL", value: 160, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 150, unit: "mg/dL", collected: "2026-02-10" },
        ],
      });
      const labId = filed.labs[1]!.id;
      const stored = store
        .listLabs({ patientId: patient.id })
        .pipe(Effect.map((labs) => labs.map((lab) => [lab.value, lab.valueText])));
      const refusal = (fields: { readonly value?: number | null; readonly valueText?: string }) =>
        store.correctLab({ labId, ...fields }).pipe(
          Effect.match({
            onFailure: (error) =>
              error._tag === "LabValueMismatchError" ? error.reason : error._tag,
            onSuccess: () => "succeeded",
          }),
        );

      // A number written alone would be stored with no number and drop out of comparison.
      assert.strictEqual(yield* refusal({ valueText: "165" }), "text_is_a_number");
      assert.strictEqual(yield* refusal({ valueText: "2,6" }), "text_is_a_number");
      assert.strictEqual(yield* refusal({ value: null, valueText: "165" }), "text_is_a_number");
      // The number and the text say two things.
      assert.strictEqual(
        yield* refusal({ value: 160, valueText: "negative" }),
        "text_is_not_the_number",
      );
      assert.strictEqual(
        yield* refusal({ value: 160, valueText: "165" }),
        "text_is_not_the_number",
      );
      assert.strictEqual(yield* refusal({ value: 26, valueText: "2,6" }), "text_is_not_the_number");
      assert.deepStrictEqual(yield* stored, [
        [160, "160"],
        [150, "150"],
      ]);
      // A refusal says which field, and no value.
      const message = yield* store.correctLab({ labId, value: 160, valueText: "negative" }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      assert.notInclude(message, "160");
      assert.notInclude(message, "negative");

      // Either notation reads as the number.
      for (const [value, valueText] of [
        [2.6, "2,6"],
        [2.6, "2.6"],
        [9800, "9.800"],
        [9800, "9800"],
        [9.8, "9.800"],
        [165, "165"],
      ] as const) {
        assert.deepInclude(yield* store.correctLab({ labId, value, valueText }), {
          value,
          valueText,
        });
      }
      // The number alone is written as it is; a result that is no number has none.
      assert.deepInclude(yield* store.correctLab({ labId, value: 170 }), {
        value: 170,
        valueText: "170",
      });
      const belowLimit = yield* store.correctLab({ labId, valueText: "<0,5" });
      assert.deepInclude(belowLimit, { value: null, valueText: "<0,5" });
      const [verified] = yield* verifyLabs(store, [belowLimit]);
      assert.deepInclude(verified, {
        value: null,
        valueText: "<0,5",
        notCompared: "result_has_no_number",
      });
      assert.deepInclude(yield* store.correctLab({ labId, value: null, valueText: "negative" }), {
        value: null,
        valueText: "negative",
      });
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("adds nothing when a retried filing repeats a result since corrected or removed", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const message = {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Labs",
        labs: [
          { testAsWritten: "LDL", value: 120, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "HDL", value: 40, unit: "mg/dL", collected: "2026-01-10" },
        ],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      } as const;
      const filed = yield* fileLinked(store, message);
      const [ldl, hdl] = filed.labs;
      const plan = filed.plans[0]!;
      const values = store
        .listLabs({ patientId: patient.id })
        .pipe(Effect.map((labs) => labs.map((lab) => [lab.testAsWritten, lab.value])));

      // 120 was a typo for 12; the same call again must not bring 120 back.
      yield* store.correctLab({ labId: ldl!.id, value: 12 });
      const again = yield* store.fileFromThread(message);
      assert.deepStrictEqual(
        again.labs.map((lab) => [lab.id, lab.value]),
        [
          [ldl!.id, 12],
          [hdl!.id, 40],
        ],
      );
      assert.deepStrictEqual(yield* values, [
        ["LDL", 12],
        ["HDL", 40],
      ]);

      // Removed, filed again, restored: one row each, not two.
      yield* store.setLabRemoved({ labId: hdl!.id, removed: true });
      yield* store.setPlanRemoved({ planId: plan.id, removed: true });
      const afterRemoval = yield* store.fileFromThread(message);
      assert.deepStrictEqual(
        afterRemoval.labs.map((lab) => lab.id),
        [ldl!.id],
      );
      assert.deepStrictEqual(afterRemoval.plans, []);
      yield* store.setLabRemoved({ labId: hdl!.id, removed: false });
      yield* store.setPlanRemoved({ planId: plan.id, removed: false });
      assert.deepStrictEqual(yield* values, [
        ["LDL", 12],
        ["HDL", 40],
      ]);
      assert.lengthOf(yield* store.listPlans({ patientId: patient.id }), 1);

      // A correction undone leaves the first value, which is still not filed twice.
      yield* store.undoLabCorrection({ labId: ldl!.id });
      yield* store.fileFromThread(message);
      assert.deepStrictEqual(yield* values, [
        ["LDL", 120],
        ["HDL", 40],
      ]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("brings an archived patient back to the status held before", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const fresh = yield* store.createPatient({ name: "Wayan" });
      const seen = yield* store.createPatient({ name: "Made" });
      yield* store.updatePatient(seen.id, { status: "active" });
      const status = (patientId: string, fields: Parameters<Store["updatePatient"]>[1]) =>
        store.updatePatient(patientId, fields).pipe(Effect.map((patient) => patient.status));

      assert.strictEqual(yield* status(fresh.id, { archived: true }), "archived");
      // Archiving twice does not forget what the patient was.
      assert.strictEqual(yield* status(fresh.id, { archived: true }), "archived");
      assert.strictEqual(yield* status(fresh.id, { archived: false }), "new");
      assert.strictEqual(yield* status(seen.id, { archived: true }), "archived");
      assert.strictEqual(yield* status(seen.id, { archived: false }), "active");
      // Bringing back a patient who is not archived changes nothing.
      assert.strictEqual(yield* status(fresh.id, { archived: false }), "new");
      // The agent's status field archives the same way.
      assert.strictEqual(yield* status(fresh.id, { status: "archived" }), "archived");
      assert.strictEqual(yield* status(fresh.id, { archived: false }), "new");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses a URN with no letter or digit, on a new patient and on a change", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan", urn: "00-12-34-56" });
      assert.deepStrictEqual(yield* refusedField(store.updatePatient(patient.id, { urn: "---" })), [
        "BlankFieldError",
        "urn",
      ]);
      assert.deepStrictEqual(
        yield* refusedField(store.createPatient({ name: "Made", urn: " . " })),
        ["BlankFieldError", "urn"],
      );
      assert.strictEqual((yield* store.getPatient(patient.id)).urn, "00-12-34-56");
      // No URN at all is still allowed, and clears the one a patient has.
      assert.isNull((yield* store.updatePatient(patient.id, { urn: null })).urn);
      assert.isNull((yield* store.updatePatient(patient.id, { urn: "  " })).urn);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("changes nothing, and no timestamp, when a plan is sent no change", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Plans",
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      const plan = filed.plans[0]!;
      const activity = store.getPatient(patient.id).pipe(Effect.map((read) => read.lastActivityAt));
      const before = yield* activity;
      yield* TestClock.adjust(Duration.minutes(1));

      const same = yield* store.updatePlan({ planId: plan.id });
      assert.strictEqual(same.updatedAt, plan.updatedAt);
      assert.strictEqual(
        (yield* store.updatePlan({ planId: plan.id, title: " Clinic visit ", due: "2026-11-25" }))
          .updatedAt,
        plan.updatedAt,
      );
      assert.strictEqual(
        (yield* store.updatePlan({ planId: plan.id, status: "open" })).updatedAt,
        plan.updatedAt,
      );
      assert.strictEqual(yield* activity, before);

      const changed = yield* store.updatePlan({ planId: plan.id, due: "2026-11-26" });
      assert.notStrictEqual(changed.updatedAt, plan.updatedAt);
      assert.notStrictEqual(yield* activity, before);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("undoes the correction it names and no other, and says who corrected", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const threadId = "thread-1";
      const filed = yield* fileLinked(store, {
        threadId,
        patientId: patient.id,
        title: "Labs",
        labs: [{ testAsWritten: "LDL", value: 120, unit: "mg/dL", collected: "2026-01-10" }],
      });
      const labId = filed.labs[0]!.id;
      const now = store.listLabs({ patientId: patient.id }).pipe(
        Effect.map((labs) => ({
          value: labs[0]!.value,
          was: labs[0]!.revisions.map((revision) => [revision.value, revision.correctedBy]),
        })),
      );

      const byDoctor = yield* store.correctLab({ labId, value: 125 });
      const doctorsRevision = byDoctor.revisions[0]!.id;
      const byAgent = yield* store.correctLab({ labId, threadId, value: 130 });
      assert.deepStrictEqual(yield* now, {
        value: 130,
        was: [
          [125, "agent"],
          [120, "doctor"],
        ],
      });

      // The doctor's Undo was for 120 to 125. The agent has corrected since: nothing is undone.
      assert.strictEqual(
        yield* failureTag(store.undoLabCorrection({ labId, revisionId: doctorsRevision })),
        "RowChangedError",
      );
      assert.strictEqual((yield* now).value, 130);

      const undone = yield* store.undoLabCorrection({
        labId,
        revisionId: byAgent.revisions[0]!.id,
      });
      assert.strictEqual(undone.value, 125);
      assert.strictEqual(
        (yield* store.undoLabCorrection({ labId, revisionId: doctorsRevision })).value,
        120,
      );
      // Undone already: a second click finds the row changed, not another correction to undo.
      assert.strictEqual(
        yield* failureTag(store.undoLabCorrection({ labId, revisionId: doctorsRevision })),
        "RowChangedError",
      );
      assert.strictEqual(
        yield* failureTag(store.undoLabCorrection({ labId })),
        "NoLabCorrectionError",
      );
      assert.deepStrictEqual(yield* now, { value: 120, was: [] });
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses an undo of a result or plan that changed since the change it undoes", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const threadId = "thread-1";
      const filed = yield* fileLinked(store, {
        threadId,
        patientId: patient.id,
        title: "Visit",
        labs: [{ testAsWritten: "LDL", value: 120, unit: "mg/dL", collected: "2026-01-10" }],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      yield* store.verifyNote(filed.note.id);
      const labId = filed.labs[0]!.id;
      const planId = filed.plans[0]!.id;
      const later = TestClock.adjust(Duration.minutes(1));
      const plan = store
        .listPlans({ patientId: patient.id })
        .pipe(Effect.map((plans) => [plans[0]?.title, plans[0]?.status]));

      // Marked done by the doctor; an agent reopens and retitles it; the doctor's Undo is late.
      yield* later;
      const done = yield* store.updatePlan({ planId, status: "done" });
      yield* later;
      yield* store.updatePlan({ threadId, planId, status: "open", title: "Home visit" });
      assert.strictEqual(
        yield* failureTag(
          store.updatePlan({ planId, status: "open", ifUpdatedAt: done.updatedAt }),
        ),
        "RowChangedError",
      );
      assert.deepStrictEqual(yield* plan, ["Home visit", "draft"]);
      // A retitle undone against the row as it now is goes through.
      const current = (yield* store.listPlans({ patientId: patient.id }))[0]!;
      assert.strictEqual(
        (yield* store.updatePlan({
          planId,
          title: "Clinic visit",
          ifUpdatedAt: current.updatedAt,
        })).title,
        "Clinic visit",
      );

      // Verified, then returned to draft from the toast, unless it changed in between.
      yield* later;
      const verified = yield* store.setPlanVerified({
        planId,
        verified: true,
        reviewVersion: (yield* store.listPlans({ patientId: patient.id }))[0]!.reviewVersion,
      });
      yield* later;
      yield* store.updatePlan({ threadId, planId, due: "2026-12-01" });
      assert.strictEqual(
        yield* failureTag(
          store.setPlanVerified({
            planId,
            verified: true,
            reviewVersion: verified.reviewVersion,
            ifUpdatedAt: verified.updatedAt,
          }),
        ),
        "RowChangedError",
      );

      // Removed by the doctor; an agent puts it back and changes it; the Undo does not claim it.
      yield* later;
      const removed = yield* store.setPlanRemoved({ planId, removed: true });
      yield* later;
      yield* store.setPlanRemoved({ threadId, planId, removed: false });
      assert.strictEqual(
        yield* failureTag(
          store.setPlanRemoved({ planId, removed: false, ifUpdatedAt: removed.updatedAt }),
        ),
        "RowChangedError",
      );

      // The same for a result: removed, restored and corrected by an agent meanwhile.
      yield* later;
      const labRemoved = yield* store.setLabRemoved({ labId, removed: true });
      const untouched = yield* store.setLabRemoved({
        labId,
        removed: false,
        ifUpdatedAt: labRemoved.updatedAt,
      });
      yield* later;
      const labVerified = yield* store.setLabVerified({
        labId,
        verified: false,
        reviewVersion: (yield* store.listLabs({ patientId: patient.id }))[0]!.reviewVersion,
        ifUpdatedAt: untouched.updatedAt,
      });
      yield* later;
      yield* store.correctLab({ threadId, labId, value: 12 });
      assert.strictEqual(
        yield* failureTag(
          store.setLabVerified({
            labId,
            verified: true,
            reviewVersion: labVerified.reviewVersion,
            ifUpdatedAt: labVerified.updatedAt,
          }),
        ),
        "RowChangedError",
      );
      assert.strictEqual(
        yield* failureTag(
          store.setLabRemoved({ labId, removed: true, ifUpdatedAt: labVerified.updatedAt }),
        ),
        "RowChangedError",
      );
      assert.deepStrictEqual(
        (yield* store.listLabs({ patientId: patient.id })).map((lab) => [lab.value, lab.status]),
        [[12, "draft"]],
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("takes a spelling off or adds one without replacing the others", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({
        name: "Wayan Sudarma",
        alsoWrittenAs: ["I Wayan"],
      });
      // The doctor's rename, a spelling an agent adds meanwhile, then the rename undone.
      const renamed = yield* store.updatePatient(patient.id, { name: "Wayan Sudarme" });
      assert.deepStrictEqual(renamed.alsoWrittenAs, ["I Wayan", "Wayan Sudarma"]);
      yield* store.updatePatient(patient.id, { addSpelling: "Wyn Sudarma" });
      const undone = yield* store.updatePatient(patient.id, {
        name: "Wayan Sudarma",
        removeSpellings: ["wayan  sudarme"],
      });
      assert.deepStrictEqual(
        [undone.name, undone.alsoWrittenAs],
        ["Wayan Sudarma", ["I Wayan", "Wyn Sudarma"]],
      );
      const swapped = yield* store.updatePatient(patient.id, {
        removeSpellings: ["I Wayan"],
        addSpellings: ["Pak Wayan", "Wyn Sudarma"],
      });
      assert.deepStrictEqual(swapped.alsoWrittenAs, ["Wyn Sudarma", "Pak Wayan"]);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects stale reviews even when edits and patient changes share a timestamp", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const other = yield* store.createPatient({ name: "Made" });
      const filed = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Review",
        labs: [{ testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-01-10" }],
        plans: [{ title: "Visit", due: "2026-01-12", type: "follow_up" }],
      });
      const noteId = filed.note.id;
      const lab = filed.labs[0]!;
      const plan = filed.plans[0]!;
      const corrected = yield* store.correctLab({ labId: lab.id, value: 110 });
      assert.strictEqual(corrected.updatedAt, lab.updatedAt);
      assert.strictEqual(yield* failureTag(store.verifyNote(noteId, filed)), "RowChangedError");
      assert.strictEqual(
        yield* failureTag(
          store.setLabVerified({ labId: lab.id, verified: true, reviewVersion: lab.reviewVersion }),
        ),
        "RowChangedError",
      );
      const changed = yield* store.updatePlan({ planId: plan.id, due: "2026-01-15" });
      assert.strictEqual(changed.updatedAt, plan.updatedAt);
      assert.strictEqual(
        yield* failureTag(store.verifyNote(noteId, { labs: [corrected], plans: [plan] })),
        "RowChangedError",
      );
      assert.strictEqual(
        yield* failureTag(
          store.setPlanVerified({
            planId: plan.id,
            verified: true,
            reviewVersion: plan.reviewVersion,
          }),
        ),
        "RowChangedError",
      );
      const beforeMove = yield* store.getPatientRecord({ patientId: patient.id });
      assert.strictEqual(beforeMove.patient.status, "new");
      assert.strictEqual(beforeMove.labs[0]!.status, "draft");
      assert.strictEqual(beforeMove.plans[0]!.status, "draft");
      const originalRef = yield* store.threadReviewRef(beforeMove.notes[0]!, beforeMove);

      yield* store.moveNoteToInbox({ noteId });
      assert.strictEqual(
        yield* failureTag(assignInbox(store, noteId, other.id)),
        "PatientIdentityConflictError",
      );
      assert.deepStrictEqual((yield* store.getPatientRecord({ patientId: other.id })).notes, []);
      yield* assignInbox(store, noteId, patient.id);
      assert.strictEqual(
        yield* failureTag(store.verifyThreadNote({ threadId: "thread-1", reviewRef: originalRef })),
        "ThreadReviewRequiredError",
      );
      assert.strictEqual(
        yield* failureTag(store.verifyNote(noteId, beforeMove)),
        "RowChangedError",
      );
      const moved = yield* store.getPatientRecord({ patientId: patient.id });
      assert.strictEqual(moved.patient.status, "new");
      assert.strictEqual(moved.labs[0]!.status, "draft");
      assert.strictEqual(moved.plans[0]!.status, "draft");
      const movedRef = yield* store.threadReviewRef(moved.notes[0]!, moved);
      const verified = yield* store.verifyNote(noteId, moved);
      yield* store.returnNoteRowsToDraft(noteId, verified.reviewed);
      assert.strictEqual(
        yield* failureTag(store.verifyThreadNote({ threadId: "thread-1", reviewRef: movedRef })),
        "ThreadReviewRequiredError",
      );
      const refreshed = yield* store.getPatientRecord({ patientId: patient.id });
      yield* store.verifyThreadNote({
        threadId: "thread-1",
        reviewRef: yield* store.threadReviewRef(refreshed.notes[0]!, refreshed),
      });
      assert.strictEqual(
        yield* failureTag(store.returnNoteRowsToDraft(noteId, verified.reviewed)),
        "RowChangedError",
      );
      const current = yield* store.getPatientRecord({ patientId: patient.id });
      assert.strictEqual(current.labs[0]!.status, "verified");
      assert.strictEqual(current.plans[0]!.status, "planned");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("invalidates reviews across an identity edit or detaching and confirming again", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Example A", urn: "99-00-01" });
      const threadId = "thread-1";
      const { note } = yield* fileLinked(store, {
        threadId,
        patientId: patient.id,
        title: "Review",
        labs: [{ testAsWritten: "LDL", value: 100, collected: "2026-01-10" }],
        plans: [{ title: "Visit", due: "2026-01-12", type: "follow_up" }],
      });
      const read = store.getPatientRecord({ patientId: patient.id });
      for (const edit of [
        store.updatePatient(patient.id, { urn: "99-00-03" }),
        store.updatePatient(patient.id, { name: "Example C" }),
        unlink(store, threadId).pipe(Effect.andThen(confirmLink(store, threadId, patient.id))),
      ]) {
        const shown = yield* read;
        const reviewRef = yield* store.threadReviewRef(note, shown);
        yield* edit;
        assert.strictEqual(yield* failureTag(store.verifyNote(note.id, shown)), "RowChangedError");
        assert.strictEqual(
          yield* failureTag(store.verifyThreadNote({ threadId, reviewRef })),
          "ThreadReviewRequiredError",
        );
        const current = yield* read;
        assert.notStrictEqual(current.labs[0]!.reviewVersion, shown.labs[0]!.reviewVersion);
        assert.notStrictEqual(current.plans[0]!.reviewVersion, shown.plans[0]!.reviewVersion);
      }
      const fresh = yield* read;
      yield* confirmLink(store, threadId, patient.id);
      yield* store.updatePatient(patient.id, { name: "Example C", diagnoses: "Test" });
      const reviewRef = yield* store.threadReviewRef(note, fresh);
      assert.deepStrictEqual(yield* store.checkThreadReview({ threadId, reviewRef }), {
        labCount: 1,
        planCount: 1,
      });
      assert.strictEqual((yield* read).labs[0]!.status, "draft");
      yield* store.verifyThreadNote({ threadId, reviewRef });
      assert.strictEqual((yield* read).plans[0]!.status, "planned");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects a whole review or Undo when a selected row was removed or closed", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Example A" });
      const shown = yield* fileLinked(store, {
        threadId: "thread-1",
        patientId: patient.id,
        title: "Review",
        labs: [
          { testAsWritten: "LDL", value: 100, collected: "2026-01-10" },
          { testAsWritten: "HDL", value: 50, collected: "2026-01-10" },
        ],
        plans: [{ title: "Visit", due: "2026-01-12", type: "follow_up" }],
      });
      const read = store.getPatientRecord({ patientId: patient.id });
      const labId = shown.labs[1]!.id;
      const planId = shown.plans[0]!.id;
      const noteId = shown.note.id;
      yield* store.setLabRemoved({ labId, removed: true });
      assert.strictEqual(yield* failureTag(store.verifyNote(noteId, shown)), "RowChangedError");
      assert.strictEqual((yield* read).labs[0]!.status, "draft");
      yield* store.setLabRemoved({ labId, removed: false });
      const current = yield* read;
      yield* store.updatePlan({ planId, status: "done" });
      assert.strictEqual(yield* failureTag(store.verifyNote(noteId, current)), "RowChangedError");
      assert.strictEqual((yield* read).labs[0]!.status, "draft");
      yield* store.updatePlan({ planId, status: "open" });
      const confirmed = yield* store.verifyNote(noteId, yield* read);
      yield* store.setPlanRemoved({ planId, removed: true });
      assert.strictEqual(
        yield* failureTag(store.returnNoteRowsToDraft(noteId, confirmed.reviewed)),
        "RowChangedError",
      );
      assert.strictEqual((yield* read).labs[0]!.status, "verified");
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("verifies exactly the rows the doctor was shown, and returns exactly those", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const other = yield* store.createPatient({ name: "Made" });
      const threadId = "thread-1";
      const lab = (testAsWritten: string, value: number) => ({
        testAsWritten,
        value,
        unit: "mg/dL",
        collected: "2026-01-10",
      });
      const filed = yield* fileLinked(store, {
        threadId,
        patientId: patient.id,
        title: "Labs",
        labs: [lab("LDL", 120), lab("HDL", 40), lab("Triglycerides", 150)],
        plans: [
          { title: "Clinic visit", due: "2026-11-25", type: "follow_up" },
          { title: "EEG", due: "2026-11-27", type: "procedure" },
        ],
      });
      const elsewhere = yield* fileLinked(store, {
        threadId: "thread-2",
        patientId: other.id,
        title: "Labs",
        labs: [lab("LDL", 99)],
      });
      const noteId = filed.note.id;
      const [ldl, hdl, tg] = filed.labs.map((row) => row.id);
      const [visit, eeg] = filed.plans.map((row) => row.id);

      // The page lists a note's drafts, so what is verified is what was on screen.
      const waiting = (yield* store.listNeedsYou()).patients.find(
        (entry) => entry.patient.id === patient.id,
      )!.notes[0]!;
      assert.deepStrictEqual(
        [
          waiting.draftLabRows.map((row) => [row.id, row.valueText, row.unit, row.collected]),
          waiting.draftPlanRows.map((row) => [row.id, row.title, row.due]),
        ],
        [
          [
            [ldl, "120", "mg/dL", "2026-01-10"],
            [hdl, "40", "mg/dL", "2026-01-10"],
            [tg, "150", "mg/dL", "2026-01-10"],
          ],
          [
            [visit, "Clinic visit", "2026-11-25"],
            [eeg, "EEG", "2026-11-27"],
          ],
        ],
      );
      assert.deepStrictEqual(
        (yield* store.getPatientHome(patient.id)).notes[0]!.draftLabRows.map((row) => row.id),
        [ldl, hdl, tg],
      );

      // One was verified on its own, and an agent files a fourth while the page is open.
      yield* store.setLabVerified({
        labId: ldl!,
        verified: true,
        reviewVersion: waiting.draftLabRows[0]!.reviewVersion,
      });
      const fourth = (yield* store.fileFromThread({
        threadId,
        patientId: patient.id,
        labs: [lab("HDL", 45)],
      })).labs[0]!.id;

      // A stale, unrelated or missing choice blocks the entire selection. After refreshing,
      // the doctor may verify the two outstanding original rows without including the new one.
      for (const invalid of [
        waiting.draftLabRows[0]!,
        elsewhere.labs[0]!,
        { id: "no-such-lab", reviewVersion: "missing" },
      ]) {
        assert.strictEqual(
          yield* failureTag(
            store.verifyNote(noteId, {
              labs: [invalid, ...waiting.draftLabRows.slice(1)],
              plans: [waiting.draftPlanRows[0]!],
            }),
          ),
          "RowChangedError",
        );
      }
      const verified = yield* store.verifyNote(noteId, {
        labs: waiting.draftLabRows.slice(1),
        plans: [waiting.draftPlanRows[0]!],
      });
      assert.deepInclude(verified, {
        labsVerified: 2,
        plansPlanned: 1,
        patientActivated: false,
        labIds: [hdl!, tg!],
        planIds: [visit!],
      });
      const statuses = Effect.gen(function* () {
        const labs = yield* store.listLabs({ patientId: patient.id });
        const plans = yield* store.listPlans({ patientId: patient.id });
        const status = (rows: ReadonlyArray<{ id: string; status: string }>, id: string) =>
          rows.find((row) => row.id === id)?.status;
        return [
          ...[ldl!, hdl!, tg!, fourth].map((id) => status(labs, id)),
          ...[visit!, eeg!].map((id) => status(plans, id)),
        ];
      });
      assert.deepStrictEqual(yield* statuses, [
        "verified",
        "verified",
        "verified",
        "draft",
        "planned",
        "draft",
      ]);
      // A row of another note is not verified by naming it.
      assert.strictEqual((yield* store.listLabs({ patientId: other.id }))[0]!.status, "draft");

      // Undo returns the rows that call verified, and leaves the one verified before it.
      yield* store.returnNoteRowsToDraft(noteId, verified.reviewed);
      assert.deepStrictEqual(yield* statuses, [
        "verified",
        "draft",
        "draft",
        "draft",
        "draft",
        "draft",
      ]);
      assert.strictEqual(
        yield* failureTag(store.verifyNote("no-such-note", { labs: [], plans: [] })),
        "NoteNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("stops a question waiting once the doctor handled it, and keeps its text", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const patient = yield* store.createPatient({ name: "Wayan" });
      const threadId = "thread-1";
      const asked = yield* fileLinked(store, {
        threadId,
        patientId: patient.id,
        title: "Visit",
        needsYou: "Which lab ran this?",
      });
      const noteId = asked.note.id;
      const seen = Effect.gen(function* () {
        const home = yield* store.getPatientHome(patient.id);
        return {
          waiting: (yield* store.getCounts()).needsYou,
          listed: (yield* store.listNeedsYou()).patients.length,
          text: home.notes[0]!.needsYou,
          handled: home.notes[0]!.needsYouHandledAt !== null,
        };
      });
      const text = "Which lab ran this?";
      assert.deepStrictEqual(yield* seen, { waiting: 1, listed: 1, text, handled: false });

      yield* store.setQuestionHandled({ noteId, handled: true });
      assert.deepStrictEqual(yield* seen, { waiting: 0, listed: 0, text, handled: true });
      yield* store.setQuestionHandled({ noteId, handled: false });
      assert.deepStrictEqual(yield* seen, { waiting: 1, listed: 1, text, handled: false });

      // A retry that asks the same thing does not wake a handled question; a new one does.
      yield* store.setQuestionHandled({ noteId, handled: true });
      yield* store.fileFromThread({ threadId, patientId: patient.id, needsYou: text });
      assert.deepStrictEqual(yield* seen, { waiting: 0, listed: 0, text, handled: true });
      yield* store.fileFromThread({ threadId, patientId: patient.id, needsYou: "Fasting?" });
      assert.deepStrictEqual(yield* seen, {
        waiting: 1,
        listed: 1,
        text: `${text}\nFasting?`,
        handled: false,
      });

      // A note with drafts still waits for those when its question is handled.
      yield* store.setQuestionHandled({ noteId, handled: true });
      yield* store.fileFromThread({
        threadId,
        patientId: patient.id,
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      });
      assert.deepInclude(yield* seen, { waiting: 1, listed: 1, handled: true });
      assert.strictEqual(
        yield* failureTag(store.setQuestionHandled({ noteId: "no-such-note", handled: true })),
        "NoteNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("lists what was removed for one patient, with when, until it is put back", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const wayan = yield* store.createPatient({ name: "Wayan" });
      const made = yield* store.createPatient({ name: "Made" });
      const message = {
        title: "Visit",
        labs: [
          { testAsWritten: "LDL", value: 120, unit: "mg/dL", collected: "2026-01-10" },
          { testAsWritten: "LDL", value: 100, unit: "mg/dL", collected: "2026-02-10" },
        ],
        plans: [{ title: "Clinic visit", due: "2026-11-25", type: "follow_up" }],
      } as const;
      const ofWayan = yield* fileLinked(store, {
        ...message,
        threadId: "thread-1",
        patientId: wayan.id,
      });
      const ofMade = yield* fileLinked(store, {
        ...message,
        threadId: "thread-2",
        patientId: made.id,
      });
      const removed = (patientId: string) =>
        store.listRemoved(patientId).pipe(
          Effect.map((list) => ({
            labs: list.labs.map((row) => [row.id, row.valueText, row.collected, row.removedAt]),
            plans: list.plans.map((row) => [row.id, row.title, row.due, row.removedAt]),
          })),
        );
      assert.deepStrictEqual(yield* removed(wayan.id), { labs: [], plans: [] });

      const lab = yield* store.setLabRemoved({ labId: ofWayan.labs[0]!.id, removed: true });
      const plan = yield* store.setPlanRemoved({ planId: ofWayan.plans[0]!.id, removed: true });
      yield* store.setLabRemoved({ labId: ofMade.labs[1]!.id, removed: true });
      assert.deepStrictEqual(yield* removed(wayan.id), {
        labs: [[ofWayan.labs[0]!.id, "120", "2026-01-10", lab.updatedAt]],
        plans: [[ofWayan.plans[0]!.id, "Clinic visit", "2026-11-25", plan.updatedAt]],
      });
      // Still out of every list.
      assert.lengthOf(yield* store.listLabs({ patientId: wayan.id }), 1);

      yield* store.setLabRemoved({ labId: ofWayan.labs[0]!.id, removed: false });
      yield* store.setPlanRemoved({ planId: ofWayan.plans[0]!.id, removed: false });
      assert.deepStrictEqual(yield* removed(wayan.id), { labs: [], plans: [] });
      assert.lengthOf((yield* removed(made.id)).labs, 1);
      assert.strictEqual(
        yield* failureTag(store.listRemoved("no-such-patient")),
        "PatientNotFoundError",
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("assigns only the exact Inbox source reviewed and preserves a standalone source", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const sql = yield* MedDatabase.MedDatabase;
      yield* sql`
        INSERT INTO notes (id, title, kind, date, created_at, updated_at)
        VALUES ('import', 'Imported report', 'lab_sheet', '2026-10-08', '2026-10-09', '2026-10-09')
      `;
      const source = (yield* store.listNeedsYou()).inbox[0]!;
      const file = { name: "report.pdf", path: "sources/report.pdf" };
      yield* store.addNoteFiles({ noteId: source.id, files: [file] });
      const current = (yield* store.listNeedsYou()).inbox[0]!;
      const assignment = {
        target: { create: { name: "New patient" } },
        noteId: source.id,
        noteVersion: source.reviewVersion,
        threadId: null,
        threadVersion: null,
      };
      const conflict = "PatientIdentityConflictError";
      assert.strictEqual(yield* failureTag(store.confirmIdentity(assignment)), conflict);
      assert.strictEqual(
        yield* failureTag(
          store.confirmIdentity({
            ...assignment,
            threadId: "wrong",
            noteVersion: current.reviewVersion,
          }),
        ),
        conflict,
      );
      assert.deepStrictEqual(yield* store.listPatients(), []);
      assert.deepStrictEqual(yield* store.listThreadPatients(), []);
      const assigned = yield* store.confirmIdentity({
        ...assignment,
        noteVersion: current.reviewVersion,
      });
      const record = yield* store.getPatientRecord({ patientId: assigned.patient.id });
      assert.strictEqual(assigned.noteId, source.id);
      assert.lengthOf(record.notes, 1);
      assert.deepInclude(record.notes[0], {
        id: source.id,
        threadId: null,
        title: source.title,
        kind: source.kind,
      });
      assert.deepInclude(record.notes[0]!.files[0], file);
      assert.deepStrictEqual(yield* store.listThreadPatients(), []);
      assert.deepStrictEqual((yield* store.listNeedsYou()).inbox, []);
      assert.strictEqual(
        yield* failureTag(
          store.moveNoteToInbox({
            noteId: source.id,
            reviewVersion: current.reviewVersion,
          }),
        ),
        conflict,
      );
      yield* store.moveNoteToInbox({
        noteId: source.id,
        reviewVersion: record.notes[0]!.reviewVersion,
      });
      const unassigned = (yield* store.listNeedsYou()).inbox[0]!;
      const other = yield* store.createPatient({ name: "Another" });
      const reassigned = yield* store.confirmIdentity({
        ...assignment,
        target: { patientId: other.id, patientVersion: other.reviewVersion },
        noteVersion: unassigned.reviewVersion,
      });
      assert.strictEqual(reassigned.noteId, source.id);
      assert.isEmpty((yield* store.getPatientRecord({ patientId: assigned.patient.id })).notes);
      assert.deepInclude(
        (yield* store.getPatientRecord({ patientId: other.id })).notes[0]!.files[0],
        file,
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("refuses stale patient edits and archived targets without restoring prior access", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const threadId = "review";
      const { patient } = yield* store.confirmIdentity({
        target: { create: { name: "First", urn: "ABC-1" } },
        threadId: null,
        threadVersion: null,
      });
      const select = (reviewed: PatientStore.Patient) =>
        store.confirmIdentity({
          threadId,
          threadVersion: null,
          target: { patientId: reviewed.id, patientVersion: reviewed.reviewVersion },
        });
      const edited = yield* store.updatePatient(patient.id, {
        name: "Renamed",
        reviewVersion: patient.reviewVersion,
      });
      assert.strictEqual(edited.updatedAt, patient.updatedAt);
      const conflict = "PatientIdentityConflictError";
      assert.strictEqual(yield* failureTag(select(patient)), conflict);
      assert.strictEqual(
        yield* failureTag(
          store.updatePatient(patient.id, {
            name: "Stale edit",
            reviewVersion: patient.reviewVersion,
          }),
        ),
        conflict,
      );
      assert.strictEqual((yield* store.getPatient(patient.id)).name, "Renamed");
      yield* select(edited);
      const archived = yield* store.updatePatient(patient.id, { archived: true });
      assert.strictEqual(
        yield* failureTag(
          store.confirmIdentity({
            threadId: "different",
            threadVersion: null,
            target: { patientId: patient.id, patientVersion: archived.reviewVersion },
          }),
        ),
        conflict,
      );
      assert.isNull((yield* store.getThreadIdentity(threadId)).patient);
      yield* store.updatePatient(patient.id, { archived: false });
      assert.isTrue(Option.isNone(yield* store.getThreadPatient(threadId)));
      assert.strictEqual((yield* store.getThreadIdentity(threadId)).reservedPatientId, patient.id);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("only the doctor can confirm one patient for a thread, even after unlinking", () =>
    Effect.gen(function* () {
      const store = yield* PatientStore.PatientStore;
      const threadId = "thread-1";
      const initial = { threadId, threadVersion: null };
      assert.deepStrictEqual(yield* store.getThreadIdentity(threadId), {
        patient: null,
        threadVersion: null,
        reservedPatientId: null,
        conflicted: false,
      });
      const { patient } = yield* store.confirmIdentity({
        ...initial,
        target: { create: { name: "Wayan", urn: "00-12-34-56", sex: "male" } },
      });
      assert.deepInclude(patient, {
        name: "Wayan",
        urnKey: "00123456",
        sex: "male",
        status: "new",
      });
      const other = yield* store.createPatient({ name: "Made", urn: "00-77-88-99" });
      const first = yield* store.getThreadIdentity(threadId);
      assert.strictEqual(first.patient?.id, patient.id);
      assert.strictEqual(first.reservedPatientId, patient.id);
      assert.isString(first.threadVersion);
      assert.lengthOf(yield* store.listThreadPatients(), 1);
      assert.strictEqual(
        yield* failureTag(
          store.upsertThreadNote({ threadId, patientId: other.id, title: "Wrong patient" }),
        ),
        "PatientIdentityConflictError",
      );
      yield* chatNote(store, other.id, "imported-thread");
      assert.strictEqual(
        yield* failureTag(confirmLink(store, "imported-thread", patient.id)),
        "PatientIdentityConflictError",
      );
      assert.isTrue(Option.isNone(yield* store.getThreadPatient("imported-thread")));
      const target = { patientId: patient.id, patientVersion: patient.reviewVersion };
      const different = { patientId: other.id, patientVersion: other.reviewVersion };
      const conflict = "PatientIdentityConflictError";
      assert.strictEqual(
        yield* failureTag(store.confirmIdentity({ ...initial, target })),
        conflict,
      );
      assert.strictEqual(
        yield* failureTag(
          store.confirmIdentity({
            threadId,
            threadVersion: first.threadVersion,
            target: different,
          }),
        ),
        conflict,
      );
      assert.strictEqual(
        yield* failureTag(store.findPatientFromThread({ threadId, urn: other.urn! })),
        conflict,
      );

      const unlink = {
        threadId,
        patientId: patient.id,
        patientVersion: first.patient!.reviewVersion,
        threadVersion: first.threadVersion!,
      };
      yield* store.unlinkThread(unlink);
      const detached = yield* store.getThreadIdentity(threadId);
      assert.isNull(detached.patient);
      assert.strictEqual(detached.reservedPatientId, patient.id);
      assert.notStrictEqual(detached.threadVersion, first.threadVersion);
      assert.isTrue(Option.isNone(yield* store.getThreadPatient(threadId)));
      assert.deepStrictEqual(yield* store.listThreadPatients(), []);
      assert.deepStrictEqual((yield* store.getPatientHome(patient.id)).threads, []);
      assert.isNull((yield* store.getPatient(patient.id)).lastChatAt);
      const reviewed = { threadId, threadVersion: detached.threadVersion };
      assert.strictEqual(
        yield* failureTag(store.confirmIdentity({ ...reviewed, target: different })),
        conflict,
      );
      assert.strictEqual(
        yield* failureTag(
          store.confirmIdentity({ ...reviewed, target: { create: { name: "New" } } }),
        ),
        conflict,
      );
      assert.lengthOf(yield* store.listPatients(), 2);
      assert.strictEqual(
        yield* failureTag(store.confirmIdentity({ ...initial, target })),
        conflict,
      );
      yield* store.confirmIdentity({ ...reviewed, target });
      assert.strictEqual(yield* failureTag(store.unlinkThread(unlink)), conflict);
      assert.strictEqual((yield* store.getThreadIdentity(threadId)).patient?.id, patient.id);

      assert.strictEqual(
        yield* failureTag(
          store.confirmIdentity({
            threadId: "thread-2",
            threadVersion: null,
            target: { create: { name: "Other", urn: "00123456" } },
          }),
        ),
        "PatientUrnTakenError",
      );
      assert.isTrue(Option.isNone(yield* store.getThreadPatient("thread-2")));
      assert.lengthOf(yield* store.listPatients(), 2);
    }).pipe(Effect.provide(layerStore)),
  );
});
