/** Preserve patient identity and selected facts through model changes and first send. */
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MedDraftLab, MedPatientHome } from "@t3tools/contracts/med";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
// The route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { newChatPrompt } from "./medLogic";

// Use the app shell with the in-process driver from test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// The shell snapshot has arrived once the client holds the project. Upstream reads that off the
// sidebar, where the project is named; a patient workspace names it nowhere, so read the state.
const shellSnapshotArrived = () =>
  vi.waitFor(
    () => expect(appAtomRegistry.get(environmentProjects.projectsAtom).length).toBeGreaterThan(0),
    // The first test of the file also pays for loading the app; the default second is too short.
    { timeout: 10_000 },
  );

const claude = {
  ...CLAUDE_PROVIDER,
  models: CLAUDE_PROVIDER.models.map((model) => ({
    ...model,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "reasoningLevel",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  })),
};

async function switchToClaudeHigh() {
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await userEvent.type(page.getByPlaceholder("Search models..."), "Claude Opus");
  await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();
  await page.getByRole("radio", { name: "High", exact: true }).click();
  await userEvent.keyboard("{Escape}");
}

const lab: MedDraftLab = {
  id: "result-1",
  noteId: "note-1",
  reviewVersion: "v1",
  testName: "LDL cholesterol",
  testAsWritten: "LDL",
  value: 115,
  valueText: "115",
  unit: "mg/dL",
  referenceRange: "",
  flag: null,
  collected: "2026-03-09",
  lab: "Example lab",
};
const verified = { ...lab, patientId: "case-a", labTestId: "ldl", status: "verified" as const };
const home: MedPatientHome = {
  patient: {
    id: "case-a",
    name: "Synthetic A",
    urn: "00-07-03-01",
    status: "active",
    alsoWrittenAs: [],
    lastChatAt: null,
    sex: null,
    dateOfBirth: null,
    diagnoses: "Unselected diagnosis",
  },
  notes: [
    {
      id: lab.noteId,
      threadId: "detached-source",
      date: "2026-03-10",
      title: "Lab review",
      summary: "Not selected",
      needsYou: "",
      needsYouHandledAt: null,
      draftLabs: 1,
      draftPlans: 0,
      draftLabRows: [{ ...lab, id: "draft-result", valueText: "457", value: 457 }],
      draftPlanRows: [],
    },
  ],
  threads: [],
  draftLabs: 1,
  draftPlans: 0,
  verifiedLabs: [
    {
      ...verified,
      id: "previous",
      collected: "2026-02-17",
      value: 3.31,
      valueText: "3,31",
      unit: "mmol/L",
    },
    verified,
    {
      ...verified,
      id: "unselected",
      testName: "HDL cholesterol",
      labTestId: "hdl",
      value: 61,
      valueText: "61",
    },
    { ...verified, id: "foreign", patientId: "case-b", value: 197, valueText: "197" },
  ],
  upcomingPlans: [],
};

function capturePatientLaunch() {
  const fallback = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    return url.pathname === "/api/med/patients/case-a"
      ? Response.json(home)
      : fallback(input, init);
  };
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  const launchEnvironments: string[] = [];
  // A draft sends its first message in launchThread. Stop at the synthetic transport.
  const launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput, environmentId) => {
      launchEnvironments.push(environmentId);
      launches.push(input);
      return Effect.never;
    },
  );
  return {
    launches,
    launchEnvironments,
    [Symbol.dispose]() {
      globalThis.fetch = fallback;
      launch[Symbol.dispose]();
    },
  };
}

