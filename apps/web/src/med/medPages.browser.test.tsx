import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  MedLab,
  MedPatientHome,
  MedPatientRecord,
  MedWaitingNote,
} from "@t3tools/contracts/med";
// Dialogs are laid out by the stylesheet: without it a modal's own backdrop covers its buttons.
import "~/index.css";

import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { ToastProvider } from "../components/ui/toast";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import type { Project } from "../types";

const PRIMARY = EnvironmentId.make("primary");
const OTHER = EnvironmentId.make("other-machine");

// The records span New Year. Only dates outside the current year include a year in the UI.
vi.mock(import("../hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-12-21T12:00",
}));

// What the mocked modules read. `setup` resets it at the top of every test.
const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  mayRead: false,
  mayChange: false,
  projects: [] as ReadonlyArray<unknown>,
  threadTitles: {} as Record<string, string>,
  routeThreadRef: null as unknown,
  responses: {} as Record<string, unknown>,
  requests: [] as Array<string>,
  // What a change is answered with, by method and path; a list is used up one answer a call.
  writes: {} as Record<string, unknown>,
  sent: [] as Array<readonly [string, unknown]>,
  openDraft: (..._args: ReadonlyArray<unknown>): Promise<null> => Promise.resolve(null),
}));

vi.mock(import("../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePrimaryEnvironmentId: () => state.primaryEnvironmentId as never,
  readPrimaryEnvironmentId: () => state.primaryEnvironmentId as never,
}));
vi.mock(import("../state/session"), async (importOriginal) => {
  const { AuthOrchestrationOperateScope } = await import("@t3tools/contracts/auth");
  return {
    ...(await importOriginal()),
    readEnvironmentScope: (environmentId, scope) =>
      environmentId === state.primaryEnvironmentId &&
      (scope === AuthOrchestrationOperateScope ? state.mayChange : state.mayRead),
    useEnvironmentScope: (environmentId, scope) =>
      environmentId !== null &&
      (scope === AuthOrchestrationOperateScope ? state.mayChange : state.mayRead),
  };
});
vi.mock(import("../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => state.projects as never,
  useQuietThreadShell: (ref) =>
    (ref !== null && ref.threadId in state.threadTitles
      ? { title: state.threadTitles[ref.threadId] }
      : null) as never,
}));
vi.mock(import("../hooks/useThreadRouteTarget"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadRouteRef: () => state.routeThreadRef as never,
}));
vi.mock(import("../hooks/useHandleNewThread"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNewThreadHandler: () =>
    ((...args: ReadonlyArray<unknown>) => state.openDraft(...args)) as never,
}));
// The patient queries' own HTTP client, answering from `state.responses` and recording each call.
vi.mock(import("../environments/primary/httpLayer"), async (importOriginal) => {
  const { layerRemoteHttpClient } = await import("@t3tools/client-runtime/rpc");
  return {
    ...(await importOriginal()),
    layer: layerRemoteHttpClient(async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      state.requests.push(`${request.method} ${path}`);
      if (request.method !== "GET") {
        const key = `${request.method} ${path}`;
        const body = await request.text();
        state.sent.push([key, body === "" ? null : JSON.parse(body)]);
        const planned = state.writes[key];
        const answer = (Array.isArray(planned) ? planned.shift() : planned) as
          | { readonly status?: number; readonly body: unknown }
          | undefined;
        return answer === undefined
          ? Response.json({ _tag: "MedRowNotFoundError", row: "lab", id: path }, { status: 404 })
          : Response.json(answer.body, { status: answer.status ?? 200 });
      }
      if (!(path in state.responses)) {
        return Response.json({ _tag: "MedPatientNotFoundError", patientId: path }, { status: 404 });
      }
      // A promise stands for an answer that is still on its way.
      return Response.json(await state.responses[path]);
    }) as never,
  };
});

import { RightPanelTabs } from "../components/RightPanelTabs";
import { SidebarSearchResultRow } from "../components/sidebar/SidebarThreadRow";
import { makeThreadFixture } from "../test-fixtures";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { refreshMedData } from "./medData";
import { LabRowActions } from "./MedLabActions";
import { LabPresetSettings } from "./MedLabViews";
import { NoteWaitingActions } from "./MedNoteActions";
import { PlanRowActions } from "./MedPlanActions";
import { MedSidebarNav } from "./MedSidebarNav";
import { MedSurfaceContent } from "./MedSurfaceContent";
import { InboxPage } from "./InboxPage";
import { UpcomingPage } from "./UpcomingPage";
import { NeedsYouPage } from "./NeedsYouPage";
import { useMedSurfaceActions } from "./MedSurfaceLauncher";
import { medSurface } from "./medSurfaces";
import { MedThreadPatientCrumb } from "./MedThreadPatientCrumb";
import { PatientHomePage } from "./PatientHomePage";
import { PatientsPage } from "./PatientsPage";

function setup(input: {
  readonly primaryEnvironmentId: string | null;
  readonly mayRead: boolean;
  /** Whether the session may change patient data too; as `mayRead` when left out. */
  readonly mayChange?: boolean;
  readonly responses?: Record<string, unknown>;
  readonly writes?: Record<string, unknown>;
  readonly projects?: ReadonlyArray<Project>;
  readonly threadTitles?: Record<string, string>;
  readonly routeThreadRef?: ScopedThreadRef | null;
}) {
  const openDraft = vi.fn((..._args: ReadonlyArray<unknown>) => Promise.resolve(null));
  Object.assign(state, {
    primaryEnvironmentId: input.primaryEnvironmentId,
    mayRead: input.mayRead,
    mayChange: input.mayChange ?? input.mayRead,
    projects: input.projects ?? [],
    threadTitles: input.threadTitles ?? {},
    routeThreadRef: input.routeThreadRef ?? null,
    responses: input.responses ?? {},
    requests: [],
    writes: input.writes ?? {},
    sent: [],
    openDraft,
  });
  // The queries outlive a test, so what an earlier one loaded must not answer for this one.
  refreshMedData();
  return { openDraft };
}

function project(id: string, environmentId: EnvironmentId): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function home(id: string, urn: string | null, more: Partial<MedPatientHome> = {}): MedPatientHome {
  return {
    patient: {
      id,
      reviewVersion: "patient-v1",
      name: "Ni Made Suartini",
      urn,
      status: "active",
      alsoWrittenAs: [],
      lastChatAt: null,
      sex: "female",
      dateOfBirth: "1970-01-01",
      diagnoses: "",
    },
    notes: [],
    threads: [],
    draftLabs: 0,
    draftPlans: 0,
    verifiedLabs: [],
    upcomingPlans: [],
    ...more,
  };
}

// The app's own atom registry, as `AppRoot` provides it: `refreshMedData` writes to that one.
function inApp(children: ReactNode) {
  return (
    <AppAtomRegistryProvider>
      <ToastProvider timeout={0}>
        <SidebarProvider>{children}</SidebarProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>
  );
}

const sidebarAndHeader = inApp(
  <>
    <MedSidebarNav />
    <ol>
      <MedThreadPatientCrumb environmentId={PRIMARY} threadId="thread-here" />
      <MedThreadPatientCrumb environmentId={OTHER} threadId="thread-elsewhere" />
    </ol>
  </>,
);

it.each([
  { name: "there is no primary environment", primaryEnvironmentId: null, mayRead: true },
  { name: "the session may not read it", primaryEnvironmentId: PRIMARY, mayRead: false },
])("asks the server for no patient data while $name", async ({ primaryEnvironmentId, mayRead }) => {
  setup({ primaryEnvironmentId, mayRead });
  await using screen = await render(sidebarAndHeader);

  await expect.element(screen.getByRole("link", { name: "Needs you" })).toBeVisible();
  expect(state.requests).toEqual([]);
});

it("does not offer Lab preset editing to a read-only session", async () => {
  setup({ primaryEnvironmentId: PRIMARY, mayRead: true, mayChange: false });
  await using screen = await render(inApp(<LabPresetSettings />));
  expect(screen.getByRole("button", { name: "Lab preset settings" }).query()).toBeNull();
  expect(state.requests).not.toContain("GET /api/med/lab-views");
});

it("edits a Lab preset without opening a patient or saving before confirmation", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => appAtomRegistry.reset());
  const preset = { id: "lipids", name: "Lipids", testIds: ["ldl"] };
  const views = { version: 1, defaultId: null, presets: [preset] };
  const updated = { ...views, presets: [{ ...preset, name: "Custom lipids" }] };
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/lab-views": {
        views,
        catalogue: [{ id: "ldl", name: "LDL", labTestIds: [] }],
      },
    },
    writes: { "PUT /api/med/lab-views": { body: { ...updated, version: 2 } } },
  });
  await using screen = await render(inApp(<LabPresetSettings />));
  await userEvent.click(screen.getByRole("button", { name: "Lab preset settings" }));
  await userEvent.click(page.getByRole("button", { name: "Edit Lipids" }));
  await page.getByRole("textbox", { name: "Preset name" }).fill("Custom lipids");
  await userEvent.click(page.getByRole("button", { name: "Apply changes" }));
  expect(state.sent).toEqual([]);
  await userEvent.click(page.getByRole("button", { name: "Save settings" }));
  await expect.poll(() => state.sent).toEqual([["PUT /api/med/lab-views", updated]]);
});

it("reads the counts and a thread's patient in the primary environment only", async () => {
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/counts": { inbox: 2, patients: 14, needsYou: 3, upcoming: 5 },
      "/api/med/threads/thread-here/patient": { patient: { id: "p1", name: "Ni Made Suartini" } },
      "/api/med/threads/thread-elsewhere/patient": { patient: { id: "p2", name: "Wrong" } },
    },
  });
  await using screen = await render(sidebarAndHeader);

  await expect.element(screen.getByRole("link", { name: /^Patients\s*14$/ })).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open patient Ni Made Suartini" }))
    .toBeVisible();
  // A thread of another machine has the same kind of id; it is not asked about and shows no one.
  expect(state.requests.toSorted()).toEqual([
    "GET /api/med/counts",
    "GET /api/med/threads/thread-here/patient",
  ]);
  await expect.element(screen.getByText("Wrong")).not.toBeInTheDocument();
});

it("starts a chat that names the patient by URN, and links nothing", async () => {
  const { openDraft } = setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("elsewhere", OTHER), project("clinic", PRIMARY)],
    threadTitles: { "thread-quiet": "Asked about the MRI" },
    responses: {
      "/api/med/patients/p-urn": home("p-urn", "00-12-34-56", {
        notes: [
          {
            id: "note-1",
            threadId: "thread-filed",
            title: "Labs 6 Nov",
            date: "2026-11-06",
            summary: "LDL saved as a draft",
            needsYou: "",
            needsYouHandledAt: null,
            draftLabs: 0,
            draftPlans: 0,
            draftLabRows: [],
            draftPlanRows: [],
          },
        ],
        threads: [
          { threadId: "thread-quiet", linkedAt: "2026-11-09T02:00:00.000Z" },
          { threadId: "thread-filed", linkedAt: "2026-11-06T02:00:00.000Z" },
        ],
      }),
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-urn" />));

  // A chat in which nothing was filed is listed too, under the title the thread list gives it.
  const chats = screen.getByRole("list", { name: "Earlier chats" }).getByRole("link");
  await expect.element(chats.first()).toBeVisible();
  expect(chats.elements().map((chat) => chat.textContent)).toEqual([
    expect.stringMatching(/^Asked about the MRINothing filed/),
    expect.stringMatching(/^Labs 6 NovLDL saved as a draft/),
  ]);

  await screen.getByRole("button", { name: "New chat" }).click();

  // The chat starts in the primary environment, where the patient's data is.
  expect(openDraft).toHaveBeenCalledExactlyOnceWith(
    { environmentId: PRIMARY, projectId: ProjectId.make("clinic") },
    { prompt: "URN 00-12-34-56 (Ni Made Suartini)\n" },
  );
  // Queries an earlier test left loaded may read again here; nothing at all is written.
  expect(state.requests).toContain("GET /api/med/patients/p-urn");
  expect(state.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
});

it("does not start a chat for a patient who has no URN, and says why", async () => {
  const { openDraft } = setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("clinic", PRIMARY)],
    responses: { "/api/med/patients/p-none": home("p-none", null) },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-none" />));

  const button = screen.getByRole("button", { name: "New chat" });
  await expect.element(button).toBeDisabled();
  await expect
    .element(button)
    .toHaveAccessibleDescription(
      "This patient has no URN yet, and a chat started here names them by URN.",
    );
  expect(openDraft).not.toHaveBeenCalled();
});

function lab(fields: Partial<MedLab> & Pick<MedLab, "id" | "collected">): MedLab {
  return {
    labTestId: "test-ldl",
    reviewVersion: `${fields.id}-v1`,
    lab: "",
    testId: "ldl",
    testName: "LDL cholesterol",
    testAsWritten: "LDL",
    value: null,
    valueText: "",
    unit: "mg/dL",
    referenceRange: "",
    flag: null,
    status: "verified",
    isBaseline: false,
    valueInBaselineUnit: null,
    changeFromBaseline: null,
    changePercent: null,
    changeUnit: null,
    notCompared: null,
    noteId: "note-1",
    revisions: [],
    ...fields,
  };
}

