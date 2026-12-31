import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type AuthSessionState } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { MedPatientRecord, MedTimelinePlan } from "@t3tools/contracts/med";
import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import { MedTimeline } from "./MedTimelinePanel";
import { UpcomingPage } from "./UpcomingPage";

const synthetic = {
  writes: [] as Array<{ path: string; payload: unknown }>,
  plan: null as MedTimelinePlan | null,
  version: "initial",
};

function setup(mayChange: boolean) {
  const primary = EnvironmentId.make("primary");
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "synthetic",
    },
    scopes: mayChange ? ["orchestration:read", "orchestration:operate"] : ["orchestration:read"],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/.well-known/t3/environment")
      return Response.json({
        environmentId: primary,
        label: "Synthetic",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.17",
        capabilities: { repositoryIdentity: true },
      });
    if (request.method !== "GET") {
      const payload = await request.json();
      synthetic.writes.push({ path, payload });
      if (
        payload.patientVersion !== synthetic.version ||
        (synthetic.plan && payload.reviewVersion !== synthetic.plan.reviewVersion)
      )
        return Response.json({ _tag: "MedTimelineConflictError" }, { status: 409 });
      const status = payload.status === "open" ? "planned" : (payload.status ?? "planned");
      synthetic.plan = {
        id: "pl",
        patientId: "p",
        patientName: "Synthetic",
        patientUrn: "A",
        noteId: "n",
        updatedAt: "2027-01-01T08:00:00Z",
        ...synthetic.plan,
        ...payload,
        status,
        doneOn: status === "done" ? payload.doneOn : null,
        reviewVersion: `v${synthetic.writes.length}`,
      };
      return Response.json(synthetic.plan);
    }
    if (path.startsWith("/api/med/timeline/day/"))
      return Response.json({
        plans: synthetic.plan
          ? [{ ...synthetic.plan, timing: path.endsWith("/2000-01-01") ? "due" : "overdue" }]
          : [],
        review: [
          {
            noteId: "q",
            title: "Check report",
            patientId: null,
            patientName: null,
            patientUrn: null,
            draftLabs: 1,
            draftPlans: 0,
          },
        ],
      });
    if (path === "/api/med/timeline/patients/p")
      return Response.json({
        patientId: "p",
        patientVersion: synthetic.version,
        plans: synthetic.plan ? [synthetic.plan] : [],
        attachments: [],
        chats: [],
      });
    return new Response(null, { status: 404 });
  });
  const releasePrimary = appAtomRegistry.mount(primaryEnvironmentIdAtom);
  const releaseSession = appAtomRegistry.mount(environmentSession.sessionStateAtom(primary));
  appAtomRegistry.ensureNode(primaryEnvironmentIdAtom).setInitialValue(primary);
  appAtomRegistry
    .ensureNode(environmentSession.sessionStateAtom(primary))
    .setInitialValue(AsyncResult.success(session));
  return {
    [Symbol.dispose]() {
      releaseSession();
      releasePrimary();
      appAtomRegistry.reset();
      vi.unstubAllGlobals();
    },
  };
}

const record: MedPatientRecord = {
  patient: {
    id: "p",
    reviewVersion: "initial",
    name: "Synthetic",
    urn: "A",
    status: "active",
    sex: null,
    dateOfBirth: null,
    diagnoses: "",
    alsoWrittenAs: [],
    lastChatAt: null,
  },
  notes: [],
  plans: [],
  labs: [],
};
function workspace() {
  return (
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <MedTimeline record={record} today="2027-01-01" mode="plans" />
      </SidebarProvider>
    </AppAtomRegistryProvider>
  );
}

it("creates a plan with a reminder and binds edits and transitions to the exact versions on screen", async () => {
  using _cleanup = setup(true);
  synthetic.writes = [];
  synthetic.plan = null;
  synthetic.version = "initial";
  await using screen = await render(workspace());
  const click = async (name: string) =>
    userEvent.click(page.getByRole("button", { name, exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "New plan" }), { timeout: 2500 })
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "New plan" }));
  await page.getByRole("textbox", { name: "Title" }).fill("Visit");
  await page.getByRole("spinbutton", { name: "Remind days before" }).fill("2");
  await click("Create plan");
  await expect.element(screen.getByText("Visit", { exact: true })).toBeVisible();
  expect(synthetic.writes[0]).toMatchObject({
    path: "/api/med/timeline/patients/p/plans",
    payload: { patientVersion: "initial", title: "Visit", reminderDays: 2, due: "2027-01-01" },
  });
  await click("Edit");
  await page.getByRole("textbox", { name: "Title" }).fill("Return visit");
  await click("Save changes");
  await expect.element(screen.getByText("Return visit", { exact: true })).toBeVisible();
  await click("Complete");
  await click("Reopen");
  await click("Cancel plan");
  await click("Reopen");
  await expect.poll(() => synthetic.writes.length).toBe(6);
  for (const [index, status] of ["done", "open", "cancelled", "open"].entries()) {
    expect(synthetic.writes[index + 2]).toMatchObject({
      path: "/api/med/timeline/plans/pl",
      payload: {
        status,
        patientVersion: "initial",
        patientId: "p",
        reviewVersion: `v${index + 2}`,
      },
    });
  }
  await click("Edit");
  synthetic.version = "changed";
  await page.getByRole("textbox", { name: "Title" }).fill("Uncommitted");
  await click("Save changes");
  await expect
    .element(screen.getByRole("button", { name: "Refresh" }), { timeout: 2500 })
    .toBeVisible();
  expect(synthetic.plan).toMatchObject({ title: "Return visit" });
});

it("shows the review queue and overdue plans without mutation controls to a reader", async () => {
  using _cleanup = setup(false);
  synthetic.plan = {
    id: "pl",
    patientId: "p",
    patientName: "Synthetic",
    patientUrn: "A",
    noteId: "n",
    updatedAt: "2027-01-01T08:00:00Z",
    title: "Test visit",
    type: "follow_up",
    status: "planned",
    due: "2000-01-01",
    atTime: "08:30",
    reminderDays: 0,
    doneOn: null,
    patientVersion: "v",
    reviewVersion: "v1",
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <UpcomingPage />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByText("Check report"), { timeout: 2500 }).toBeVisible();
  await expect.element(screen.getByText("Test visit")).toBeVisible();
  await expect.element(screen.getByText(/08:30/)).toBeVisible();
  await expect.element(screen.getByRole("list", { name: "Overdue" })).toBeVisible();
  await screen.getByLabelText("Clinical day").fill("2000-01-01");
  await expect.element(screen.getByRole("list", { name: "Due" })).toBeVisible();
  expect(screen.getByRole("list", { name: "Overdue" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Complete" }).query()).toBeNull();
});