it("sends only selected verified facts and the exact URN with the chosen provider, model and effort", async () => {
  using _environment = installFakeEnvironment([], { providers: [CODEX_PROVIDER, claude] });
  using capture = capturePatientLaunch();
  const { launches } = capture;
  await using _app = await openApp("/patients/case-a");
  await shellSnapshotArrived();
  const table = page.getByRole("table", { name: "Verified results" });
  await expect.element(table).toBeVisible();
  await expect
    .element(table.getByRole("link", { name: /Open source chat/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Discuss case" }).click();
  const dialog = page.getByRole("dialog", { name: "Discuss case" });
  await dialog.getByRole("button", { name: "Compare results" }).click();
  await expect.element(dialog.getByRole("button", { name: "Prepare draft" })).toBeDisabled();
  await expect.element(dialog.getByText(/No comparable pairs/)).toBeVisible();
  await dialog.getByRole("button", { name: "Ask a question" }).click();
  await dialog.getByRole("checkbox", { name: /LDL cholesterol/ }).click();
  await dialog.getByRole("button", { name: "Prepare draft" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  const identity = "URN 00-07-03-01 (Synthetic A)";
  const editorText = () => editor.element().textContent?.replace(/\s/g, " ");
  await expect.poll(editorText).toContain(identity);
  await switchToClaudeHigh();
  await expect.poll(editorText).toContain(identity);
  expect(editorText()).toContain("115 mg/dL");
  expect(launches).toHaveLength(0);
  await page.getByRole("button", { name: "Submit message" }).click();
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(capture.launchEnvironments).toEqual([ENVIRONMENT_ID]);
  const [launch] = launches;
  expect(launch?.projectId).toBe(PROJECT_ID);
  expect(launch?.modelSelection).toEqual({
    instanceId: CLAUDE_PROVIDER.instanceId,
    model: "claude-opus-4-6",
    options: [{ id: "reasoningLevel", value: "high" }],
  });
  const sent = launch?.initialMessage?.text;
  expect(sent?.split("\n")[0]).toBe("Discuss case · URN 00-07-03-01 (Synthetic A)");
  expect(sent?.match(/URN [\d-]+/g)).toEqual(["URN 00-07-03-01"]);
  expect(sent).toContain("LDL cholesterol · verified");
  expect(sent).toContain("2026-03-09 · 115 mg/dL · Lab review (2026-03-10)");
  expect(sent).not.toMatch(/3,31 mmol|2026-02-17|Previous ·/);
  expect(sent).not.toMatch(/457|197|HDL cholesterol|Unselected diagnosis|Not selected|case-b/);
  expect(sent).toMatch(/Prepared on \d{4}-\d{2}-\d{2} \(local date\)/);
  expect(sent).toContain(
    "Compare only verified numeric readings on distinct dates with matching units.",
  );
  expect(launch?.initialMessage?.attachments).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it("keeps a patient's unsent prompt while switching providers and their reasoning levels", async () => {
  using _environment = installFakeEnvironment([], { providers: [CODEX_PROVIDER, claude] });
  const draftId = DraftId.make("draft-med-review");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-med-review"),
  });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await shellSnapshotArrived();
  await expect.element(page.getByText("Which patient is this about?")).toBeVisible();
  expect(page.getByText("render", { exact: true }).query()).toBeNull();
  const prompt = newChatPrompt({ name: "Example A", urn: "99-00-00-01" })!.trim();
  drafts.setPrompt(draftId, prompt);
  await expect.element(editor).toHaveTextContent(prompt);
  await switchToClaudeHigh();
  await expect.element(editor).toHaveTextContent(prompt);
  await page.getByRole("button", { name: /^Claude Opus 4\.6(?:, |$)/ }).click();
  await expect
    .element(page.getByRole("radio", { name: "High", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.fill(page.getByPlaceholder("Search models..."), "GPT-5.5");
  await page.getByRole("option", { name: /GPT-5.5/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "GPT-5.5", exact: true })).toBeVisible();
  await expect.element(editor).toHaveTextContent(prompt);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it("opens a visit in a clean draft while preserving another patient's unsent text and file", async () => {
  using _environment = installFakeEnvironment([]);
  await page.viewport(1400, 900);
  const drafts = useComposerDraftStore.getState();
  const previous = DraftId.make("draft-patient-b");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), previous, {
    threadId: ThreadId.make("thread-patient-b"),
  });
  drafts.setPrompt(previous, "URN 00-08-02 (Synthetic B)");
  const file = new File(["Synthetic B"], "case-b.txt", { type: "text/plain" });
  drafts.addFiles(previous, [
    {
      type: "file",
      id: "file-b",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    },
  ]);
  using capture = capturePatientLaunch();
  const { launches } = capture;
  await using _app = await openApp("/patients/case-a");
  await shellSnapshotArrived();
  await page.getByRole("button", { name: "Discuss case" }).click();
  const dialog = page.getByRole("dialog", { name: "Discuss case" });
  await dialog.getByRole("button", { name: "Summarize case" }).click();
  await dialog.getByRole("checkbox", { name: /Recorded diagnoses/ }).click();
  await dialog.getByRole("button", { name: "Prepare visit" }).click();
  const prepare = dialog.getByRole("button", { name: "Prepare draft" });
  await expect.element(prepare).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /HDL cholesterol/ }).click();
  await prepare.click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect
    .poll(() => editor.element().textContent?.replace(/\s/g, " "))
    .toContain("Prepare visit");
  expect(launches).toHaveLength(0);
  await editor.click();
  await userEvent.keyboard("{Control>}{End}{/Control} Review agenda");
  await page.getByRole("button", { name: "Submit message" }).click();
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(capture.launchEnvironments).toEqual([ENVIRONMENT_ID]);
  const sent = launches[0]?.initialMessage;
  expect(sent?.text).toContain("URN 00-07-03-01 (Synthetic A)");
  expect(sent?.text).toContain("HDL cholesterol");
  expect(sent?.text).toContain("Review agenda");
  expect(sent?.text).not.toMatch(/Synthetic B|00-08-02|Unselected diagnosis|LDL cholesterol/);
  expect(sent?.attachments).toEqual([]);
  expect(drafts.getComposerDraft(previous)?.prompt).toContain("Synthetic B");
  expect(drafts.getComposerDraft(previous)?.files[0]?.name).toBe("case-b.txt");
});

it("sends a general follow-up without adding a patient from a separate draft", async () => {
  await page.viewport(1400, 900);
  const general = threadWithHistory("general-review", 1);
  using _environment = installFakeEnvironment([general], { acceptCommands: true });
  const drafts = useComposerDraftStore.getState();
  const prior = DraftId.make("draft-private");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), prior, {
    threadId: ThreadId.make("thread-private"),
  });
  drafts.setPrompt(prior, "URN 00-09 (Synthetic D)");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${general.id}`);
  await shellSnapshotArrived();
  await expect.element(page.getByText("Answer 0 for general-review.")).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("General question{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: general.id,
        text: "General question",
        attachments: [],
      }),
    ),
  );
  expect(drafts.getComposerDraft(prior)?.prompt).toContain("Synthetic D");
});

it("targets only the chosen thread when renaming, regenerating its title and archiving", async () => {
  await page.viewport(1400, 900);
  const current = threadWithHistory("current-case", 1);
  const other = threadWithHistory("other-case", 1);
  using _environment = installFakeEnvironment([current, other], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${other.id}`);
  await shellSnapshotArrived();
  const key = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, current.id));
  const choose = async (name: RegExp) => {
    // The label changes as soon as the rename is confirmed.
    const row = await vi.waitFor(() => {
      const button = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${key}"]`,
      );
      if (!button) throw new Error("Missing case row");
      return button;
    });
    await page.elementLocator(row).click({ button: "right" });
    await page.getByRole("menuitem", { name }).click();
  };
  await choose(/Rename/);
  await userEvent.fill(page.getByLabelText("Thread title"), "Edited case");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: current.id,
        title: "Edited case",
      }),
    ),
  );
  await choose(/Regenerate title/);
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: current.id,
        regenerateTitle: true,
      }),
    ),
  );
  await choose(/Archive/);
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.archive",
        threadId: current.id,
      }),
    ),
  );
  expect(
    dispatchedCommands().some(
      (item) =>
        (item.type === "thread.metadata.update" || item.type === "thread.archive") &&
        item.threadId === other.id,
    ),
  ).toBe(false);
});
