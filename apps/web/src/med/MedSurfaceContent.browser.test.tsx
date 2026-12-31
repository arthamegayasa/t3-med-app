import "~/index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MedLab, MedPatientRecord, MedPlan } from "@t3tools/contracts/med";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import { MedSurfaceContent } from "./MedSurfaceContent";
import { medSurface, type MedSurfaceKind } from "./medSurfaces";

const primary = EnvironmentId.make("primary");
function sample(id: string, fields: Partial<MedLab> = {}): MedLab {
  return {
    id,
    noteId: "source",
    reviewVersion: "1",
    labTestId: "salt",
    testId: "salt",
    lab: "",
    testName: "Sodium",
    testAsWritten: "Na",
    value: 138,
    valueText: "138",
    unit: "mmol/L",
    referenceRange: "",
    flag: null,
    collected: "2025-02-02",
    status: "verified",
    isBaseline: false,
    valueInBaselineUnit: 138,
    changeFromBaseline: 1,
    changePercent: null,
    changeUnit: "mmol/L",
    notCompared: null,
    revisions: [],
    ...fields,
  };
}

function synthetic(id: string, noteCount = 53): MedPatientRecord {
  const plans = Array.from({ length: 104 }, (_, i): MedPlan => ({
    id: "p" + i,
    patientId: id,
    noteId: "n",
    reviewVersion: "1",
    title: id + " plan " + i,
    type: "lab",
    status: i < 52 ? "planned" : "done",
    doneOn: i < 52 ? null : "1996-05-01",
    due: "2025-01-02",
    updatedAt: "2025-01-01T00:00:00Z",
  }));
  return {
    patient: {
      id,
      name: "Synthetic " + id,
      urn: id,
      lastChatAt: null,
      alsoWrittenAs: [],
      status: "active",
      sex: null,
      dateOfBirth: null,
      diagnoses: "",
    },
    notes: Array.from({ length: noteCount }, (_, i) => ({
      id: "n" + i,
      title: id + " note " + i,
      date: new Date(Date.UTC(2024, 5, 1 - i)).toISOString().slice(0, 10),
      summary: "",
      threadId: null,
      needsYou: "",
      needsYouHandledAt: null,
    })),
    plans,
    labs: [
      sample("baseline", {
        collected: "2025-01-01",
        isBaseline: true,
        changeFromBaseline: null,
        drawRef: "Baseline",
      }),
      ...Array.from({ length: 51 }, (_, i) =>
        sample("repeat" + i, {
          flag: i === 0 ? "high" : null,
          referenceRange: "135–145",
          drawRef: i === 50 ? "<b>separate</b>" : "Tube " + i,
        }),
      ),
      ...Array.from({ length: 51 }, (_, i) =>
        sample("assay" + i, {
          labTestId: "t" + i,
          testName: "Test " + i,
          status: "draft",
          collected: "2025-02-03",
        }),
      ),
    ],
  };
}

function setup(records: MedPatientRecord[]) {
  const cleanup = new DisposableStack();
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "synthetic",
    },
    scopes: ["orchestration:read", "orchestration:operate"],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/.well-known/t3/environment")
      return Response.json({
        environmentId: primary,
        label: "Synthetic",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.18",
        capabilities: { repositoryIdentity: true },
      });
    for (const record of records) {
      const { id, name } = record.patient;
      if (path === "/api/med/threads/" + id + "/patient")
        return Response.json({ patient: { id, name } });
      if (path === "/api/med/patients/" + id + "/record") return Response.json(record);
      if (path === "/api/med/patients/" + id + "/removed")
        return Response.json({ labs: [], plans: [] });
    }
    return new Response(null, { status: 404 });
  });
  cleanup.defer(() => vi.unstubAllGlobals());
  cleanup.defer(() => appAtomRegistry.reset());
  const sessionAtom = environmentSession.sessionStateAtom(primary);
  cleanup.defer(appAtomRegistry.mount(primaryEnvironmentIdAtom));
  cleanup.defer(appAtomRegistry.mount(sessionAtom));
  appAtomRegistry.ensureNode(primaryEnvironmentIdAtom).setInitialValue(primary);
  appAtomRegistry.ensureNode(sessionAtom).setInitialValue(AsyncResult.success(session));
  return cleanup;
}
function panel(kind: MedSurfaceKind, id = "a") {
  return (
    <AppAtomRegistryProvider>
      <div className="flex h-[650px] w-[320px] flex-col">
        <MedSurfaceContent
          surface={medSurface(kind)}
          threadRef={scopeThreadRef(primary, ThreadId.make(id))}
        />
      </div>
    </AppAtomRegistryProvider>
  );
}
const button = (name: string) => page.getByRole("button", { name, exact: true }).first();