const RECORD: MedPatientRecord = {
  patient: { ...home("p1", "00-12-34-56").patient, diagnoses: "Ischemic stroke" },
  labs: [
    lab({
      id: "l1",
      collected: "2026-08-21",
      value: 162,
      valueText: "162",
      isBaseline: true,
      notCompared: "first_result",
    }),
    lab({
      id: "l2",
      collected: "2026-09-18",
      value: 3.31,
      valueText: "3.31",
      unit: "mmol/L",
      status: "draft",
    }),
  ],
  plans: [],
  notes: [],
};

function Launcher() {
  const actions = useMedSurfaceActions([]);
  return (
    <ul aria-label="Surfaces">
      {actions.map((action) => (
        <li key={action.label}>
          <button type="button" disabled={!action.available} onClick={action.onClick}>
            {action.label}
          </button>
          {action.available ? null : <span>{action.disabledReason}</span>}
        </li>
      ))}
    </ul>
  );
}

it("offers the patient surfaces for a thread with a linked patient, and opens one as a tab", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-here"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-here/patient": { patient: { id: "p1", name: "Ni Made Suartini" } },
      "/api/med/patients/p1/record": {
        ...RECORD,
        labs: [
          RECORD.labs[0]!,
          {
            ...RECORD.labs[1]!,
            status: "verified",
            valueInBaselineUnit: 128,
            changeFromBaseline: -34,
            changePercent: -21,
            changeUnit: "mg/dL",
          },
          lab({ id: "l3", collected: "2026-10-12", value: 118, valueText: "118", status: "draft" }),
        ],
      },
    },
  });
  await using screen = await render(
    inApp(
      <>
        <Launcher />
        <MedSurfaceContent surface={medSurface("med-labs")} threadRef={linked} />
      </>,
    ),
  );

  const labs = screen.getByRole("button", { name: "Labs" });
  await expect.element(labs).toBeEnabled();
  expect(
    screen
      .getByRole("list", { name: "Surfaces" })
      .getByRole("button")
      .elements()
      .map((button) => button.textContent),
  ).toEqual(["Summary", "Labs", "Plan", "Timeline"]);
  await labs.click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, linked),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "med-labs",
    surfaces: [medSurface("med-labs")],
  });

  // The chart is in the baseline's mg/dL with the server's 128; the table keeps what was written.
  await expect
    .element(
      screen.getByRole("img", {
        name: /^LDL cholesterol in mg\/dL: 162 on .*baseline.*, 128 on .*verified/,
      }),
    )
    .toBeVisible();
  const results = screen.getByRole("table", { name: "Results of LDL cholesterol" });
  await expect.element(results.getByText("3.31 mmol/L")).toBeVisible();
  await expect.element(results.getByText("118 mg/dL")).toBeVisible();
  await expect
    .element(screen.getByRole("img", { name: /LDL cholesterol.*(118|draft)/ }))
    .not.toBeInTheDocument();
  await expect.element(results.getByText("−34 mg/dL (−21%)")).toBeVisible();
  // Whose record it is stands at the top of the surface, with the URN.
  await expect.element(screen.getByRole("heading", { name: "Ni Made Suartini" })).toBeVisible();
  await expect.element(screen.getByText("URN 00-12-34-56")).toBeVisible();
  expect(state.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
});

it("opens Labs on the test chosen in Summary", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-summary"));
  const hba1c = (id: string, collected: string, value: number) =>
    lab({
      id,
      collected,
      labTestId: "test-hba1c",
      testId: "hba1c",
      testName: "HbA1c",
      value,
      valueText: String(value),
      unit: "%",
      isBaseline: id === "h1",
      valueInBaselineUnit: value,
    });
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-summary/patient": {
        patient: { id: "p-two", name: "Ni Made Suartini" },
      },
      "/api/med/patients/p-two/record": {
        ...RECORD,
        patient: { ...RECORD.patient, id: "p-two" },
        labs: [...RECORD.labs, hba1c("h1", "2026-08-21", 8.1), hba1c("h2", "2026-09-18", 7.4)],
      },
    },
  });
  await using screen = await render(
    inApp(
      <>
        <MedSurfaceContent surface={medSurface("med-summary")} threadRef={linked} />
        <MedSurfaceContent surface={medSurface("med-labs")} threadRef={linked} />
      </>,
    ),
  );

  // Until a test is chosen, Labs shows the first one, A to Z, that has a trend.
  await expect.element(screen.getByRole("table", { name: "Results of HbA1c" })).toBeVisible();
  await expect
    .element(screen.getByText("Last verified · 162 mg/dL · 21 Aug").first())
    .toBeVisible();
  await screen.getByRole("button", { name: "LDL cholesterol: open in Labs" }).click();

  await expect
    .element(screen.getByRole("table", { name: "Results of LDL cholesterol" }))
    .toBeVisible();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, linked),
  ).toMatchObject({ isOpen: true, activeSurfaceId: "med-labs" });
});

it("keeps what is coming up apart from the history, and marks each lab line", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-timeline"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/threads/thread-timeline/patient": {
        patient: { id: "p-time", name: "Ni Made Suartini" },
      },
      "/api/med/patients/p-time/record": {
        ...RECORD,
        patient: { ...RECORD.patient, id: "p-time" },
        notes: [
          {
            id: "n-done",
            threadId: null,
            title: "Answered",
            summary: "",
            date: "2026-08-21",
            needsYou: "Which lab?",
            needsYouHandledAt: "2026-08-21T11:00:00.000Z",
          },
        ],
        labs: [
          { ...RECORD.labs[0], flag: "high" },
          { ...RECORD.labs[1], collected: "2026-08-21" },
        ],
        plans: [
          {
            id: "plan-open",
            reviewVersion: "plan-open-v1",
            noteId: "note-1",
            patientId: "p-time",
            title: "Repeat lipid panel",
            due: "2027-01-10",
            type: "lab",
            status: "planned",
            doneOn: null,
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
          {
            id: "plan-done",
            reviewVersion: "plan-done-v1",
            noteId: "note-1",
            patientId: "p-time",
            title: "Head CT",
            due: "2026-08-20",
            type: "imaging",
            status: "done",
            doneOn: "2026-08-20",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
    },
  });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-timeline")} threadRef={linked} />),
  );

  await expect
    .element(screen.getByRole("list", { name: "Coming up" }).getByText("Repeat lipid panel"))
    .toBeVisible();
  const history = screen.getByRole("heading", { name: "History" });
  await expect.element(history).toBeVisible();
  await expect.element(screen.getByText("Answered")).toBeVisible();
  await expect.element(screen.getByText("Needs you")).not.toBeInTheDocument();
  // An open plan is not history, however far ahead it is due; a finished one is.
  expect(
    screen
      .getByRole("listitem")
      .elements()
      .map((item) => item.textContent)
      .filter((text) => /lipid panel|Head CT|lab results/.test(text ?? "")),
  ).toEqual([
    expect.stringContaining("Repeat lipid panel"),
    expect.stringMatching(
      /^2 lab results, 1 draftLDL cholesterol 162 mg\/dLHighLDL cholesterol 3\.31 mmol\/LDraft$/,
    ),
    expect.stringContaining("Head CT"),
  ]);
  await expect.element(screen.getByText("URN 00-12-34-56")).toBeVisible();
});

it("tells a chat whose patient is not known yet, or could not be read, from one with none", async () => {
  const thread = scopeThreadRef(PRIMARY, ThreadId.make("thread-late"));
  let answer = (_value: unknown) => {};
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: thread,
    responses: {
      "/api/med/threads/thread-late/patient": new Promise((resolve) => {
        answer = resolve;
      }),
    },
  });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-summary")} threadRef={thread} />),
  );
  const unlinked = screen.getByText(/Review and confirm the patient in the chat header\.$/);

  // Still on its way: nothing is claimed about the chat.
  await vi.waitFor(() =>
    expect(state.requests).toContain("GET /api/med/threads/thread-late/patient"),
  );
  await expect.element(unlinked).not.toBeInTheDocument();

  // Lost: the surface says so and offers to read again, and still claims nothing.
  answer({ unexpected: true });
  const retry = screen.getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeVisible();
  await expect.element(screen.getByText(/^Could not load this from T3 Med/)).toBeVisible();
  await expect.element(unlinked).not.toBeInTheDocument();

  // Read: only now is the chat said to have no patient.
  state.responses["/api/med/threads/thread-late/patient"] = { patient: null };
  await retry.click();
  await expect.element(unlinked).toBeVisible();
});

const noop = () => {};

// Upstream's own launcher, with every surface on offer, as a chat with nothing open shows it.
function RealLauncher() {
  return (
    <RightPanelTabs
      mode="inline"
      keybindings={[]}
      getShortcutContext={() => ({}) as never}
      surfaces={[]}
      environmentId={PRIMARY}
      activeSurfaceId={null}
      pendingSurfaceIds={new Set()}
      previewSessions={{}}
      desktopByTabId={{}}
      terminalLabelsById={new Map()}
      onActivate={noop}
      onCloseSurface={noop}
      onCloseOtherSurfaces={noop}
      onCloseSurfacesToRight={noop}
      onCloseAllSurfaces={noop}
      onCloseSelectedSurfaces={noop}
      onCopyFilePath={noop}
      onAddBrowser={noop}
      onAddBrowserInProfile={noop}
      onAddTerminal={noop}
      onAddDiff={noop}
      onAddFiles={noop}
      onAddPullRequest={noop}
      onAddPullRequests={noop}
      onAddDevice={noop}
      onAddSideChat={noop}
      browserAvailable
      terminalAvailable
      diffAvailable
      filesAvailable
      pullRequestAvailable
      pullRequestsAvailable
      deviceAvailable
      sideChatAvailable
    >
      {null}
    </RightPanelTabs>
  );
}

it("keeps only Side chat of upstream's own launcher, and says why a patient surface is off", async () => {
  const unlinked = scopeThreadRef(PRIMARY, ThreadId.make("thread-launcher"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: unlinked,
    responses: { "/api/med/threads/thread-launcher/patient": { patient: null } },
  });
  await using screen = await render(inApp(<RealLauncher />));

  const launcher = screen.getByLabelText("Open a surface");
  // The reason is on the page, under the patient surfaces, not only in a tooltip.
  await expect
    .element(launcher.getByRole("note"))
    .toHaveTextContent(
      "No patient is linked to this chat yet. Use Link patient in the chat header to confirm.",
    );
  // Side chat is kept by the id the fork gives upstream's row: if a merge drops the id, or
  // upstream stops offering the row, this list is what changes. Files, Terminal, Diff, Browser,
  // Device and the pull request rows are upstream's and not listed.
  expect(launcher.element().textContent).toMatch(
    /^Open a surfaceSummaryS\s*LabsL\s*PlanP\s*TimelineT\s*No patient is linked[^F]*Side chatC$/,
  );
  expect(launcher.element().getAttribute("data-surface-launcher-keys")).toBe("C");
});

it("offers no patient surface, and draws no record, for a chat with no linked patient", async () => {
  const unlinked = scopeThreadRef(PRIMARY, ThreadId.make("thread-none"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: unlinked,
    responses: { "/api/med/threads/thread-none/patient": { patient: null } },
  });
  await using screen = await render(
    inApp(
      <>
        <Launcher />
        <MedSurfaceContent surface={medSurface("med-summary")} threadRef={unlinked} />
      </>,
    ),
  );

  await expect
    .element(screen.getByText(/Review and confirm the patient in the chat header\.$/))
    .toBeVisible();
  for (const name of ["Summary", "Labs", "Plan", "Timeline"]) {
    await expect.element(screen.getByRole("button", { name })).toBeDisabled();
  }
  // A record an earlier test left loaded may be read again; none is drawn for this chat.
  await expect.element(screen.getByText("Ni Made Suartini")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("table")).not.toBeInTheDocument();
});

// What a change answers with as the row's `updatedAt`: its undo sends it back.
const STAMP = "2026-11-17T03:00:00.000Z";

