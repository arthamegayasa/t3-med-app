import "~/index.css";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type AuthSessionState } from "@t3tools/contracts/auth";
import type { MedDocumentInspection, MedPatientSummary } from "@t3tools/contracts/med";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { ToastProvider } from "../components/ui/toast";
import { MedDocumentIntake, MedDocumentSourceButton } from "./MedDocumentIntake";

const patient: MedPatientSummary = {
  id: "p1",
  name: "Example One",
  urn: "77",
  status: "active",
  reviewVersion: "p-v1",
  lastChatAt: null,
  alsoWrittenAs: [],
};
const row = {
  testAsWritten: "LDL",
  valueText: "10",
  value: 10,
  unit: "mg/dL",
  flag: null,
  lab: "",
  referenceRange: "",
  collected: "",
};
const inspection: MedDocumentInspection = {
  sourceVersion: "s1",
  duplicate: null,
  method: "text",
  extractedText: "<a href='https://example.invalid'>LDL</a>",
  warnings: ["Check the report."],
  labs: [row, { ...row, testAsWritten: "HDL" }],
};
function setup(operate: boolean, ...answers: Response[]) {
  const primary = EnvironmentId.make("primary");
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "synthetic",
    },
    scopes: operate ? ["orchestration:read", "orchestration:operate"] : ["orchestration:read"],
  };
  const sent: { path: string; body: unknown }[] = [];
  const cleanup = new DisposableStack();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/api/med/patients") return Response.json({ patients: [patient] });
    if (path === "/.well-known/t3/environment")
      return Response.json({
        environmentId: primary,
        label: "Synthetic",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.17",
        capabilities: { repositoryIdentity: true },
      });
    if (request.method !== "POST" || !path.startsWith("/api/med/documents"))
      return new Response(null, { status: 404 });
    sent.push({ path, body: await request.json() });
    return answers.shift() ?? new Response(null, { status: 500 });
  });
  cleanup.defer(() => vi.unstubAllGlobals());
  cleanup.defer(() => appAtomRegistry.reset());
  const sessionAtom = environmentSession.sessionStateAtom(primary);
  cleanup.defer(appAtomRegistry.mount(primaryEnvironmentIdAtom));
  cleanup.defer(appAtomRegistry.mount(sessionAtom));
  appAtomRegistry.ensureNode(primaryEnvironmentIdAtom).setInitialValue(primary);
  appAtomRegistry.ensureNode(sessionAtom).setInitialValue(AsyncResult.success(session));
  return Object.assign(cleanup, { sent });
}
function app(children: React.ReactNode) {
  return (
    <AppAtomRegistryProvider>
      <ToastProvider timeout={0}>{children}</ToastProvider>
    </AppAtomRegistryProvider>
  );
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const check = (name: string | RegExp) => page.getByRole("checkbox", { name });

it("retains the selected specimen references on identical same-day draws", async () => {
  using state = setup(
    true,
    Response.json({ ...inspection, labs: [row, row] }),
    Response.json({ noteId: "n1", noteVersion: "v1", patientId: "p1" }),
  );
  await using _screen = await render(app(<MedDocumentIntake patient={patient} />));
  await button("Import report").click();
  await page.getByLabelText("Paste report text or screenshots").fill("LDL sample A and sample B");
  await button("Inspect report").click();
  await page.getByLabelText("Report title").fill("Two samples");
  await page.getByLabelText("Report date").fill("2026-12-20");
  await button("Lab").click();
  await check(/Include LDL/)
    .first()
    .click();
  await check(/Include LDL/)
    .last()
    .click();
  await page.getByLabelText("Collection date").fill("2026-12-20");
  await button("Fill selected blanks").click();
  await page.getByLabelText("Draw reference (optional)").first().fill("Sample A");
  await page.getByLabelText("Draw reference (optional)").last().fill("Sample B");
  await button("Choose Example One · URN 77").click();
  await check(/I confirm/).click();
  await button("Save report").click();
  await expect.element(page.getByRole("dialog", { name: "Review report" })).not.toBeInTheDocument();
  expect(state.sent[1]?.body).toMatchObject({
    labs: ["Sample A", "Sample B"].map((drawRef) => ({ ...row, collected: "2026-12-20", drawRef })),
  });
});

it("requires a patient decision, keeps extraction inert and sends only deliberately selected drafts", async () => {
  using state = setup(
    true,
    Response.json(inspection),
    Response.json({ noteId: "n1", noteVersion: "v1", patientId: "p1" }),
  );
  await using _screen = await render(app(<MedDocumentIntake patient={patient} />));
  await button("Import report").click();
  await page.getByLabelText("Paste report text or screenshots").fill(inspection.extractedText);
  await button("Inspect report").click();
  await expect.element(page.getByText("Check the report.")).toBeVisible();
  expect(page.getByRole("dialog").element().querySelector("a,iframe,object,embed")).toBeNull();
  expect(state.sent).toEqual([
    {
      path: "/api/med/documents/inspect",
      body: {
        files: [
          {
            name: "Pasted text.txt",
            mediaType: "text/plain",
            dataBase64: btoa(inspection.extractedText),
          },
        ],
      },
    },
  ]);
  await page.getByLabelText("Report title").fill("Example");
  await page.getByLabelText("Report date").fill("2026-12-20");
  await button("Lab").click();
  await check(/Include LDL/).click();
  await page.getByLabelText("Result as written").first().fill("9.800");
  await page.getByLabelText("Collected").first().fill("2026-12-19");
  await expect.element(button("Save report")).toBeDisabled();
  await button("Choose Example One · URN 77").click();
  await expect.element(button("Save report")).toBeDisabled();
  await check(/I confirm/).click();
  await button("Save report").click();
  await expect.element(page.getByRole("dialog", { name: "Review report" })).not.toBeInTheDocument();
  expect(state.sent.slice(1)).toEqual([
    {
      path: "/api/med/documents",
      body: {
        files: [
          {
            name: "Pasted text.txt",
            mediaType: "text/plain",
            dataBase64: btoa(inspection.extractedText),
          },
        ],
        sourceVersion: "s1",
        kind: "lab_sheet",
        patientId: "p1",
        patientVersion: "p-v1",
        title: "Example",
        summary: "",
        date: "2026-12-20",
        confirmed: true,
        labs: [{ ...row, valueText: "9.800", value: null, collected: "2026-12-19" }],
      },
    },
  ]);
});

const note = {
  id: "n1",
  hasDocument: true,
  reviewVersion: "n-v1",
  title: "Synthetic",
  date: "2026-12-18",
  kind: "lab_sheet",
} as const;
const source = {
  noteId: "n1",
  patientId: "p1",
  noteVersion: "n-v1",
  sourceVersion: "s1",
  files: [{ name: "sheet.txt", mediaType: "text/plain", dataBase64: btoa("Original sheet") }],
};
it("rejects a mismatched source, retries in the same context and clears the original when the patient changes", async () => {
  using state = setup(
    false,
    Response.json({ ...source, patientId: "wrong" }),
    Response.json(source),
  );

  await using screen = await render(
    app(
      <>
        <MedDocumentIntake />
        <MedDocumentSourceButton note={note} patient={patient} />
      </>,
    ),
  );
  expect(button("Import report").query()).toBeNull();
  await button("View original").click();
  await expect.element(page.getByText(/report changed/)).toBeVisible();
  expect(page.getByText("Original sheet").query()).toBeNull();
  await button("Retry").click();
  await expect.element(page.getByText("Original sheet")).toBeVisible();
  expect(button("Reprocess report").query()).toBeNull();
  await screen.rerender(
    app(
      <>
        <MedDocumentIntake />
        <MedDocumentSourceButton note={note} patient={{ ...patient, id: "p2" }} />
      </>,
    ),
  );
  await expect.element(page.getByText("Original sheet")).not.toBeInTheDocument();
  expect(state.sent).toEqual(
    Array.from({ length: 2 }, () => ({
      path: "/api/med/documents/n1/source",
      body: { patientId: "p1", noteVersion: "n-v1" },
    })),
  );
});

it("reprocesses the matching original only, retains edits on a conflict and saves new rows as drafts", async () => {
  using state = setup(
    true,
    Response.json(source),
    Response.json({ ...inspection, duplicate: { noteId: "n1", patientId: "p1" } }),
    Response.json(
      { _tag: "MedDocumentConflictError", reason: "Select only new results." },
      { status: 409 },
    ),
    Response.json({ noteId: "n1", noteVersion: "n-v2", patientId: "p1" }),
  );
  await using _screen = await render(
    app(<MedDocumentSourceButton note={note} patient={patient} />),
  );
  await button("View original").click();
  await button("Reprocess report").click();
  await expect.element(button("Add drafts")).toBeDisabled();
  await check(/Include LDL/).click();
  await page.getByLabelText("Collected", { exact: true }).first().fill("2026-12-16");
  await check(/I confirm/).click();
  await button("Add drafts").click();
  await expect.element(page.getByText("Select only new results.")).toBeVisible();
  await expect
    .element(page.getByLabelText("Collected", { exact: true }).first())
    .toHaveValue("2026-12-16");
  await button("Remove draft 1").click();
  await button("Add draft row").click();
  await page.getByLabelText("Test as written").last().fill("ALT");
  await page.getByLabelText("Result as written").last().fill("18");
  await page.getByLabelText("Collected", { exact: true }).last().fill("2026-12-17");
  await expect.element(check(/I confirm/)).not.toBeChecked();
  await check(/I confirm/).click();
  await button("Add drafts").click();
  await expect.element(page.getByText("Draft results added")).toBeVisible();
  expect(state.sent.at(-1)).toEqual({
    path: "/api/med/documents/n1/drafts",
    body: {
      patientId: "p1",
      patientVersion: "p-v1",
      sourceVersion: "s1",
      noteVersion: "n-v1",
      confirmed: true,
      labs: [
        {
          ...row,
          testAsWritten: "ALT",
          valueText: "18",
          value: 18,
          unit: "",
          collected: "2026-12-17",
        },
      ],
    },
  });
});

it("blocks cross-patient duplicates and allows an unassigned Radio report with pasted images at phone width", async () => {
  using state = setup(
    true,
    Response.json({
      ...inspection,
      duplicate: { patientId: "hidden-patient", noteId: "hidden-note" },
    }),
    Response.json(inspection),
    Response.json({ patientId: null, noteId: "n2", noteVersion: "v1" }),
  );
  const width = window.innerWidth;
  const height = window.innerHeight;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  await page.viewport(390, 844);
  await using _screen = await render(app(<MedDocumentIntake />));
  await button("Import report").click();
  const input = page.getByLabelText("Paste report text or screenshots");
  await input.fill("Repeated original");
  await button("Inspect report").click();
  await expect.element(page.getByText(/Duplicate original/)).toBeVisible();
  expect(page.getByRole("dialog").element().textContent).not.toContain("hidden-");
  expect(button("Save report").query()).toBeNull();
  await button("Change files").click();
  await input.fill("X-ray report");
  const data = new DataTransfer();
  const canvas = document.createElement("canvas");
  const bytes = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
  data.items.add(new File([bytes!], "page.png", { type: "image/png" }));
  input
    .element()
    .dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
    );
  await expect.element(button("Remove file 1")).toBeVisible();
  await button("Inspect report").click();
  await expect.element(button("Enlarge page")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Review report" }).element();
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  await button("File 2 · Pasted text.txt").click();
  await expect.element(page.getByText("X-ray report", { exact: true })).toBeVisible();
  await button("Radio").click();
  await page.getByLabelText("Report title").fill("Synthetic X-ray");
  await page.getByLabelText("Report date").fill("2026-12-21");
  await page.getByRole("searchbox", { name: "Search name or URN" }).fill("77");
  await button("Choose Example One · URN 77").click();
  await check(/I confirm/).click();
  await button("Change destination").click();
  await button("Leave in Inbox").click();
  await expect.element(button("Save report")).toBeDisabled();
  await check(/I confirm/).click();
  await button("Save report").click();
  await expect.element(page.getByText("Report saved in Inbox")).toBeVisible();
  expect(state.sent.at(-1)).toMatchObject({
    path: "/api/med/documents",
    body: {
      patientId: null,
      patientVersion: null,
      kind: "imaging_report",
      confirmed: true,
      labs: [],
      files: [{ name: "page.png" }, { name: "Pasted text.txt" }],
    },
  });
});

it("paints PDF pages without actionable links or frames and releases the canvas on close", async () => {
  const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Annots [5 0 R] >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 400] >> endobj
5 0 obj << /Type /Annot /Subtype /Link /Rect [0 0 150 60] /A << /S /URI /URI (https://example.invalid) >> >> endobj
trailer << /Root 1 0 R /Size 6 >>
%%EOF`;
  using _state = setup(
    true,
    Response.json({
      ...source,
      files: [{ name: "scan.pdf", mediaType: "application/pdf", dataBase64: btoa(pdf) }],
    }),
  );
  await using _screen = await render(
    app(<MedDocumentSourceButton note={{ ...note, kind: "other" }} patient={patient} />),
  );
  await button("View original").click();
  await expect.element(button("Enlarge page")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Original report" }).element();
  expect(dialog.querySelector("a,iframe,object,embed")).toBeNull();
  await button("Next").click();
  await expect.element(page.getByText("Page 2 of 2")).toBeVisible();
  await expect.element(button("Enlarge page")).toBeVisible();
  const canvas = dialog.querySelector("canvas")!;
  expect(canvas.height).toBeGreaterThan(canvas.width);
  await button("Done").click();
  await expect.element(button("View original")).toBeVisible();
  expect(canvas.width).toBe(0);
});

it("lets a clinician extract text again for an Inbox imaging source without creating lab rows or assigning a patient", async () => {
  using state = setup(
    true,
    Response.json({ ...source, patientId: null }),
    Response.json({ ...inspection, duplicate: { noteId: "n1", patientId: null } }),
  );
  await using _screen = await render(
    app(<MedDocumentSourceButton note={{ ...note, kind: "imaging_report" }} />),
  );
  await button("View original").click();
  await button("Reprocess report").click();
  await expect.element(page.getByText(inspection.extractedText, { exact: true })).toBeVisible();
  expect(button("Add drafts").query()).toBeNull();
  expect(button("Save report").query()).toBeNull();
  expect(state.sent).toEqual([
    { path: "/api/med/documents/n1/source", body: { patientId: null, noteVersion: "n-v1" } },
    { path: "/api/med/documents/inspect", body: { files: source.files } },
  ]);
});
