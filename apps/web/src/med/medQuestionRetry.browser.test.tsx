import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { ConnectionDriver } from "../../../../packages/client-runtime/src/connection/driver";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  fakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import * as ConnectionPlatform from "../connection/platform";
import * as Runtime from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const registryLayer = EnvironmentRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(ConnectionDriver, {
      ...fakeDriver,
      preflight: () => Effect.succeed("ready"),
    }),
  ),
  Layer.provide(ConnectionPlatform.layer),
  Layer.provide(Runtime.layer),
);
const fixtureRuntime = Atom.runtime(registryLayer);

async function openChat(threadId: string) {
  await using stack = new AsyncDisposableStack();
  // Build the real registry with the fixture driver before the app starts its subscriptions.
  stack.defer(appAtomRegistry.mount(fixtureRuntime));
  await vi.waitFor(() => expect(appAtomRegistry.get(fixtureRuntime)._tag).toBe("Success"));
  await import("~/components/ChatView");
  const { openApp } = await import("../../test/openApp");
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${threadId}`));
  return Object.assign(stack.move(), { router: app.router });
}

type Patient = { id: string; name: string } | null;

// The app's HTTP layer keeps the first fetch implementation across renders.
type Version = () => string | Promise<string>;
const links = new Map<string, { patient: () => Patient; version: Version }>();

function mockPatient(
  threadId: string,
  patient: () => Patient,
  version: Version = () => "version-1",
) {
  links.set(threadId, { patient, version });
  const fallback = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const match = /^\/api\/med\/threads\/([^/]+)\/(patient|identity)$/.exec(url.pathname);
    const link = match?.[1] ? links.get(match[1]) : undefined;
    if (!link) return fallback(input, init);
    const current = link.patient();
    if (match?.[2] === "patient") return Response.json({ patient: current });
    return Response.json({
      patient: current,
      reservedPatientId: current?.id ?? null,
      threadVersion: current ? await link.version() : null,
      conflicted: false,
    });
  };
  return {
    [Symbol.dispose]() {
      links.delete(threadId);
      globalThis.fetch = fallback;
    },
  };
}

const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");

it("edits a prior question without changing history and sends once to the original conversation", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("retry-a", 2);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _patient = mockPatient(thread.id, () => ({ id: "a", name: "Synthetic A" }));
  await using _app = await openChat(thread.id);
  await expect
    .element(page.getByText(`Answer 0 for ${thread.id}.`), { timeout: 6500 })
    .toBeVisible();
  await expect.element(page.getByText("Answer 1 for retry-a.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Edit and retry" });
  await expect.element(retry).toHaveLength(2);
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await page.getByRole("button", { name: "Copy message" }).first().click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("retry-a: question 0"));
  await retry.first().click();
  const review = page.getByRole("dialog", { name: "Edit and retry" });
  await expect.element(review.getByText(/Synthetic A/)).toBeVisible();
  const question = review.getByRole("textbox", { name: "Question" });
  await expect.element(question).toHaveValue("retry-a: question 0");
  await question.fill("/compact");
  await expect.element(review.getByRole("button", { name: "Send as new message" })).toBeDisabled();
  await question.fill("Revised question");
  await userEvent.keyboard("{Enter}");
  expect(sends()).toEqual([]);
  await review.getByRole("button", { name: "Send as new message" }).click();
  await vi.waitFor(() =>
    expect(sends()).toMatchObject([
      {
        text: "Revised question",
        threadId: thread.id,
        attachments: [],
      },
    ]),
  );
  await expect.element(page.getByText("retry-a: question 0")).toBeVisible();
  await expect.element(page.getByText("Answer 1 for retry-a.")).toBeVisible();
});

it("requires explicit text-only consent and preserves an unsent draft when retrying", async () => {
  await page.viewport(1400, 900);
  const history = threadWithHistory("retry-file", 1);
  const thread = {
    ...history,
    items: history.items.map((item) =>
      item.type !== "user_message"
        ? item
        : {
            ...item,
            status: "failed" as const,
            text: `${item.text} [Terminal](t3-context://v1/terminal/old-session)`,
            attachments: [
              {
                type: "file" as const,
                id: ChatAttachmentId.make("synthetic-file"),
                name: "synthetic.txt",
                sizeBytes: 92,
                mimeType: "text/plain",
              },
            ],
          },
    ),
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _patient = mockPatient(thread.id, () => null);
  await using _app = await openChat(thread.id);
  await expect
    .element(page.getByText(`Answer 0 for ${thread.id}.`), { timeout: 6500 })
    .toBeVisible();
  const retry = page.getByRole("button", { name: "Edit and retry" });
  await expect.element(retry, { timeout: 4000 }).toHaveLength(1);
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("Keep my draft");
  await retry.click();
  const review = page.getByRole("dialog", { name: "Edit and retry" });
  const send = review.getByRole("button", { name: "Send as new message" });
  const consent = review.getByRole("checkbox", { name: "Send text only" });
  await expect
    .element(review.getByRole("textbox", { name: "Question" }))
    .toHaveValue("retry-file: question 0");
  await consent.click();
  await expect.element(review.getByText(/Finish your unsent draft/)).toBeVisible();
  await expect.element(send).toBeDisabled();
  await review.getByRole("button", { name: "Cancel" }).click();
  await expect.element(editor).toHaveTextContent("Keep my draft");
  await editor.click();
  await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
  await retry.click();
  await expect.element(consent).not.toBeChecked();
  await expect.element(send).toBeDisabled();
  await consent.click();
  await expect.element(send).toBeEnabled();
  expect(sends()).toEqual([]);
  await send.click();
  await vi.waitFor(() =>
    expect(sends()).toMatchObject([
      {
        threadId: thread.id,
        text: "retry-file: question 0",
        attachments: [],
      },
    ]),
  );
});