const CORRECTED: MedPatientRecord = {
  ...RECORD,
  patient: { ...RECORD.patient, id: "p-fix" },
  labs: [
    RECORD.labs[0]!,
    {
      ...RECORD.labs[1]!,
      revisions: [
        {
          id: "rev-1",
          correctedBy: "agent",
          testAsWritten: "LDL",
          value: 33.1,
          valueText: "33.1",
          unit: "mmol/L",
          referenceRange: "",
          flag: null,
          collected: "2026-09-18",
          status: "verified",
          replacedAt: "2026-09-20T03:00:00.000Z",
        },
      ],
    },
  ],
  plans: [
    {
      id: "plan-1",
      patientId: "p-fix",
      noteId: "note-1",
      reviewVersion: "plan-1-v1",
      title: "Repeat lipid panel",
      due: "2027-01-10",
      type: "lab",
      status: "planned",
      doneOn: null,
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ],
};

it("removes a result at once, puts it back from the toast, and shows what a correction replaced", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-fix"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-fix/patient": { patient: { id: "p-fix", name: "Ni Made Suartini" } },
      "/api/med/patients/p-fix/record": CORRECTED,
    },
    writes: {
      "PUT /api/med/labs/l2/removed": {
        body: { removed: true, updatedAt: STAMP, reviewVersion: "l2-v2" },
      },
    },
  });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-labs")} threadRef={linked} />),
  );

  const results = screen.getByRole("table", { name: "Results of LDL cholesterol" });
  await expect
    .element(results.getByText(/^Was 33\.1 mmol\/L, corrected by agent, 20 Sep/))
    .toBeVisible();

  await screen.getByRole("button", { name: /^Actions for LDL cholesterol, 18 Sep/ }).click();
  // A corrected draft: it can be verified, corrected again, taken back a step, or removed.
  await expect.element(page.getByRole("menuitem").first()).toBeVisible();
  expect(
    page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent),
  ).toEqual(["Verify", "Correct…", "Undo last correction", "Remove"]);
  await page.getByRole("menuitem", { name: "Remove" }).click();

  await expect.element(page.getByText("Removed LDL cholesterol 3.31 mmol/L")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Put back LDL cholesterol 3.31 mmol/L")).toBeVisible();
  expect(state.sent).toEqual([
    ["PUT /api/med/labs/l2/removed", { removed: true, reviewVersion: "l2-v1" }],
    [
      "PUT /api/med/labs/l2/removed",
      { removed: false, reviewVersion: "l2-v2", ifUpdatedAt: STAMP },
    ],
  ]);
});

it("corrects a result from its row, and keeps the form open on what the server refuses", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-fix"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-fix/patient": { patient: { id: "p-fix", name: "Ni Made Suartini" } },
      "/api/med/patients/p-fix/record": CORRECTED,
    },
    writes: {
      "PATCH /api/med/labs/l1": [
        {
          status: 422,
          body: { _tag: "MedRefusedError", reason: "unit must not be blank." },
        },
        {
          body: {
            ...CORRECTED.labs[0],
            reviewVersion: "l1-v2",
            value: 152,
            valueText: "152",
            revisions: [
              { ...CORRECTED.labs[1]!.revisions[0]!, id: "rev-new", correctedBy: "doctor" },
            ],
          },
        },
      ],
      // An agent corrected the result again before the doctor reached for Undo.
      "POST /api/med/labs/l1/undo-correction": {
        status: 409,
        body: { _tag: "MedChangedSinceError", row: "lab", id: "l1" },
      },
    },
  });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-labs")} threadRef={linked} />),
  );

  await screen.getByRole("button", { name: /^Actions for LDL cholesterol, 21 Aug/ }).click();
  await page.getByRole("menuitem", { name: "Correct…" }).click();
  const dialog = page.getByRole("dialog", { name: "Correct this result" });
  // The form opens on what the result says, and the number follows a plainly written one.
  await expect.element(dialog.getByLabelText("Result as written")).toHaveValue("162");
  await userEvent.fill(dialog.getByLabelText("Result as written"), "152");
  await expect.element(dialog.getByLabelText("Number used for comparison")).toHaveValue("152");
  await expect.element(dialog.getByLabelText("Test as written")).toHaveValue("LDL");
  // Retyped as a word, the old number is not left behind; a comma is read the Indonesian way.
  await userEvent.fill(dialog.getByLabelText("Result as written"), "negative");
  await expect.element(dialog.getByLabelText("Number used for comparison")).toHaveValue("");
  await userEvent.fill(dialog.getByLabelText("Result as written"), "15,2");
  await expect.element(dialog.getByLabelText("Number used for comparison")).toHaveValue("15.2");
  await userEvent.fill(dialog.getByLabelText("Result as written"), "152");

  await dialog.getByRole("button", { name: "Save correction" }).click();
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("unit must not be blank.");
  await dialog.getByRole("button", { name: "Save correction" }).click();

  await expect.element(page.getByText(/^Corrected LDL cholesterol\. It is a draft/)).toBeVisible();
  await expect.element(dialog).not.toBeInTheDocument();
  // Only what changed is sent, twice: once refused and once taken.
  const change = [
    "PATCH /api/med/labs/l1",
    { reviewVersion: "l1-v1", value: 152, valueText: "152" },
  ];
  expect(state.sent).toEqual([change, change]);

  // Undo takes back this correction and no other; the row has changed, and the toast says so.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Could not undo the correction")).toBeVisible();
  await expect
    .element(page.getByText("This result has changed. Review the latest version and try again."))
    .toBeVisible();
  expect(state.sent.at(-1)).toEqual([
    "POST /api/med/labs/l1/undo-correction",
    { revisionId: "rev-new", reviewVersion: "l1-v2" },
  ]);
});

it("returns a verified result to draft, and undoes a correction from its row", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-fix"));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-fix/patient": { patient: { id: "p-fix", name: "Ni Made Suartini" } },
      "/api/med/patients/p-fix/record": CORRECTED,
    },
    writes: {
      "PUT /api/med/labs/l1/verified": {
        body: { verified: false, updatedAt: STAMP, reviewVersion: "l1-v2" },
      },
      "POST /api/med/labs/l2/undo-correction": { body: { ...CORRECTED.labs[1], revisions: [] } },
    },
  });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-labs")} threadRef={linked} />),
  );

  await screen.getByRole("button", { name: /^Actions for LDL cholesterol, 21 Aug/ }).click();
  await page.getByRole("menuitem", { name: "Return to draft" }).click();
  await expect.element(page.getByText("LDL cholesterol 162 mg/dL is a draft again")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Verified LDL cholesterol 162 mg/dL")).toBeVisible();

  // The row's own undo names the correction listed under it, the latest one.
  await screen.getByRole("button", { name: /^Actions for LDL cholesterol, 18 Sep/ }).click();
  await page.getByRole("menuitem", { name: "Undo last correction" }).click();
  await expect.element(page.getByText("Put back what LDL cholesterol said before")).toBeVisible();
  expect(state.sent).toEqual([
    ["PUT /api/med/labs/l1/verified", { verified: false, reviewVersion: "l1-v1" }],
    [
      "PUT /api/med/labs/l1/verified",
      { verified: true, ifUpdatedAt: STAMP, reviewVersion: "l1-v2" },
    ],
    ["POST /api/med/labs/l2/undo-correction", { revisionId: "rev-1", reviewVersion: "l2-v1" }],
  ]);
});

it("refuses Undo for an unidentified correction instead of undoing the latest revision", async () => {
  const lab = CORRECTED.labs[0]!;
  const key = "PATCH /api/med/labs/l1";
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    writes: {
      [key]: {
        body: { ...lab, value: 152, valueText: "152", reviewVersion: "l1-v2", revisions: [] },
      },
    },
  });
  await using screen = await render(inApp(<LabRowActions lab={lab} today="2026-11-01" />));
  await screen.getByRole("button", { name: /^Actions for LDL cholesterol/ }).click();
  await page.getByRole("menuitem", { name: "Correct…" }).click();
  const dialog = page.getByRole("dialog", { name: "Correct this result" });
  await userEvent.fill(dialog.getByLabelText("Result as written"), "152");
  await dialog.getByRole("button", { name: "Save correction" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect
    .element(page.getByText(/This result has changed. Review the latest version/))
    .toBeVisible();
  expect(state.sent).toEqual([
    [key, { reviewVersion: lab.reviewVersion, value: 152, valueText: "152" }],
  ]);
});

it("closes a plan and reopens it from the toast, and changes nothing without the scope", async () => {
  const linked = scopeThreadRef(PRIMARY, ThreadId.make("thread-fix"));
  const answers = {
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    routeThreadRef: linked,
    responses: {
      "/api/med/threads/thread-fix/patient": { patient: { id: "p-fix", name: "Ni Made Suartini" } },
      "/api/med/patients/p-fix/record": CORRECTED,
    },
    writes: {
      "PATCH /api/med/plans/plan-1": {
        body: {
          ...CORRECTED.plans[0],
          status: "done",
          updatedAt: STAMP,
          reviewVersion: "plan-1-v2",
        },
      },
    },
  };
  setup({ ...answers, mayChange: false });
  await using screen = await render(
    inApp(<MedSurfaceContent surface={medSurface("med-plan")} threadRef={linked} />),
  );

  // A session that may only read is offered no control at all.
  await expect.element(screen.getByText("Repeat lipid panel")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^Actions for/ }))
    .not.toBeInTheDocument();

  setup(answers);
  await screen.rerender(
    inApp(<MedSurfaceContent surface={medSurface("med-plan")} threadRef={linked} />),
  );
  await screen.getByRole("button", { name: "Actions for Repeat lipid panel" }).click();
  await page.getByRole("menuitem", { name: "Mark done" }).click();
  await expect.element(page.getByText("Marked done: Repeat lipid panel")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Repeat lipid panel is open again")).toBeVisible();
  expect(state.sent).toEqual([
    ["PATCH /api/med/plans/plan-1", { status: "done", reviewVersion: "plan-1-v1" }],
    [
      "PATCH /api/med/plans/plan-1",
      { status: "open", reviewVersion: "plan-1-v2", ifUpdatedAt: STAMP },
    ],
  ]);
});

it("reports a stale Undo after plan removal without retrying against a different owner", async () => {
  const plan = CORRECTED.plans[0]!;
  const key = "PUT /api/med/plans/plan-1/removed";
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    writes: {
      [key]: [
        { body: { removed: true, updatedAt: plan.updatedAt, reviewVersion: "plan-1-v2" } },
        { status: 409, body: { _tag: "MedChangedSinceError", row: "plan", id: plan.id } },
      ],
    },
  });
  await using screen = await render(inApp(<PlanRowActions plan={plan} />));
  await screen.getByRole("button", { name: "Actions for Repeat lipid panel" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect.element(page.getByText("Removed Repeat lipid panel")).toBeVisible();
  await screen.rerender(
    inApp(
      <PlanRowActions
        plan={{ ...plan, patientId: "another-patient", reviewVersion: "plan-1-v3" }}
      />,
    ),
  );
  await page.getByRole("button", { name: "Undo" }).click();
  await expect
    .element(page.getByText(/This plan has changed. Review the latest version/))
    .toBeVisible();
  expect(state.sent).toEqual([
    [key, { removed: true, reviewVersion: plan.reviewVersion }],
    [key, { removed: false, ifUpdatedAt: plan.updatedAt, reviewVersion: "plan-1-v2" }],
  ]);
});

it("keeps the plan editor tied to the patient and version reviewed on opening", async () => {
  const plan = CORRECTED.plans[0]!;
  setup({ primaryEnvironmentId: PRIMARY, mayRead: true });
  await using screen = await render(inApp(<PlanRowActions plan={plan} />));
  await screen.getByRole("button", { name: "Actions for Repeat lipid panel" }).click();
  await page.getByRole("menuitem", { name: "Change…" }).click();
  const dialog = page.getByRole("dialog", { name: "Change this plan" });
  await userEvent.fill(dialog.getByLabelText("Title"), "My change");
  for (const current of [
    { ...plan, patientId: "another-patient" },
    { ...plan, noteId: "another-note" },
    { ...plan, reviewVersion: "plan-1-v2", due: "2027-01-12" },
    { ...plan, status: "draft" as const, reviewVersion: "plan-1-v3" },
  ]) {
    await screen.rerender(inApp(<PlanRowActions plan={current} />));
    await expect
      .element(
        dialog.getByText("This plan changed. Close and reopen it to review the latest version."),
      )
      .toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect.element(dialog.getByLabelText("Title")).toHaveValue("My change");
    await expect.element(dialog.getByLabelText("Due")).toHaveValue(plan.due);
  }
  expect(state.sent).toEqual([]);
});

it("sends only edited fields from the plan editor and undoes with the returned version", async () => {
  const plan = { ...CORRECTED.plans[0]!, title: " Repeat lipid panel " };
  const key = "PATCH /api/med/plans/plan-1";
  const due = "2027-01-12";
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    writes: {
      [key]: [
        { body: { ...plan, due, updatedAt: STAMP, reviewVersion: "plan-1-v2" } },
        { body: { ...plan, updatedAt: STAMP, reviewVersion: "plan-1-v3" } },
      ],
    },
  });
  await using screen = await render(inApp(<PlanRowActions plan={plan} />));
  await screen.getByRole("button", { name: "Actions for Repeat lipid panel" }).click();
  await page.getByRole("menuitem", { name: "Change…" }).click();
  const dialog = page.getByRole("dialog", { name: "Change this plan" });
  await userEvent.fill(dialog.getByLabelText("Due"), due);
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText(/is as it was/)).toBeVisible();
  expect(state.sent).toEqual([
    [key, { due, reviewVersion: plan.reviewVersion }],
    [key, { due: plan.due, reviewVersion: "plan-1-v2", ifUpdatedAt: STAMP }],
  ]);
});