it("pages open and closed plans independently and drops the previous case's controls", async () => {
  using _state = setup([synthetic("a"), synthetic("b")]);
  await using screen = await render(panel("med-plan"));
  const open = screen.getByRole("list", { name: "Open plans" });
  const closed = screen.getByRole("list", { name: "Done or cancelled plans" });
  await expect.element(open).toBeVisible();
  expect(open.element().childElementCount).toBe(50);
  expect(closed.element().childElementCount).toBe(50);
  (button("Next page of open plans").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}{Tab}");
  await expect.element(button("Actions for a plan 50")).toHaveFocus();
  await button("Last page of closed plans").click();
  await expect.element(button("Actions for a plan 103")).toBeVisible();
  await screen.rerender(panel("med-plan", "b"));
  await expect.element(button("Actions for b plan 0")).toBeVisible();
  await expect.element(button("Actions for b plan 52")).toBeVisible();
  expect(screen.getByRole("button", { name: /Actions for a plan/ }).elements()).toHaveLength(0);
});

it("bounds a timeline within a day, including repeated draws, and preserves all entries", async () => {
  using _state = setup([synthetic("a", 10_000)]);
  await using screen = await render(panel("med-timeline"));
  const upcoming = screen.getByRole("list", { name: "Coming up" });
  await expect.element(upcoming).toBeVisible();
  expect(upcoming.element().childElementCount).toBe(50);
  await button("Next page of upcoming plans").click();
  await expect.element(upcoming.getByText("a plan 51")).toBeVisible();
  const first = screen.getByRole("list", { name: "3 Feb 2025" });
  expect(first.element().querySelectorAll("li li")).toHaveLength(50);
  await button("Next page of history entries").click();
  expect(first.element().querySelectorAll("li li")).toHaveLength(1);
  await expect.element(screen.getByText("Specimen · Tube 0", { exact: true })).toBeVisible();
  await button("Next page of history entries").click();
  await expect.element(screen.getByText("Specimen · <b>separate</b>")).toBeVisible();
  await expect.element(screen.getByText("a note 0", { exact: true })).toBeVisible();
  expect(screen.container.querySelectorAll("h4").length).toBeLessThanOrEqual(50);
  await button("Last page of history entries").click();
  await expect.element(screen.getByText("a plan 103")).toBeVisible();
});

it("keeps the full verified trend when the baseline is off-page and the latest draw is a draft", async () => {
  const record = synthetic("a");
  const labs = Array.from({ length: 52 }, (_, i) =>
    sample("salt" + i, {
      collected: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      status: i === 51 ? "draft" : "verified",
      drawRef: "Sample " + i,
      isBaseline: i === 0,
      valueText: String(100 + i),
      value: 100 + i,
      valueInBaselineUnit: 100 + i,
    }),
  );
  using _state = setup([{ ...record, labs }]);
  await using screen = await render(panel("med-summary"));
  await expect.element(screen.getByText("Specimen · Sample 51")).toBeVisible();
  await expect.element(screen.getByText("Specimen · Sample 50")).toBeVisible();
  await screen.rerender(panel("med-labs"));
  const chart = screen.getByRole("img", { name: /Sodium in mmol/ });
  await expect.element(chart).toBeVisible();
  const description = chart.element().getAttribute("aria-label");
  expect(description).toContain("100 on");
  expect(description).toContain("150 on");
  expect(description).not.toContain("151 on");
  await button("Last page of lab results").click();
  expect(chart.element().getAttribute("aria-label")).toBe(description);
});

it("distinguishes same-day specimens without treating their references as order or markup", async () => {
  using _state = setup([synthetic("a")]);
  await using screen = await render(panel("med-labs"));
  const table = screen.getByRole("table", { name: "Results of Sodium" });
  await expect.element(table).toBeVisible();
  expect(table.element().querySelectorAll("tbody tr")).toHaveLength(50);
  await expect.element(table.getByText("Specimen · Tube 0", { exact: true })).toBeVisible();
  expect(screen.getByRole("img").query()).toBeNull();
  await expect.element(table.getByText("High", { exact: true }).first()).toBeVisible();
  await expect.element(table.getByText("Ref. 135–145").first()).toBeVisible();
  const firstPage = table.element().parentElement!;
  expect(firstPage.scrollWidth).toBeLessThanOrEqual(firstPage.clientWidth + 1);
  await button("Next page of lab results").click();
  await expect.element(table.getByText("Specimen · Baseline")).toBeVisible();
  expect(table.element().querySelector("b")).toBeNull();
  await expect.element(table.getByText("Specimen · <b>separate</b>")).toBeVisible();
  const latest = screen.getByRole("table", { name: "Latest result of every test" });
  expect(latest.element().querySelectorAll("tbody tr")).toHaveLength(50);
  for (const t of [table, latest]) {
    const holder = t.element().parentElement!;
    expect.soft(holder.scrollWidth).toBeLessThanOrEqual(holder.clientWidth + 1);
  }
  await expect.element(latest.getByText(/Same day · order unknown/).first()).toBeVisible();
  await expect.element(latest.getByText("High", { exact: true }).first()).toBeVisible();
  await button("Next page of latest results").click();
  await expect.element(latest.getByText("Specimen · <b>separate</b>")).toBeVisible();
  await button("Choose test").click();
  const search = screen.getByRole("searchbox", { name: "Search tests" });
  await expect.element(search).toHaveFocus();
  await search.fill("Test 50");
  await button("Test 50: show its results").click();
  await expect.element(screen.getByRole("table", { name: "Results of Test 50" })).toBeVisible();
  const pane = screen.container.querySelector<HTMLElement>(".overflow-y-auto")!;
  expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1);
});
