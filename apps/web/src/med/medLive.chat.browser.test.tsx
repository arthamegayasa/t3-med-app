/** Patient identity in a draft must survive a change of provider and reasoning level. */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { createModelCapabilities } from "@t3tools/shared/model";
import { newChatPrompt } from "./medLogic";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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
  dispatchedCommands,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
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

async function openDraft(draftId: DraftId) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  // AppRoot brings its own router.
  return render(<AppRoot router={router} />, { router: false });
}

it("keeps a patient's unsent prompt while switching providers and their reasoning levels", async () => {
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
  using _environment = installFakeEnvironment([], { providers: [CODEX_PROVIDER, claude] });
  const draftId = DraftId.make("draft-med-review");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-med-review"),
  });
  await using _app = await openDraft(draftId);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await shellSnapshotArrived();
  await expect.element(page.getByText("Which patient is this about?")).toBeVisible();
  expect(page.getByText("render", { exact: true }).query()).toBeNull();
  const prompt = newChatPrompt({ name: "Example A", urn: "99-00-00-01" })!.trim();
  drafts.setPrompt(draftId, prompt);
  await expect.element(editor).toHaveTextContent(prompt);
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await userEvent.type(page.getByPlaceholder("Search models..."), "Claude Opus");
  await page.getByRole("option", { name: /Claude Opus 4.6/ }).click();
  await page.getByRole("radio", { name: "High", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(editor).toHaveTextContent(prompt);
  await page.getByRole("button", { name: /^Claude Opus 4\.6(?:, |$)/ }).click();
  await expect
    .element(page.getByRole("radio", { name: "High", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.5");
  await page.getByRole("option", { name: /GPT-5.5/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "GPT-5.5", exact: true })).toBeVisible();
  await expect.element(editor).toHaveTextContent(prompt);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});