it("invalidates an open review when the identity version changes, even after relinking the same patient", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("retry-version", 1);
  let version = "v1";
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _patient = mockPatient(
    thread.id,
    () => ({ id: "a", name: "Synthetic A" }),
    () => version,
  );
  await using _app = await openChat(thread.id);
  await expect
    .element(page.getByText(`Answer 0 for ${thread.id}.`), { timeout: 6500 })
    .toBeVisible();
  const retry = page.getByRole("button", { name: "Edit and retry" });
  await expect.element(retry, { timeout: 4000 }).toHaveLength(1);
  await retry.click();
  const review = page.getByRole("dialog", { name: "Edit and retry" });
  const send = review.getByRole("button", { name: "Send as new message" });
  await expect.element(send).toBeEnabled();
  // A change on a different client has not yet triggered a local refresh.
  version = "v2";
  await send.click();
  await expect.element(review.getByRole("alert"), { timeout: 3500 }).toBeVisible();
  await expect.element(send).toBeDisabled();
  expect(sends()).toEqual([]);
});

it("discards the review on patient or conversation changes without transferring text", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("retry-source", 1);
  const other = threadWithHistory("retry-other", 1);
  let patient = { id: "a", name: "Synthetic A" };
  const delayed = Promise.withResolvers<string>();
  let hold = false;
  using _environment = installFakeEnvironment([thread, other], { acceptCommands: true });
  using _source = mockPatient(
    thread.id,
    () => patient,
    () => (hold ? delayed.promise : "v1"),
  );
  using _other = mockPatient(other.id, () => null);
  await using app = await openChat(thread.id);
  const retry = page.getByRole("button", { name: "Edit and retry" });
  await retry.click();
  const review = page.getByRole("dialog", { name: "Edit and retry" });
  const question = review.getByRole("textbox", { name: "Question" });
  await question.fill("Private edit");
  patient = { id: "b", name: "Synthetic B" };
  const { refreshMedData } = await import("./medData");
  refreshMedData();
  await expect.element(review).toHaveLength(0);
  await retry.click();
  await expect.element(review.getByText(/Synthetic B/)).toBeVisible();
  await expect.element(question).toHaveValue("retry-source: question 0");
  await question.fill("Different edit");
  hold = true;
  await review.getByRole("button", { name: "Send as new message" }).click();
  await expect.element(review.getByRole("status")).toBeVisible();
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for retry-other.")).toBeVisible();
  await expect.element(review).toHaveLength(0);
  delayed.resolve("v1");
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Different edit");
  await retry.click();
  await expect.element(question).toHaveValue("retry-other: question 0");
  expect(sends()).toEqual([]);
});

it("preserves a file added to the composer while checking the reviewed question", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("retry-upload", 1);
  const delayed = Promise.withResolvers<string>();
  let hold = false;
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _patient = mockPatient(
    thread.id,
    () => ({ id: "a", name: "Synthetic A" }),
    () => (hold ? delayed.promise : "v1"),
  );
  await using _app = await openChat(thread.id);
  await page.getByRole("button", { name: "Edit and retry" }).click();
  const review = page.getByRole("dialog", { name: "Edit and retry" });
  const send = review.getByRole("button", { name: "Send as new message" });
  await expect.element(send).toBeEnabled();
  hold = true;
  await send.click();
  await expect.element(review.getByRole("status")).toBeVisible();
  const { useComposerDraftStore } = await import("../composerDraftStore");
  const drafts = useComposerDraftStore.getState();
  const owner = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  const file = new File(["Synthetic A"], "pending.txt", { type: "text/plain" });
  drafts.addFiles(owner, [
    {
      type: "file",
      id: "pending",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    },
  ]);
  delayed.resolve("v1");
  await expect.element(review.getByText(/Finish your unsent draft/)).toBeVisible();
  await expect.element(send).toBeDisabled();
  expect(drafts.getComposerDraft(owner)?.files[0]?.name).toBe("pending.txt");
  expect(drafts.getComposerDraft(owner)?.prompt).toBe("");
  expect(sends()).toEqual([]);
});
