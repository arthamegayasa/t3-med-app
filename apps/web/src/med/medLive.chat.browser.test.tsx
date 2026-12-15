/** Preserve patient identity and selected facts through model changes and first send. */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import type { MedDraftLab, MedPatientHome } from "@t3tools/contracts/med";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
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
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { discussionPrompt } from "./medBrief";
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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// The shell snapshot has arrived once the client holds the project. Upstream reads that off the
// sidebar, where the project is named; a patient workspace names it nowhere, so read the state.
const shellSnapshotArrived = () =>
  vi.waitFor(
    () => expect(appAtomRegistry.get(environmentProjects.projectsAtom).length).toBeGreaterThan(0),
    // The first test of the file also pays for loading the app; the default second is too short.
    { timeout: 10_000 },
  );

async function openApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  return render(<AppRoot router={router} />, { router: false });
}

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
      threadId: null,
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

it("sends only selected verified facts and the exact URN with the chosen provider, model and effort", async () => {
  using _environment = installFakeEnvironment([], { providers: [CODEX_PROVIDER, claude] });
  const fallback = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    return url.pathname === "/api/med/patients/case-a"
      ? Response.json(home)
      : fallback(input, init);
  };
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  // A draft sends its first message in launchThread. Stop at the synthetic transport.
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      return Effect.never;
    },
  );
  await using _app = await openApp("/patients/case-a");
  await shellSnapshotArrived();
  await page.getByRole("button", { name: "Discuss case" }).click();
  const dialog = page.getByRole("dialog", { name: "Discuss case" });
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
  expect(sent).toContain("Previous · 2026-02-17 · 3,31 mmol/L");
  expect(sent).not.toMatch(/457|197|HDL cholesterol|Unselected diagnosis|Not selected|case-b/);
  expect(sent).toBe(discussionPrompt(home, new Set(["lab-ldl"]))?.trim());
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