const WAITING: MedWaitingNote = {
  id: "note-1",
  reviewVersion: "note-1-v1",
  threadId: "thread-filed",
  title: "Labs 6 Nov",
  date: "2026-11-06",
  summary: "",
  needsYou: "",
  needsYouHandledAt: null,
  draftLabs: 2,
  draftPlans: 1,
  draftLabRows: [
    {
      id: "l1",
      noteId: "note-1",
      reviewVersion: "l1-v1",
      testName: "LDL cholesterol",
      testAsWritten: "LDL",
      value: 162,
      referenceRange: "< 100",
      flag: "high",
      lab: "Example lab",
      valueText: "162",
      unit: "mg/dL",
      collected: "2026-11-06",
    },
    {
      id: "l2",
      noteId: "note-1",
      reviewVersion: "l2-v1",
      testAsWritten: "Anti-dsDNA",
      value: null,
      referenceRange: "",
      flag: null,
      lab: "",
      testName: "Anti-dsDNA",
      valueText: "negative",
      unit: "",
      collected: "2026-11-06",
    },
  ],
  draftPlanRows: [
    {
      id: "plan-1",
      noteId: "note-1",
      reviewVersion: "plan-1-v1",
      title: "Repeat lipid panel",
      due: "2027-01-10",
    },
  ],
};

const ASKED: MedWaitingNote = {
  ...WAITING,
  id: "note-2",
  reviewVersion: "note-2-v1",
  title: "Asked",
  needsYou: "Which lab ran this?",
  draftLabs: 0,
  draftPlans: 0,
  draftLabRows: [],
  draftPlanRows: [],
};

it("asks for another review instead of handling a question without a review version", async () => {
  setup({ primaryEnvironmentId: PRIMARY, mayRead: true });
  const { reviewVersion: _version, ...note } = ASKED;
  await using screen = await render(
    inApp(<NoteWaitingActions note={note} patientName="Example" />),
  );
  await screen.getByRole("button", { name: "Mark the question in Asked as handled" }).click();
  await expect
    .element(page.getByText(/This note has changed. Review the latest version/))
    .toBeVisible();
  expect(state.sent).toEqual([]);
});

it("verifies the drafts a note lists on Needs you and no others, with an undo", async () => {
  const rows = {
    labs: [
      { id: "l1", reviewVersion: "l1-v1" },
      { id: "l2", reviewVersion: "l2-v1" },
    ],
    plans: [{ id: "plan-1", reviewVersion: "plan-1-v1" }],
  };
  const reviewed = {
    labs: [{ id: "l2", reviewVersion: "l2-v2" }],
    plans: [{ id: "plan-1", reviewVersion: "plan-1-v2" }],
  };
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/needs-you": {
        inbox: [],
        patients: [
          {
            patient: home("p-wait", "00-12-34-56").patient,
            draftLabs: 2,
            draftPlans: 1,
            notes: [WAITING, ASKED],
          },
        ],
      },
    },
    writes: {
      // One of the three was verified elsewhere meanwhile: the answer says what this call did.
      "POST /api/med/notes/note-1/verify": {
        body: {
          labsVerified: 1,
          plansPlanned: 1,
          patientActivated: false,
          labIds: ["l2"],
          planIds: ["plan-1"],
          reviewed,
        },
      },
      "POST /api/med/notes/note-1/unverify": { body: { labIds: ["l2"], planIds: ["plan-1"] } },
      "PUT /api/med/notes/note-2/question-handled": [
        { body: { handled: true, reviewVersion: "note-2-v2" } },
        { body: { handled: false, reviewVersion: "note-2-v3" } },
      ],
    },
  });
  await using screen = await render(inApp(<NeedsYouPage />));

  // The note says what it would verify, row by row; the row itself still opens its chat.
  await expect.element(screen.getByRole("link", { name: /Labs 6 Nov/ })).toBeVisible();
  const drafts = screen.getByRole("list", { name: "Drafts from Labs 6 Nov" });
  await expect.element(drafts.getByRole("listitem")).toHaveLength(3);
  await expect.element(drafts.getByText("LDL cholesterol 162 mg/dL, 6 Nov")).toBeVisible();
  await expect.element(drafts.getByText("As written · LDL")).toBeVisible();
  await expect.element(drafts.getByText("Reference · < 100")).toBeVisible();
  await expect.element(drafts.getByText("Recorded flag · high")).toBeVisible();
  await expect.element(drafts.getByText("Example lab")).toBeVisible();
  await expect.element(drafts.getByText("Anti-dsDNA negative, 6 Nov")).toBeVisible();
  await expect
    .element(drafts.getByText("Plan · Repeat lipid panel, due 10 Jan 2027"))
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open source chat" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Verify / })).toBeDisabled();
  await screen.getByRole("button", { name: "Select all from Labs 6 Nov" }).click();
  await screen.getByRole("button", { name: "Verify 2 results and 1 plan from Labs 6 Nov" }).click();

  // The toast names the patient and what was verified, by what the server says it did.
  await expect
    .element(page.getByText("Verified 1 result and 1 plan for Ni Made Suartini"))
    .toBeVisible();
  await expect
    .element(page.getByText("Anti-dsDNA negative, 6 Nov; Repeat lipid panel, due 10 Jan 2027"))
    .toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect
    .element(page.getByText("1 result and 1 plan for Ni Made Suartini: drafts again"))
    .toBeVisible();
  expect(state.sent).toEqual([
    ["POST /api/med/notes/note-1/verify", rows],
    ["POST /api/med/notes/note-1/unverify", reviewed],
  ]);

  // A note that only asks something has one control, which takes it off this page.
  await expect.element(screen.getByText("Which lab ran this?")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Mark the question in Asked as handled" }).click();
  await expect.element(page.getByText("Marked the question in Asked as handled")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("The question in Asked waits for you again")).toBeVisible();
  expect(state.sent.slice(2)).toEqual([
    ["PUT /api/med/notes/note-2/question-handled", { handled: true, reviewVersion: "note-2-v1" }],
    ["PUT /api/med/notes/note-2/question-handled", { handled: false, reviewVersion: "note-2-v2" }],
  ]);
});

it("shows each plan's status on a patient's page, moves a note to the Inbox and restores what was removed", async () => {
  const plan = { ...CORRECTED.plans[0]!, patientId: "p-home" };
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/p-home": home("p-home", "00-12-34-56", {
        notes: [
          {
            ...WAITING,
            draftLabs: 1,
            draftPlans: 0,
            draftLabRows: [WAITING.draftLabRows[0]!],
            draftPlanRows: [],
          },
        ],
        upcomingPlans: [plan, { ...plan, id: "plan-2", title: "EEG", status: "draft" }],
      }),
      "/api/med/patients/p-home/removed": {
        labs: [{ ...WAITING.draftLabRows[1]!, removedAt: "2026-11-16T03:00:00.000Z" }],
        plans: [
          {
            id: "plan-9",
            noteId: "note-1",
            reviewVersion: "plan-9-v1",
            title: "Brain MRI",
            due: "2026-12-01",
            removedAt: "2026-11-15T03:00:00.000Z",
          },
        ],
      },
    },
    writes: {
      "POST /api/med/notes/note-1/verify": {
        body: {
          labsVerified: 1,
          plansPlanned: 0,
          patientActivated: false,
          labIds: ["l1"],
          planIds: [],
          reviewed: { labs: [{ id: "l1", reviewVersion: "l1-v2" }], plans: [] },
        },
      },
      "POST /api/med/notes/note-1/inbox": { body: { noteId: "note-1" } },
      "PUT /api/med/plans/plan-9/removed": {
        body: { removed: false, updatedAt: STAMP, reviewVersion: "plan-9-v2" },
      },
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-home" />));

  // A confirmed plan says so, as on the Plan surface: without it a draft is the only one marked.
  const plans = screen.getByRole("list", { name: "Plans" });
  await expect.element(plans.getByText("Planned")).toBeVisible();
  await expect.element(plans.getByText("Draft")).toBeVisible();

  // Verifying from here lists the rows first: the page itself shows only how many there are.
  await screen.getByRole("button", { name: "Actions for Labs 6 Nov" }).click();
  await page.getByRole("menuitem", { name: "Verify 1 result…" }).click();
  const verifying = page.getByRole("alertdialog", { name: "Verify 1 result from Labs 6 Nov?" });
  await expect.element(verifying.getByText("LDL cholesterol 162 mg/dL, 6 Nov")).toBeVisible();
  await verifying.getByRole("checkbox", { name: /LDL cholesterol/ }).click();
  await verifying.getByRole("button", { name: /Verify 1 result/ }).click();
  await expect.element(page.getByText("Verified 1 result for Ni Made Suartini")).toBeVisible();

  await screen.getByRole("button", { name: "Actions for Labs 6 Nov" }).click();
  await page.getByRole("menuitem", { name: "Move to Inbox…" }).click();
  const moving = page.getByRole("alertdialog", { name: "Move Labs 6 Nov to the Inbox?" });
  await moving.getByRole("button", { name: "Move to Inbox" }).click();
  await expect.element(page.getByText("Moved Labs 6 Nov to the Inbox")).toBeVisible();

  // What was removed is folded away at the foot of the page, and each row can be put back.
  const removed = screen.getByRole("button", { name: /^Removed/ });
  await expect.element(removed).toHaveTextContent("Removed2");
  await expect.element(screen.getByRole("list", { name: "Removed" })).not.toBeInTheDocument();
  await removed.click();
  const list = screen.getByRole("list", { name: "Removed" });
  await expect.element(list.getByText("Anti-dsDNA negative, 6 Nov")).toBeVisible();
  await expect.element(list.getByText("Removed 15 Nov")).toBeVisible();
  await list.getByRole("button", { name: "Restore Plan: Brain MRI, due 1 Dec" }).click();
  await expect.element(page.getByText("Put back Brain MRI")).toBeVisible();

  expect(state.sent).toEqual([
    [
      "POST /api/med/notes/note-1/verify",
      { labs: [{ id: "l1", reviewVersion: "l1-v1" }], plans: [] },
    ],
    ["POST /api/med/notes/note-1/inbox", { reviewVersion: "note-1-v1" }],
    ["PUT /api/med/plans/plan-9/removed", { removed: false, reviewVersion: "plan-9-v1" }],
  ]);
});

it("edits a patient from their page, says whose URN is taken, and archives with an undo", async () => {
  const patient = home("p-edit", "00-12-34-56").patient;
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/p-edit": home("p-edit", "00-12-34-56"),
      "/api/med/patients/p-edit/record": {
        ...RECORD,
        patient: { ...patient, diagnoses: "Ischemic stroke", alsoWrittenAs: ["Bu Made"] },
      },
    },
    writes: {
      "PATCH /api/med/patients/p-edit": [
        {
          status: 409,
          body: { _tag: "MedUrnTakenError", patientId: "p-other", patientName: "I Wayan Sudarma" },
        },
        {
          body: {
            ...patient,
            diagnoses: "Ischemic stroke",
            status: "archived",
            reviewVersion: "patient-v2",
          },
        },
        { body: { ...patient, diagnoses: "Ischemic stroke" } },
      ],
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-edit" />));

  await screen.getByRole("button", { name: "Edit details" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit patient details" });
  // The diagnoses come from the patient's record: the page itself is not sent them.
  await expect.element(dialog.getByLabelText("Diagnoses")).toHaveValue("Ischemic stroke");
  await expect.element(dialog.getByLabelText("Also written as")).toHaveValue("Bu Made");
  await userEvent.fill(dialog.getByLabelText("URN"), "00-45-67-89");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("This URN belongs to I Wayan Sudarma. Nothing was changed.");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await screen.getByRole("button", { name: "Archive" }).click();
  await expect.element(page.getByText("Archived Ni Made Suartini")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Ni Made Suartini is no longer archived")).toBeVisible();
  expect(state.sent).toEqual([
    ["PATCH /api/med/patients/p-edit", { reviewVersion: "patient-v1", urn: "00-45-67-89" }],
    ["PATCH /api/med/patients/p-edit", { reviewVersion: "patient-v1", archived: true }],
    ["PATCH /api/med/patients/p-edit", { reviewVersion: "patient-v2", archived: false }],
  ]);
});

function threadRow(environmentId: EnvironmentId, id: string, title: string) {
  return (
    <SidebarSearchResultRow
      resultIndex={0}
      isSettled={false}
      scrollIntoView={false}
      onContextMenu={noop}
      thread={makeThreadFixture({ environmentId, id: ThreadId.make(id), title })}
      project={null}
      // What the sidebar hands every row in T3 Med: no project is named.
      projectDisplayName={null}
      environmentLabel={null}
      environmentMachine="server"
      providerEntryByInstanceId={new Map()}
      isHighlighted={false}
      isRouteActive={false}
      resultId={`result-${id}`}
      searchMatch={null}
      searchQuery=""
      onHighlight={() => {}}
      onSelect={() => {}}
      onFileDropThreads={() => {}}
    />
  );
}

it("names each thread's patient on its sidebar row from one read, with the URN in its hover card", async () => {
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/thread-patients": {
        links: [
          { threadId: "row-made", patientId: "p1", name: "Ni Made Suartini", urn: "00-12-34-56" },
          { threadId: "row-wayan", patientId: "p2", name: "I Wayan Sudarma", urn: null },
          // A thread of another machine can carry the same id; its row asks about no one.
          { threadId: "row-elsewhere", patientId: "p9", name: "Wrong", urn: "99" },
        ],
      },
    },
  });
  await using screen = await render(
    inApp(
      <ul role="listbox">
        {threadRow(PRIMARY, "row-made", "LDL follow-up")}
        {threadRow(PRIMARY, "row-wayan", "EEG result")}
        {threadRow(PRIMARY, "row-unlinked", "A question about dosing")}
        {threadRow(OTHER, "row-elsewhere", "Another machine")}
      </ul>,
    ),
  );

  // A row's accessible name carries the patient where upstream's carried the project.
  const row = (title: string) => screen.getByRole("option", { name: new RegExp(title) });
  await expect
    .element(screen.getByRole("option", { name: /LDL follow-up.*Ni Made Suartini/ }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("option", { name: /EEG result.*I Wayan Sudarma/ }))
    .toBeVisible();
  // A chat with no patient, and one of another machine, name nobody.
  for (const title of ["A question about dosing", "Another machine"]) {
    expect(row(title).element().getAttribute("aria-label")).not.toMatch(/Suartini|Sudarma|Wrong/);
  }
  // Four rows, one request, and none that asks about one of them.
  expect(state.requests.filter((request) => request.endsWith("/thread-patients"))).toEqual([
    "GET /api/med/thread-patients",
  ]);
  expect(state.requests.filter((request) => request.includes("/threads/row-"))).toEqual([]);

  await userEvent.hover(row("LDL follow-up"));
  await expect.element(page.getByText("URN 00-12-34-56")).toBeVisible();
  await expect.element(page.getByText("Ni Made Suartini", { exact: true })).toBeVisible();
});

