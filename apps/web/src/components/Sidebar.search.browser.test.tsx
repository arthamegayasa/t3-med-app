import type { MedThreadPatientLink } from "@t3tools/contracts/med";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import * as primaryAuth from "~/environments/primary/auth";
import { refreshMedData } from "~/med/medData";
import { T3MED } from "~/med/t3med";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(
  history: ReadonlyArray<string> = [],
  links?: () => ReadonlyArray<MedThreadPatientLink>,
) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second]));
  if (links) {
    // installFakeEnvironment restores fetch on disposal. Use the actual Med HTTP client and index.
    const fallback = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      return url.pathname === "/api/med/thread-patients"
        ? Response.json({ links: links() })
        : fallback(input, init);
    };
    refreshMedData();
  }
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${second.id}`));
  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router: screen.router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("listbox", { name: "Recent searches" }),
    clearHistory: screen.getByRole("button", { name: "Clear search history" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

it("refreshes patient labels and the open hover card when a thread is reassigned or unlinked", async () => {
  let links = [{ threadId: first.id, patientId: "one", name: "Synthetic One", urn: "TEST-01" }];
  const { app, search, results } = await openSearchApp([], () => links);
  await using _app = app;
  await expect
    .element(page.getByRole("button", { name: /search-first.*Synthetic One/ }))
    .toBeVisible();
  await userEvent.fill(search, "search-");
  const row = results.getByRole("option", { name: /search-first/ });
  await expect.element(row).toHaveAccessibleName(/Synthetic One/);
  await expect
    .element(results.getByRole("option", { name: /search-second/ }))
    .not.toHaveAccessibleName(/Synthetic/);
  await userEvent.hover(row);
  await expect.element(page.getByText("URN TEST-01")).toBeVisible();

  links = [{ threadId: first.id, patientId: "two", name: "Synthetic Two", urn: "TEST-02" }];
  refreshMedData();
  await expect.element(row).toHaveAccessibleName(/Synthetic Two/);
  await expect.element(page.getByText("URN TEST-02")).toBeVisible();
  await expect.element(page.getByText("Synthetic One")).not.toBeInTheDocument();
  await expect.element(page.getByText("URN TEST-01")).not.toBeInTheDocument();

  links = [];
  refreshMedData();
  await expect.element(row).toHaveAccessibleName(first.title);
  await expect.element(page.getByText("Synthetic Two")).not.toBeInTheDocument();
  await expect.element(page.getByText("URN TEST-02")).not.toBeInTheDocument();
});

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results } = await openSearchApp();
  await using _app = app;
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  // The mounted second row moves up, and a click on it must use its new place and query.
  await userEvent.fill(search, "search-second");
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  expect(useSearchQueryHistoryStore.getState().queries[0]).toBe("search-second");
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch, clearHistory } = await openSearchApp([
    "search-",
  ]);
  await using _app = app;
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  const saved = recent.getByRole("option", { name: "search-", exact: true });
  await expect.element(saved).toBeVisible();
  await userEvent.fill(search, "no matching thread");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent.getByRole("option", { name: "no matching thread" })).toBeVisible();
  await saved.click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await expect.element(saved).toHaveLength(1);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(search).toHaveValue("search-");
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  await clearHistory.click();
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent, clearHistory } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await expect.element(recent.getByRole("option", { name: "other tab" })).toBeVisible();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent.getByRole("option", { name: "search-" })).toBeVisible();
  await expect.element(recent.getByRole("option", { name: "session only" })).toBeVisible();
  await clearHistory.click();
  await expect.element(recent).not.toBeInTheDocument();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const { app, search, clearSearch, results } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  if (T3MED) {
    await expect.element(projectsLocator).not.toBeInTheDocument();
    await userEvent.fill(search, "search-");
    await expect.element(results.getByRole("option")).toHaveLength(2);
  }
  // In the patient workspace the adjacent action clears the search.
  const adjacent = T3MED ? clearSearch : projectsLocator;
  await expect.element(adjacent).toBeVisible();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = adjacent.element().getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(adjacent.element());
  if (T3MED) {
    await clearSearch.click();
    await expect.element(search).toHaveValue("");
    await expect.element(results).not.toBeInTheDocument();
    await expect.element(search).toHaveFocus();
  }
});