it("requires a new review after a correction and never sends unselected or late rows", async () => {
  const results = (note: MedWaitingNote) => ({
    inbox: [],
    patients: [
      {
        patient: home("p-stale", "99-00-00-01").patient,
        draftLabs: 2,
        draftPlans: 1,
        notes: [note],
      },
    ],
  });
  const verify = "POST /api/med/notes/note-1/verify";
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: { "/api/med/needs-you": results(WAITING) },
    writes: {
      [verify]: { status: 409, body: { _tag: "MedChangedSinceError", row: "lab", id: "l1" } },
    },
  });
  await using screen = await render(inApp(<NeedsYouPage />));
  await screen.getByRole("checkbox", { name: /LDL cholesterol/ }).click();
  state.responses["/api/med/needs-you"] = results({
    ...WAITING,
    draftLabRows: [
      { ...WAITING.draftLabRows[0]!, valueText: "125", value: 125, reviewVersion: "l1-v2" },
      WAITING.draftLabRows[1]!,
      {
        ...WAITING.draftLabRows[0]!,
        id: "late",
        valueText: "9.800",
        value: null,
        testName: "Leukocytes",
        reviewVersion: "late-v1",
      },
    ],
  });
  await screen.getByRole("button", { name: "Verify 1 result from Labs 6 Nov" }).click();
  await expect
    .element(page.getByText("This result has changed. Review the latest version and try again."))
    .toBeVisible();
  await expect.element(screen.getByText("LDL cholesterol 125 mg/dL, 6 Nov")).toBeVisible();
  await expect.element(screen.getByText("Text only · not compared")).toHaveLength(2);
  await expect.element(screen.getByRole("button", { name: /^Verify / })).toBeDisabled();
  expect(state.sent).toEqual([
    [verify, { labs: [{ id: "l1", reviewVersion: "l1-v1" }], plans: [] }],
  ]);
});

it("shows the draft evidence without verification controls in a read-only session", async () => {
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    mayChange: false,
    responses: {
      "/api/med/needs-you": {
        inbox: [],
        patients: [
          {
            patient: home("p-reader", "99-00-00-02").patient,
            draftLabs: 2,
            draftPlans: 1,
            notes: [{ ...WAITING, threadId: null }],
          },
        ],
      },
    },
  });
  await using screen = await render(inApp(<NeedsYouPage />));
  await expect.element(screen.getByText("No linked source chat")).toBeVisible();
  await expect.element(screen.getByText("Reference · < 100")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Verify/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("checkbox")).not.toBeInTheDocument();
  expect(state.sent).toEqual([]);
});

const exampleHome = (patientId: string, urn: string): MedPatientHome => {
  const base = home(patientId, urn);
  const reading = {
    ...WAITING.draftLabRows[0]!,
    patientId,
    status: "verified" as const,
    labTestId: "ldl",
  };
  const plan = { ...CORRECTED.plans[0]!, patientId };
  return {
    ...base,
    patient: { ...base.patient, name: "Example A", diagnoses: "Follow-up after stroke" },
    notes: [
      { ...WAITING, draftLabRows: [{ ...WAITING.draftLabRows[0]!, valueText: "457", value: 457 }] },
    ],
    draftLabs: 1,
    draftPlans: 1,
    verifiedLabs: [
      {
        ...reading,
        id: "ldl-1",
        collected: "2026-02-17",
        valueText: "121",
        value: 121,
        unit: "mg/dL",
      },
      { ...reading, id: "ldl-2", collected: "2026-03-09", valueText: "115", value: 115 },
      { ...reading, id: "wrong", patientId: "other", valueText: "197", value: 197 },
    ],
    upcomingPlans: [plan, { ...plan, id: "draft", title: "Unconfirmed plan", status: "draft" }],
  };
};

it("starts an editable discussion with only the selected patient's verified results, dates and sources", async () => {
  const { openDraft } = setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("elsewhere", OTHER), project("clinic", PRIMARY)],
    responses: { "/api/med/patients/p-case": exampleHome("p-case", "99-00-00-01") },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-case" />));
  const table = screen.getByRole("table", { name: "Verified results" });
  await expect.element(table.getByText("115 mg/dL")).toBeVisible();
  await expect.element(table.getByText("121 mg/dL")).toBeVisible();
  await expect.element(screen.getByText("Follow-up after stroke")).toBeVisible();
  expect(table.element().textContent).not.toMatch(/457|197/);
  await screen.getByRole("button", { name: "Discuss case" }).click();
  const dialog = page.getByRole("dialog", { name: "Discuss case" });
  const open = dialog.getByRole("button", { name: "Prepare draft" });
  await expect.element(open).toBeDisabled();
  await expect.element(dialog.getByText("Unconfirmed plan")).not.toBeInTheDocument();
  await dialog.getByRole("checkbox", { name: /LDL cholesterol/ }).click();
  await open.click();
  expect(openDraft).toHaveBeenCalledExactlyOnceWith(
    { environmentId: PRIMARY, projectId: ProjectId.make("clinic") },
    { prompt: expect.stringContaining("URN 99-00-00-01 (Example A)") },
  );
  const prompt = (openDraft.mock.calls[0]![1] as { prompt: string }).prompt;
  expect(prompt.split("\n")[0]).toContain("Discuss case");
  for (const evidence of ["LDL cholesterol", "115 mg/dL", "2026-03-09", "Labs 6 Nov"]) {
    expect(prompt).toContain(evidence);
  }
  expect(prompt).toContain("Previous · 2026-02-17 · 121 mg/dL");
  expect(prompt).not.toMatch(/457|197|Unconfirmed plan|Repeat lipid panel|Follow-up after stroke/);
  expect(state.sent).toEqual([]);
});

it("opens a draft to attach results for one URN and leaves the filing decision to review", async () => {
  const { openDraft } = setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("clinic", PRIMARY)],
    responses: { "/api/med/patients/p-add": exampleHome("p-add", "99-00-00-02") },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-add" />));
  await screen.getByRole("button", { name: "Add results" }).click();
  expect(openDraft).toHaveBeenCalledExactlyOnceWith(
    { environmentId: PRIMARY, projectId: ProjectId.make("clinic") },
    { prompt: expect.stringContaining("URN 99-00-00-02 (Example A)") },
  );
  const prompt = (openDraft.mock.calls[0]![1] as { prompt: string }).prompt;
  expect(prompt.split("\n")[0]).toContain("Add results");
  for (const requirement of ["draft", "patient_file", "ambiguous", "identity"])
    expect(prompt).toContain(requirement);
  expect(prompt).not.toMatch(/115 mg|457|197|99-00-00-01/);
  expect(state.sent).toEqual([]);
});

it("discards a discussion selection on a change of patient and withholds composer actions from readers", async () => {
  const { openDraft } = setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("clinic", PRIMARY)],
    responses: {
      "/api/med/patients/p-first": exampleHome("p-first", "99-00-00-03"),
      "/api/med/patients/p-second": exampleHome("p-second", "99-00-00-04"),
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-first" />));
  await screen.getByRole("button", { name: "Discuss case" }).click();
  await page.getByRole("checkbox", { name: /LDL cholesterol/ }).click();
  await screen.rerender(inApp(<PatientHomePage patientId="p-second" />));
  await expect.element(screen.getByText("URN 99-00-00-04")).toBeVisible();
  // A previous patient's actions may not survive alongside the next patient's controls.
  for (const name of ["Discuss case", "New plan"]) {
    expect(screen.getByRole("button", { name }).elements()).toHaveLength(1);
  }
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Discuss case" }).click();
  await expect.element(page.getByRole("button", { name: "Prepare draft" })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  state.mayChange = false;
  await screen.rerender(inApp(<PatientHomePage patientId="p-first" />));
  await expect.element(screen.getByText("URN 99-00-00-03")).toBeVisible();
  for (const name of ["Discuss case", "Add results", "New chat", "New plan"]) {
    await expect.element(screen.getByRole("button", { name })).not.toBeInTheDocument();
  }
  expect(openDraft).not.toHaveBeenCalled();
  expect(state.sent).toEqual([]);
});

it.each([
  { width: 768, height: 1024, dark: true },
  { width: 360, height: 780, dark: false },
])(
  "keeps lab dates, test names and original reports accessible at $width px",
  async ({ width, height, dark }) => {
    using cleanup = new DisposableStack();
    cleanup.defer(() => appAtomRegistry.reset());
    const root = document.documentElement;
    const previous = root.classList.contains("dark");
    cleanup.defer(() => root.classList.toggle("dark", previous));
    root.classList.toggle("dark", dark);
    const w = window.innerWidth;
    const h = window.innerHeight;
    await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(w, h) };
    await page.viewport(width, height);
    const initial = home("p-layout", "99-77-36");
    const patient = {
      ...initial.patient,
      diagnoses: "SyntheticLongDiagnosisNameWithoutSeparatorOrAnySpaces0001234567890",
    };
    const note = {
      id: "note-1",
      reviewVersion: "n1",
      threadId: null,
      title: "Synthetic panel",
      kind: "lab_sheet",
      date: "2026-12-19",
      hasDocument: true,
      summary: "",
      needsYou: "",
      needsYouHandledAt: null,
    };
    const labs = Array.from({ length: 10 }, (_, i) =>
      Array.from({ length: 6 }, (_, j) =>
        lab({
          id: `row-${i}-${j}`,
          labTestId: `test-${i}`,
          testId: `test-${i}`,
          testName: `Test ${i}`,
          testAsWritten: `Test ${i}`,
          value: 100 + i + j,
          valueText: String(100 + i + j),
          collected: `2026-12-${10 + j}`,
          referenceRange: "90–110",
          flag: "normal",
          status: i === 0 && j === 5 ? "draft" : "verified",
        }),
      ),
    ).flat();
    setup({
      primaryEnvironmentId: PRIMARY,
      mayRead: true,
      responses: {
        "/api/med/patients/p-layout": { ...initial, patient },
        "/api/med/patients/p-layout/record": { patient, labs, notes: [note], plans: [] },
        "/api/med/lab-views": {
          catalogue: [],
          views: { version: 1, presets: [], defaultId: null },
        },
      },
      writes: {
        "POST /api/med/documents/note-1/source": {
          body: {
            noteId: "note-1",
            patientId: patient.id,
            noteVersion: "n1",
            sourceVersion: "s1",
            files: [
              {
                name: "original.txt",
                mediaType: "text/plain",
                dataBase64: btoa("Original synthetic report"),
              },
            ],
          },
        },
      },
    });
    await using screen = await render(inApp(<PatientHomePage patientId={patient.id} />));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Investigations").click();
    await expect.element(button("Full screen")).toBeVisible();
    await expect.element(screen.getByText(/6 dates · 1 draft$/)).toBeVisible();
    const sheet = screen.container.querySelector<HTMLElement>("[data-med-sheet]")!;
    expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1);
    await button("Full screen").click();
    await expect.element(button("Exit full screen")).toBeVisible();
    const table = page
      .getByRole("region", { name: "Lab results, newest dates first" })
      .element() as HTMLElement;
    const headers = table.querySelectorAll("thead th");
    const label = table.querySelector("th[scope=row]")!;
    if (width === 768) {
      table.focus();
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() =>
        expect(
          Math.abs(headers[2]!.getBoundingClientRect().left - label.getBoundingClientRect().right),
        ).toBeLessThan(2),
      );
      await userEvent.keyboard("{PageDown}");
      await vi.waitFor(() => {
        expect(table.scrollTop).toBeGreaterThan(5);
        expect(table.scrollTop + table.clientHeight).toBeGreaterThanOrEqual(table.scrollHeight - 1);
      });
      const bounds = table.getBoundingClientRect();
      expect(Math.abs(headers[1]!.getBoundingClientRect().top - bounds.top)).toBeLessThan(2);
      expect(Math.abs(label.getBoundingClientRect().left - bounds.left)).toBeLessThan(2);
      expect(getComputedStyle(headers[1]!).backgroundColor).not.toMatch(/rgba|\/ 0\./);
      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        const focused = document.activeElement!;
        expect(table.contains(focused)).toBe(true);
        expect(focused.getBoundingClientRect().left).toBeGreaterThanOrEqual(
          label.getBoundingClientRect().right,
        );
        expect(focused.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          headers[1]!.getBoundingClientRect().bottom,
        );
      });
    } else {
      expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth + 1);
      await expect
        .element(page.getByText("Latest verified", { exact: false }).first())
        .toBeVisible();
    }
    await page.getByRole("button", { name: /Test 0 .*draft/ }).click();
    await button("View original").click();
    await expect.element(page.getByText("Original synthetic report")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(button("View original")).toBeVisible();
    expect(state.sent).toEqual([
      ["POST /api/med/documents/note-1/source", { patientId: patient.id, noteVersion: "n1" }],
    ]);
  },
);

it("pages lab dates together without dropping repeated draws or recalculating the trend", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => appAtomRegistry.reset());
  const initial = home("p-dates", "TEST-018");
  const results = Array.from({ length: 61 }, (_, index) =>
    lab({
      id: "value-" + index,
      collected: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
      value: 100 + index,
      valueText: String(100 + index),
      drawRef: "Sample A",
      isBaseline: index === 0,
      valueInBaselineUnit: 100 + index,
      changeFromBaseline: index || null,
      changeUnit: index === 0 ? null : "mg/dL",
    }),
  );
  const repeat = lab({
    id: "other-draw",
    collected: "2026-01-01",
    status: "draft",
    value: 100,
    valueText: "100",
    drawRef: "Sample B",
  });
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/p-dates": initial,
      "/api/med/patients/p-dates/record": {
        patient: initial.patient,
        labs: [repeat, ...results],
        notes: [],
        plans: [],
      },
      "/api/med/lab-views": { catalogue: [], views: { version: 1, presets: [], defaultId: null } },
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId={initial.patient.id} />));
  await screen.getByRole("button", { name: "Investigations" }).click();
  const table = page.getByRole("region", { name: "Lab results, newest dates first" });
  await expect.element(table).toBeVisible();
  const readings = table.getByRole("button");
  await expect.element(readings).toHaveLength(20);
  const trend = () => table.element().querySelector("polyline")!.points.numberOfItems;
  expect(trend()).toBe(61);
  expect(table.element().querySelectorAll("circle").length).toBeLessThanOrEqual(2);
  await expect.element(readings.first()).toHaveAccessibleName(/2 Mar 2026/);
  await page.getByRole("button", { name: "Last page of collection dates" }).first().click();
  await expect.element(readings).toHaveLength(2);
  await expect.element(table.getByRole("button", { name: /Sample A/ })).toBeVisible();
  await expect.element(table.getByRole("button", { name: /Sample B/ })).toBeVisible();
  expect(trend()).toBe(61);
  await page.getByRole("button", { name: "Full screen", exact: true }).click();
  await expect.element(readings).toHaveLength(2);
  await page.getByRole("searchbox", { name: "Search lab history" }).fill("LDL");
  await expect.element(readings).toHaveLength(20);
  await expect.element(readings.first()).toHaveAccessibleName(/2 Mar 2026/);
  expect(state.sent).toEqual([]);
});

it("distinguishes identical verified draws in the compact latest result summary", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => appAtomRegistry.reset());
  await using _phone = await phoneViewport();
  const initial = home("p-compact-draws", "TEST-019");
  const labs = ["Sample A", "Sample B"].map((drawRef, i) =>
    lab({
      id: "draw-" + i,
      collected: "2026-01-01",
      value: 100,
      valueText: "100",
      drawRef,
    }),
  );
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/p-compact-draws": initial,
      "/api/med/patients/p-compact-draws/record": {
        patient: initial.patient,
        labs,
        notes: [],
        plans: [],
      },
      "/api/med/lab-views": { catalogue: [], views: { version: 1, presets: [], defaultId: null } },
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId={initial.patient.id} />));
  await screen.getByRole("button", { name: "Investigations" }).click();
  const table = page.getByRole("region", { name: "Lab results, newest dates first" });
  const summary = table.getByRole("rowheader");
  await expect.element(summary).toBeVisible();
  for (const { drawRef } of labs) {
    expect((summary.element() as HTMLElement).innerText).toContain(drawRef);
  }
  await expect.element(table.getByRole("button")).toHaveLength(2);
  expect(table.element().querySelector("polyline")).toBeNull();
  expect(state.sent).toEqual([]);
});

it("searches the entire directory beyond the displayed patients", async () => {
  await using _phone = await phoneViewport();
  const patients = Array.from({ length: 10_000 }, (_, i) => ({
    ...patient,
    id: "p-" + i,
    name: "Synthetic patient " + i,
    urn: "73-" + String(i).padStart(5, "0"),
    alsoWrittenAs: i === 9999 ? ["Unique alias"] : [],
  }));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: { "/api/med/patients": { patients } },
  });
  await using screen = await render(inApp(<PatientsPage />));
  const list = screen.getByRole("list", { name: "Patients" });
  await expect.element(list).toBeVisible();
  expect(list.element().childElementCount).toBe(50);
  const sheet = screen.container.querySelector<HTMLElement>("[data-med-sheet]")!;
  expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1);
  const next = screen.getByRole("button", { name: "Next page of patients" }).first();
  (next.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}{Tab}");
  await expect.element(list.getByRole("link").first()).toHaveFocus();
  await expect.element(list.getByText("Synthetic patient 50", { exact: true })).toBeVisible();
  const search = screen.getByRole("searchbox", { name: "Search name or URN" });
  await search.fill("Synthetic patient");
  await expect.element(list.getByText("Synthetic patient 0", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Last page of patients" }).last().click();
  await expect.element(list.getByText("Synthetic patient 9999", { exact: true })).toBeVisible();
  await search.fill("Unique alias");
  await expect.element(list.getByRole("link")).toHaveLength(1);
  await expect.element(list.getByText("Synthetic patient 9999", { exact: true })).toBeVisible();
  await search.fill("7309998");
  await expect.element(list.getByRole("link")).toHaveLength(1);
  await expect.element(list.getByText("Synthetic patient 9998", { exact: true })).toBeVisible();
  await search.fill("");
  await expect.element(list.getByText("Synthetic patient 0", { exact: true })).toBeVisible();
  expect(state.sent).toEqual([]);
});

it("bounds long clinical histories without losing older entries", async () => {
  const record = home("p-long", "99-09-77");
  const notes = Array.from({ length: 500 }, (_, i) => ({
    id: "n-" + i,
    reviewVersion: "n-v1",
    kind: i % 2 === 0 ? "lab_sheet" : "imaging_report",
    hasDocument: true,
    threadId: null,
    date: "2026-12-21",
    title: "Synthetic scan " + i,
    summary: "Report summary " + i,
    needsYou: "",
    needsYouHandledAt: null,
  }));
  const labs = Array.from({ length: 1200 }, (_, i) =>
    lab({
      id: "read-" + i,
      labTestId: "test-" + Math.floor(i / 20),
      testName: "Synthetic assay " + Math.floor(i / 20),
      collected: "2026-12-" + (10 + (i % 20)),
      noteId: "n-0",
      value: i,
      valueText: String(i),
    }),
  );
  const plans = Array.from({ length: 120 }, (_, i) => ({
    id: "plan-" + i,
    reviewVersion: "v",
    patientId: record.patient.id,
    patientName: record.patient.name,
    patientVersion: "patient-v1",
    patientUrn: record.patient.urn,
    noteId: "n-0",
    title: "Review " + i,
    type: "follow_up",
    due: "2027-01-01",
    atTime: null,
    reminderDays: 0,
    status: "planned",
    doneOn: null,
    updatedAt: "2026-12-22T08:00:00Z",
  }));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    mayChange: false,
    responses: {
      "/api/med/patients/p-long": record,
      "/api/med/patients/p-long/record": { patient: record.patient, notes, labs, plans: [] },
      "/api/med/lab-views": { catalogue: [], views: { version: 1, presets: [], defaultId: null } },
      "/api/med/timeline/patients/p-long": {
        patientId: record.patient.id,
        patientVersion: "patient-v1",
        plans,
        chats: [],
        attachments: [],
      },
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-long" />));
  const button = (name: string) => screen.getByRole("button", { name, exact: true }).first();
  await button("Investigations").click();
  await screen.getByText("Source reports · 250").click();
  expect(screen.container.querySelectorAll("details details").length).toBe(50);
  expect(screen.container.querySelectorAll("tbody tr").length).toBe(20);
  await button("Last page of tests").click();
  await expect
    .element(screen.getByRole("rowheader", { name: "Synthetic assay 59", exact: true }))
    .toBeInTheDocument();
  await screen.getByRole("searchbox", { name: "Search lab history" }).fill("assay 0");
  expect(screen.container.querySelectorAll("tbody tr").length).toBe(1);
  expect(screen.container.querySelectorAll("tbody td button").length).toBe(20);
  await button("Last page of reports").click();
  await expect.element(screen.getByText(/Synthetic scan 498/)).toBeVisible();
  await button("Radio").click();
  await expect.element(screen.getByText(/Synthetic scan 1 ·/)).toBeVisible();
  await button("Timeline").click();
  const timeline = screen.getByRole("list", { name: "Patient timeline" });
  await expect.element(timeline).toBeVisible();
  expect(timeline.element().childElementCount).toBe(50);
  await button("Last page of timeline entries").click();
  await button("Radio").click();
  await expect.element(timeline.getByText("Synthetic scan 1", { exact: true })).toBeVisible();
  await screen.getByRole("searchbox", { name: "Search timeline" }).fill("summary 499");
  await expect.element(timeline.getByText("Synthetic scan 499")).toBeVisible();
  await button("Care plan").click();
  const care = screen.getByRole("list", { name: "Care plan" });
  await expect.element(care).toBeVisible();
  expect(care.element().childElementCount).toBe(50);
  await button("Last page of care plans").click();
  await expect.element(care.getByText("Review 119")).toBeVisible();
  const next = home("p-other", "99-09-78");
  state.responses["/api/med/patients/p-other"] = next;
  state.responses["/api/med/patients/p-other/record"] = {
    patient: next.patient,
    notes: [],
    labs: [],
    plans: [],
  };
  await screen.rerender(inApp(<PatientHomePage patientId="p-other" />));
  await expect.element(screen.getByText("URN 99-09-78")).toBeVisible();
  await button("Investigations").click();
  await expect.element(screen.getByText("No lab results for this patient.")).toBeVisible();
  await expect.element(care).not.toBeInTheDocument();
});

async function phoneViewport() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(width, height) };
}

it("opens investigations, timeline and plans without an Alpha profile or synthetic fixtures", async () => {
  await using _phone = await phoneViewport();
  const record = home("p-private", "99-07-08");
  const note = {
    id: "n-scan",
    reviewVersion: "n-v1",
    kind: "imaging_report",
    hasDocument: true,
    threadId: null,
    date: "2026-12-21",
    title: "Synthetic scan",
    summary: "Review the original",
    needsYou: "",
    needsYouHandledAt: null,
  };
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/p-private": record,
      "/api/med/patients/p-private/record": {
        patient: record.patient,
        notes: [note],
        labs: [],
        plans: [],
      },
      "/api/med/timeline/patients/p-private": {
        patientId: "p-private",
        patientVersion: "patient-v1",
        plans: [],
        chats: [],
        attachments: [{ noteId: "n-scan", count: 1, reportFiles: 1 }],
      },
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-private" />));
  await expect.element(screen.getByText("URN 99-07-08")).toBeVisible();
  await expect.element(screen.getByText(/Alpha 1/)).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Investigations" }).click();
  await screen.getByRole("button", { name: "Radio", exact: true }).click();
  await screen.getByText(/Synthetic scan/).click();
  await expect.element(screen.getByText("Review the original")).toBeVisible();
  await screen.getByRole("button", { name: "Timeline", exact: true }).click();
  await expect.element(screen.getByText("Synthetic scan", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Care plan", exact: true }).click();
  await expect.element(screen.getByText("No confirmed plans.")).toBeVisible();
  await screen.getByRole("button", { name: "Overview", exact: true }).click();
  await expect.element(screen.getByText("URN 99-07-08")).toBeVisible();
  expect(state.sent).toEqual([]);
});

it("keeps the full plan and its status readable at phone width", async () => {
  await using _viewport = await phoneViewport();
  const title = "Repeat lipid panel and check appointment";
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    projects: [project("clinic", PRIMARY)],
    responses: {
      "/api/med/patients/p-phone": home("p-phone", "99-00-00-01", {
        upcomingPlans: [{ ...CORRECTED.plans[0]!, patientId: "p-phone", title, due: "2000-01-03" }],
      }),
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="p-phone" />));
  const plans = screen.getByRole("list", { name: "Plans" });
  await expect.element(plans.getByText(/Overdue/)).toBeVisible();
  const name = plans.getByText(title, { exact: true }).element();
  expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1);
  expect(name.clientWidth).toBeGreaterThan(140);
  expect(plans.element().scrollWidth).toBeLessThanOrEqual(plans.element().clientWidth + 1);
  await expect.element(plans.getByRole("button")).toBeVisible();
});

it("shows the patient's full name alongside the URN before review at phone width", async () => {
  await using _viewport = await phoneViewport();
  const patient = {
    ...home("p-wrap", "99-00-00-02").patient,
    name: "Example Patient With A Long Name",
  };
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/needs-you": {
        inbox: [],
        patients: [{ patient, draftLabs: 2, draftPlans: 1, notes: [WAITING] }],
      },
    },
  });
  await using screen = await render(inApp(<NeedsYouPage />));
  const name = screen.getByRole("link", { name: patient.name, exact: true });
  await expect.element(name).toBeVisible();
  await expect.element(screen.getByText("URN 99-00-00-02")).toBeVisible();
  expect(name.element().scrollWidth).toBeLessThanOrEqual(name.element().clientWidth + 1);
  expect(name.element().clientWidth).toBeGreaterThan(140);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

// Patient confirmation shares the page tests' synthetic HTTP client.
const patient = {
  id: "patient-a",
  name: "Example A",
  urn: "00-11",
  status: "active",
  lastChatAt: null,
  alsoWrittenAs: [],
  reviewVersion: "p1",
};
const unlinked = { patient: null, threadVersion: null, reservedPatientId: null, conflicted: false };

function setupIdentity() {
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/threads/a/patient": { patient: null },
      "/api/med/threads/a/identity": unlinked,
      "/api/med/patients": { patients: [patient] },
    },
    writes: {
      "POST /api/med/identity/confirm": { body: { patientId: patient.id, noteId: null } },
      "POST /api/med/identity/unlink": { body: { unlinked: true } },
    },
  });
}

function header(threadId = "a", environmentId = PRIMARY) {
  return (
    <AppAtomRegistryProvider>
      <ol>
        <MedThreadPatientCrumb environmentId={environmentId} threadId={threadId} />
      </ol>
    </AppAtomRegistryProvider>
  );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("only opens patient review in a readable primary chat with operate access", async () => {
  setupIdentity();
  state.mayRead = false;
  await using screen = await render(header("private"));
  expect(state.requests).not.toContain("GET /api/med/threads/private/patient");
  expect(button("Link patient").query()).toBeNull();
  state.mayRead = true;
  await screen.rerender(header("other", EnvironmentId.make("secondary")));
  expect(state.requests).not.toContain("GET /api/med/threads/other/patient");
  expect(button("Link patient").query()).toBeNull();
  state.mayChange = false;
  state.responses["/api/med/threads/b/patient"] = { patient };
  await screen.rerender(header("b"));
  await expect.element(screen.getByRole("link", { name: "Open patient Example A" })).toBeVisible();
  expect(button("Unlink patient").query()).toBeNull();
  state.mayChange = true;
  await screen.rerender(header());
  await expect.element(button("Link patient")).toBeVisible();
});

it("requires a separate confirmation even for an exact URN and discards the choice on navigation", async () => {
  setupIdentity();
  state.responses["/api/med/threads/b/patient"] = { patient: null };
  state.responses["/api/med/threads/b/identity"] = unlinked;
  await using screen = await render(header());
  await button("Link patient").click();
  await page.getByRole("searchbox", { name: "Search name or URN" }).fill("0011");
  expect(button("Confirm link").query()).toBeNull();
  await button("Choose Example A").click();
  await expect.element(button("Confirm link")).toBeEnabled();
  await screen.rerender(header("b"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await button("Link patient").click();
  await expect.element(button("Choose Example A")).toBeVisible();
  expect(button("Confirm link").query()).toBeNull();
  await button("Keep unassigned").click();
  expect(state.sent).toEqual([]);
  await button("Link patient").click();
  await button("Choose Example A").click();
  expect(state.sent).toEqual([]);
  await button("Confirm link").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([
    [
      "POST /api/med/identity/confirm",
      {
        confirmed: true,
        threadId: "b",
        threadVersion: null,
        target: { patientId: "patient-a", patientVersion: "p1" },
      },
    ],
  ]);
});

it("requires review of a new patient and refuses to duplicate a known URN", async () => {
  setupIdentity();
  await using _screen = await render(header());
  await button("Link patient").click();
  await expect.element(button("Choose Example A")).toBeVisible();
  expect(button("Create new patient").query()).not.toBeNull();
  await button("Create new patient").click();
  await page.getByRole("textbox", { name: "Patient name" }).fill("  Example B  ");
  const urn = page.getByRole("textbox", { name: "URN (optional)" });
  await urn.fill("0011");
  await expect.element(button("Review new patient")).toBeDisabled();
  await urn.fill("00-22");
  await button("Review new patient").click();
  await expect.element(page.getByText("URN 00-22")).toBeVisible();
  expect(state.sent).toEqual([]);
  await button("Confirm creation and link").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([
    [
      "POST /api/med/identity/confirm",
      {
        confirmed: true,
        threadId: "a",
        threadVersion: null,
        target: { create: { name: "Example B", urn: "00-22" } },
      },
    ],
  ]);
});

it("unlinks only the reviewed link and never offers a different patient for that chat", async () => {
  setupIdentity();
  const linked = { patient, reservedPatientId: patient.id, threadVersion: "t1", conflicted: false };
  state.responses["/api/med/threads/a/patient"] = { patient };
  state.responses["/api/med/threads/a/identity"] = linked;
  refreshMedData();
  await using screen = await render(header());
  await expect.element(screen.getByRole("link", { name: "Open patient Example A" })).toBeVisible();
  expect(button("Unlink patient").query()).not.toBeNull();
  await button("Unlink patient").click();
  await expect.element(page.getByText("URN 00-11")).toBeVisible();
  await button("Cancel").click();
  expect(state.sent).toEqual([]);
  await button("Unlink patient").click();
  await expect.element(button("Confirm unlink")).toBeVisible();
  state.responses["/api/med/threads/a/identity"] = {
    ...linked,
    patient: null,
    threadVersion: "t2",
  };
  state.responses["/api/med/threads/a/patient"] = { patient: null };
  state.responses["/api/med/patients"] = {
    patients: [patient, { ...patient, id: "other", name: "Example B", urn: null }],
  };
  await button("Confirm unlink").click();
  await button("Link patient").click();
  await expect.element(button("Choose Example A")).toBeVisible();
  expect(button("Choose Example B").query()).toBeNull();
  expect(button("Create new patient").query()).toBeNull();
  expect(state.sent).toEqual([
    [
      "POST /api/med/identity/unlink",
      {
        confirmed: true,
        threadId: "a",
        threadVersion: "t1",
        patientVersion: "p1",
        patientId: "patient-a",
      },
    ],
  ]);
});

const note = {
  id: "inbox-1",
  threadId: "a",
  reviewVersion: "n1",
  title: "Synthetic note",
  date: "2026-02-03",
  summary: "Blue folder",
  needsYou: "",
  needsYouHandledAt: null,
  draftLabs: 0,
  draftPlans: 0,
  draftLabRows: [],
  draftPlanRows: [],
};

const inboxPage = (
  <AppAtomRegistryProvider>
    <SidebarProvider>
      <NeedsYouPage />
    </SidebarProvider>
  </AppAtomRegistryProvider>
);

it("pages earlier chats and plans without carrying actions over to another patient", async () => {
  const overview = (id: string) =>
    home(id, id, {
      notes: Array.from({ length: 61 }, (_, i) => ({
        ...ASKED,
        threadId: null,
        id: id + "-n" + i,
        title: id + " note " + i,
      })),
      upcomingPlans: Array.from({ length: 61 }, (_, i) => ({
        ...CORRECTED.plans[0]!,
        patientId: id,
        id: id + "-p" + i,
        title: id + " plan " + i,
      })),
    });
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/patients/first": overview("first"),
      "/api/med/patients/second": overview("second"),
    },
  });
  await using screen = await render(inApp(<PatientHomePage patientId="first" />));
  const chats = screen.getByRole("list", { name: "Earlier chats" });
  await expect.element(chats).toBeVisible();
  expect(chats.element().childElementCount).toBe(50);
  await button("Next page of earlier chats").first().click();
  await button("Next page of plans").first().click();
  await expect.element(button("Actions for first note 60")).toBeVisible();
  await expect.element(button("Actions for first plan 60")).toBeVisible();
  await screen.rerender(inApp(<PatientHomePage patientId="second" />));
  await expect.element(button("Actions for second note 0")).toBeVisible();
  await expect.element(button("Actions for second plan 0")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Actions for first/ }))
    .not.toBeInTheDocument();
  expect(state.sent).toEqual([]);
});

it("keeps the entire Inbox and patient directory searchable without retaining a removed assignment", async () => {
  const inbox = Array.from({ length: 100 }, (_, i) => ({
    ...note,
    id: "in-" + i,
    threadId: null,
    title: "Report " + i,
  }));
  const patients = Array.from({ length: 10_000 }, (_, i) => ({
    ...patient,
    id: "p-" + i,
    name: "Recipient " + i,
    urn: "99-" + i,
  }));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/needs-you": { patients: [], inbox },
      "/api/med/patients": { patients },
    },
  });
  await using screen = await render(inApp(<InboxPage />));
  const list = screen.getByRole("list", { name: "Inbox notes" });
  await expect.element(list).toBeVisible();
  expect(list.element().childElementCount).toBe(50);
  await button("Next page of Inbox notes").first().click();
  await screen.getByRole("searchbox", { name: "Search Inbox" }).fill("Report 0");
  await button("Review and assign").click();
  const choices = page.getByRole("dialog").getByRole("list", { name: "Patients" });
  await expect.element(choices).toBeVisible();
  expect(choices.element().childElementCount).toBe(50);
  await page.getByRole("searchbox", { name: "Search name or URN" }).fill("999999");
  await button("Choose Recipient 9999").click();
  await expect.element(button("Confirm assignment")).toBeVisible();
  state.responses["/api/med/needs-you"] = { patients: [], inbox: inbox.slice(1) };
  refreshMedData();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(screen.getByText("No matching notes.")).toBeVisible();
  expect(state.sent).toEqual([]);

  state.writes["POST /api/med/documents/inspect"] = {
    body: {
      sourceVersion: "s1",
      duplicate: null,
      method: "text",
      extractedText: "Synthetic",
      warnings: [],
      labs: [],
    },
  };
  await button("Import report").click();
  await page.getByLabelText("Paste report text or screenshots").fill("Synthetic");
  await button("Inspect report").click();
  await expect.element(choices).toBeVisible();
  expect(choices.element().childElementCount).toBe(50);
  await button("Last page of patients").first().click();
  await button("Choose Recipient 9999 · URN 99-9999").click();
  await expect.element(button("Save report")).toBeDisabled();
  await button("Change destination").click();
  await expect.element(button("Choose Recipient 0 · URN 99-0")).toBeVisible();
  await expect.element(button("Choose Recipient 9999 · URN 99-9999")).not.toBeInTheDocument();
  expect(state.sent.map(([path]) => path)).toEqual(["POST /api/med/documents/inspect"]);
});

it("keeps queued questions reachable and discards draft selections between review pages", async () => {
  const patients = Array.from({ length: 11 }, (_, i) => ({
    patient: { ...patient, name: "Review patient " + i, id: "p-" + i, urn: "77-" + i },
    draftLabs: i === 0 ? 2 : 0,
    draftPlans: i === 0 ? 1 : 0,
    notes:
      i === 0
        ? [WAITING]
        : Array.from({ length: i === 10 ? 11 : 1 }, (_, j) => ({
            ...ASKED,
            threadId: null,
            id: i + "-" + j,
            title: "Question " + i + "-" + j,
          })),
  }));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: { "/api/med/needs-you": { patients, inbox: [] } },
  });
  await using screen = await render(inApp(<NeedsYouPage />));
  const checkbox = screen.getByRole("checkbox", { name: /LDL cholesterol/ });
  await checkbox.click();
  expect(screen.getByRole("list", { name: /What needs you for/ }).elements()).toHaveLength(10);
  await button("Next page of patients for review").first().click();
  await expect.element(checkbox).not.toBeInTheDocument();
  await button("Next page of notes for Review patient 10 · URN 77-10").first().click();
  await expect.element(button("Mark the question in Question 10-10 as handled")).toBeVisible();
  state.responses["/api/med/needs-you"] = { patients: patients.slice(0, 10), inbox: [] };
  refreshMedData();
  await expect.element(checkbox).toBeVisible();
  await expect
    .element(button("Mark the question in Question 10-10 as handled"))
    .not.toBeInTheDocument();
  await expect.element(checkbox).not.toBeChecked();
  await expect.element(screen.getByRole("button", { name: /^Verify / })).toBeDisabled();
  expect(state.sent).toEqual([]);
});

it("pages the daily review and overdue queues independently and resets them on a day change", async () => {
  const review = Array.from({ length: 52 }, (_, i) => ({
    noteId: "n" + i,
    title: "Review " + i,
    patientId: null,
    patientName: null,
    patientUrn: null,
    draftLabs: 1,
    draftPlans: 0,
  }));
  const plans = Array.from({ length: 54 }, (_, i) => ({
    ...CORRECTED.plans[0]!,
    id: "pl" + i,
    title: "Task " + i,
    patientName: "Example",
    patientUrn: "77",
    patientVersion: "v",
    atTime: null,
    reminderDays: 0,
    timing: i < 52 ? "overdue" : i === 52 ? "due" : "reminder",
  }));
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    mayChange: false,
    responses: {
      "/api/med/timeline/day/2000-01-02": { review, plans },
      "/api/med/timeline/day/2000-01-01": {
        review,
        plans: [{ ...plans[0], title: "Different day", timing: "due" }],
      },
      "/api/med/upcoming": { plans },
    },
  });
  await using screen = await render(inApp(<UpcomingPage />));
  await screen.getByLabelText("Clinical day").fill("2000-01-02");
  const queue = screen.getByRole("list", { name: "Current review queue" });
  await expect.element(queue).toBeVisible();
  expect(queue.element().childElementCount).toBe(50);
  await button("Next page of review items").first().click();
  await button("Next page of overdue plans").first().click();
  await expect.element(queue.getByText("Review 51")).toBeVisible();
  for (const title of ["Task 51", "Task 52", "Task 53"])
    await expect.element(screen.getByText(title)).toBeVisible();
  await screen.getByLabelText("Clinical day").fill("2000-01-01");
  await expect.element(screen.getByText("Different day")).toBeVisible();
  await expect.element(queue.getByText("Review 0", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Task 51")).not.toBeInTheDocument();
  await button("All upcoming").click();
  await button("Last page of upcoming plans").first().click();
  await expect.element(screen.getByText("Task 53")).toBeVisible();
  expect(state.sent).toEqual([]);
});

it("combines Inbox filters before paging and keeps the filtered note unassigned on cancellation", async () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(w, h) };
  await page.viewport(360, 780);
  const base = { ...note, threadId: null, summary: "Target folder" };
  const labs = Array.from({ length: 51 }, (_, i) => ({
    ...base,
    id: "lab-" + i,
    title: "Lab report " + i,
    kind: "lab_sheet",
    summary: i === 50 ? base.summary : "Other folder",
    draftLabs: 1,
    draftLabRows: [{ ...WAITING.draftLabRows[0]!, noteId: "lab-" + i, id: "result-" + i }],
  }));
  const inbox = [
    ...labs,
    { ...base, id: "plain", kind: "lab_sheet", title: "No draft results" },
    {
      ...base,
      id: "scan",
      kind: "imaging_report",
      title: "Scan",
      draftPlans: 1,
      draftPlanRows: [{ ...WAITING.draftPlanRows[0]!, noteId: "scan" }],
    },
    { ...base, id: "other", kind: "other", title: "Referral" },
    base,
  ];
  setup({
    primaryEnvironmentId: PRIMARY,
    mayRead: true,
    responses: {
      "/api/med/needs-you": { patients: [], inbox },
      "/api/med/patients": { patients: [patient] },
    },
  });
  await using screen = await render(inApp(<InboxPage />));
  const list = screen.getByRole("list", { name: "Inbox notes" });
  const filter = async (name: string, value: string) => {
    await screen.getByRole("combobox", { name }).click();
    await page.getByRole("option", { name: value, exact: true }).click();
  };
  await button("Next page of Inbox notes").first().click();
  await filter("Inbox category", "Lab");
  await expect.element(list.getByText("Lab report 0", { exact: true })).toBeVisible();
  await button("Next page of Inbox notes").first().click();
  await filter("Inbox draft status", "Has drafts");
  await expect.element(list.getByText("Lab report 0", { exact: true })).toBeVisible();
  await screen.getByRole("searchbox", { name: "Search Inbox" }).fill("tARget");
  await expect.element(list.getByRole("listitem")).toHaveLength(1);
  await expect.element(list.getByText("Lab report 50")).toBeVisible();
  await expect.element(screen.getByText("Inbox · 1 of 55 unassigned")).toBeVisible();
  await filter("Inbox category", "Radio");
  await expect.element(list.getByText("Scan", { exact: true })).toBeVisible();
  await button("Review and assign").click();
  await button("Choose Example A").click();
  await button("Keep unassigned").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(list.getByText("Scan", { exact: true })).toBeVisible();
  await filter("Inbox draft status", "No drafts");
  await expect.element(screen.getByText("No matching notes.")).toBeVisible();
  await filter("Inbox category", "Others");
  await expect.element(list.getByText("Referral")).toBeVisible();
  await filter("Inbox category", "All types");
  await expect.element(list.getByRole("listitem")).toHaveLength(3);
  await expect.element(list.getByText("Synthetic note")).toBeVisible();
  const draftFilter = screen.getByRole("combobox", { name: "Inbox draft status" });
  (draftFilter.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("option", { name: "Any status" })).toBeVisible();
  await userEvent.keyboard("{Home}{Enter}");
  await expect.element(list.getByRole("listitem")).toHaveLength(5);
  await screen.getByRole("searchbox", { name: "Search Inbox" }).fill("");
  await expect.element(screen.getByText("Inbox · 55 unassigned")).toBeVisible();
  const sheet = screen.container.querySelector<HTMLElement>("[data-med-sheet]")!;
  expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1);
  expect(state.sent).toEqual([]);
});

it("opens manual assignment directly from the Inbox without filing on selection", async () => {
  setupIdentity();
  state.responses["/api/med/needs-you"] = { patients: [], inbox: [note] };
  refreshMedData();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <InboxPage />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByRole("searchbox", { name: "Search Inbox" })).toBeVisible();
  await button("Review and assign").click();
  await button("Choose Example A").click();
  await expect.element(button("Confirm assignment")).toBeVisible();
  expect(state.sent).toEqual([]);
});

it("searches the Inbox and sends only the reviewed source note, chat and patient", async () => {
  setupIdentity();
  state.responses["/api/med/needs-you"] = {
    patients: [],
    inbox: [
      note,
      { ...note, id: "inbox-2", title: "Other note", summary: "Green folder", threadId: null },
    ],
  };
  state.responses["/api/med/threads/a/identity"] = {
    ...unlinked,
    reservedPatientId: patient.id,
    threadVersion: "t3",
  };
  state.writes["POST /api/med/identity/confirm"] = {
    body: { patientId: patient.id, noteId: note.id },
  };
  refreshMedData();
  await using screen = await render(inboxPage);
  await expect.element(screen.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await expect.element(screen.getByText("Synthetic note")).toBeVisible();
  await screen.getByRole("searchbox", { name: "Search Inbox" }).fill("blue");
  expect(screen.getByText("Other note").query()).toBeNull();
  await button("Review and assign").click();
  await expect.element(page.getByRole("dialog").getByText("Blue folder")).toBeVisible();
  await button("Choose Example A").click();
  expect(state.sent).toEqual([]);
  await button("Confirm assignment").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([
    [
      "POST /api/med/identity/confirm",
      {
        confirmed: true,
        threadId: "a",
        threadVersion: "t3",
        noteId: "inbox-1",
        noteVersion: "n1",
        target: { patientId: "patient-a", patientVersion: "p1" },
      },
    ],
  ]);
});

it("blocks a refreshed unlink even when the same patient was linked again", async () => {
  setupIdentity();
  const linked = { patient, reservedPatientId: patient.id, threadVersion: "v1", conflicted: false };
  state.responses["/api/med/threads/a/patient"] = { patient };
  state.responses["/api/med/threads/a/identity"] = linked;
  refreshMedData();
  await using _screen = await render(header());
  await button("Unlink patient").click();
  await expect.element(button("Confirm unlink")).toBeEnabled();
  state.responses["/api/med/threads/a/identity"] = { ...linked, threadVersion: "v3" };
  state.responses["/api/med/patients"] = {
    patients: [{ ...patient, urn: "10-20", reviewVersion: "p3" }],
  };
  refreshMedData();
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(button("Confirm unlink").query()).toBeNull();
  expect(state.sent).toEqual([]);
});

it("does not reuse the reviewed patient after a directory change or send a conflicted link", async () => {
  setupIdentity();
  await using _screen = await render(header());
  await button("Link patient").click();
  await button("Choose Example A").click();
  await expect.element(button("Confirm link")).toBeEnabled();
  state.responses["/api/med/patients"] = { patients: [{ ...patient, reviewVersion: "p2" }] };
  refreshMedData();
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(button("Confirm link").query()).toBeNull();
  await button("Keep unassigned").click();
  state.responses["/api/med/threads/a/identity"] = { ...unlinked, conflicted: true };
  await button("Link patient").click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(button("Choose Example A").query()).toBeNull();
  expect(button("Create new patient").query()).toBeNull();
  expect(state.sent).toEqual([]);
});

it("requires a fresh note review and assigns a threadless note without linking a chat", async () => {
  setupIdentity();
  const standalone = { ...note, threadId: null };
  state.responses["/api/med/needs-you"] = { patients: [], inbox: [standalone] };
  refreshMedData();
  await using _screen = await render(inboxPage);
  await button("Review and assign").click();
  await button("Choose Example A").click();
  state.responses["/api/med/needs-you"] = {
    patients: [],
    inbox: [{ ...standalone, reviewVersion: "n2" }],
  };
  refreshMedData();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([]);
  await button("Review and assign").click();
  await button("Choose Example A").click();
  await button("Confirm assignment").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([
    [
      "POST /api/med/identity/confirm",
      {
        confirmed: true,
        threadId: null,
        threadVersion: null,
        noteId: "inbox-1",
        noteVersion: "n2",
        target: { patientId: "patient-a", patientVersion: "p1" },
      },
    ],
  ]);
});

it("checks access again when confirm is pressed and disables unversioned edits", async () => {
  setupIdentity();
  state.responses["/api/med/patients"] = {
    patients: [patient, { ...patient, id: "old", name: "Legacy", reviewVersion: undefined }],
  };
  await using _screen = await render(header());
  await button("Link patient").click();
  await expect.element(button("Choose Legacy")).toBeDisabled();
  await button("Choose Example A").click();
  state.mayChange = false;
  await button("Confirm link").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.sent).toEqual([]);
});

it("requires reopening after a server conflict instead of resubmitting with fresh versions", async () => {
  setupIdentity();
  state.writes["POST /api/med/identity/confirm"] = {
    status: 409,
    body: {
      _tag: "MedIdentityConflictError",
      reason: "The note has changed.",
    },
  };
  await using _screen = await render(header());
  await button("Link patient").click();
  await button("Choose Example A").click();
  await button("Confirm link").click();
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("The note has changed.");
  expect(button("Confirm link").query()).toBeNull();
  expect(state.sent).toHaveLength(1);
});

it("does not let a read-only session or an unversioned note start assignment", async () => {
  setupIdentity();
  state.responses["/api/med/needs-you"] = {
    patients: [],
    inbox: [{ ...note, reviewVersion: undefined }],
  };
  state.mayChange = false;
  refreshMedData();
  await using screen = await render(inboxPage);
  await expect.element(screen.getByText("Synthetic note")).toBeVisible();
  expect(button("Review and assign").query()).toBeNull();
  state.mayChange = true;
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <NeedsYouPage key="operator" />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(button("Review and assign")).toBeDisabled();
  expect(state.sent).toEqual([]);
});
