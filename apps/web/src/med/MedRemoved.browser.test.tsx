import "~/index.css";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MedRemovedList } from "@t3tools/contracts/med";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import { MedRemoved } from "./MedRemoved";

function removed(patient: string): MedRemovedList {
  const removedAt = "2026-01-01T00:00:00Z";
  return {
    labs: Array.from({ length: 51 }, (_, i) => ({
      id: patient + "-lab-" + i,
      reviewVersion: "lab-v" + i,
      noteId: "test",
      removedAt,
      testName: patient + " assay " + i,
      testAsWritten: "Test",
      value: 20,
      valueText: "20",
      unit: "mg/dL",
      referenceRange: "",
      flag: null,
      collected: "2025-03-04",
      lab: "Local",
      drawRef: "Tube-" + i,
    })),
    plans: Array.from({ length: 9_951 }, (_, i) => ({
      id: patient + "-plan-" + i,
      reviewVersion: "plan-v" + i,
      noteId: "test",
      removedAt,
      title: patient + " repeat " + i,
      due: "2026-03-10",
    })),
  };
}

function setup(writes: unknown[], readOnly = false) {
  const primary = EnvironmentId.make("primary");
  const cleanup = new DisposableStack();
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "synthetic",
    },
    scopes: readOnly ? ["orchestration:read"] : ["orchestration:read", "orchestration:operate"],
  };
  const restored = new Set<string>();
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
    if (request.method === "PUT") {
      writes.push([path, await request.json()]);
      restored.add(path);
      return Response.json({
        removed: false,
        updatedAt: "2026-03-01T00:00:00Z",
        reviewVersion: "after",
      });
    }
    for (const id of ["alpha", "beta"]) {
      if (path === "/api/med/patients/" + id + "/removed") {
        const rows = removed(id);
        return Response.json({
          labs: rows.labs.filter((row) => !restored.has("/api/med/labs/" + row.id + "/removed")),
          plans: rows.plans.filter((row) => !restored.has("/api/med/plans/" + row.id + "/removed")),
        });
      }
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

function panel(patientId: string) {
  return (
    <AppAtomRegistryProvider>
      <div className="w-[280px]">
        <MedRemoved patientId={patientId} />
      </div>
    </AppAtomRegistryProvider>
  );
}

it("pages removed labs and plans together and restores only the displayed versions", async () => {
  const writes: unknown[] = [];
  using _cleanup = setup(writes);
  await using screen = await render(panel("alpha"));
  const open = screen.getByRole("button", { name: /^Removed/ });
  await expect.element(open).toHaveTextContent("Removed10002");
  const list = screen.getByRole("list", { name: "Removed" });
  expect(list.query()).toBeNull();
  await open.click();
  await expect.element(list).toBeVisible();
  expect(list.element().childElementCount).toBe(50);
  const next = screen.getByRole("button", { name: "Next page of removed entries" }).first();
  (next.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}{Tab}");
  const lab = screen.getByRole("button", { name: /Restore alpha assay 50 .*Tube-50/ });
  await expect.element(lab).toHaveFocus();
  await lab.click();
  await expect.element(open).toHaveTextContent("Removed10001");
  await screen.getByRole("button", { name: "Last page of removed entries" }).first().click();
  expect(list.element().childElementCount).toBe(1);
  await screen.getByRole("button", { name: /Restore Plan: alpha repeat 9950,/ }).click();
  await expect.element(open).toHaveTextContent("Removed10000");
  expect(list.element().childElementCount).toBe(50);
  expect(writes).toEqual([
    ["/api/med/labs/alpha-lab-50/removed", { removed: false, reviewVersion: "lab-v50" }],
    ["/api/med/plans/alpha-plan-9950/removed", { removed: false, reviewVersion: "plan-v9950" }],
  ]);
  expect(list.element().scrollWidth).toBeLessThanOrEqual(list.element().clientWidth + 1);
  await screen.rerender(panel("beta"));
  await expect.element(open).toHaveAttribute("aria-expanded", "false");
  await open.click();
  await expect.element(list.getByText(/beta assay 0 /)).toBeVisible();
  expect(list.element().textContent).not.toContain("alpha");
});

it("allows browsing removed entries without restore controls in a read-only session", async () => {
  using _cleanup = setup([], true);
  await using screen = await render(panel("alpha"));
  await screen.getByRole("button", { name: /^Removed/ }).click();
  await screen.getByRole("button", { name: "Last page of removed entries" }).first().click();
  const list = screen.getByRole("list", { name: "Removed" });
  await expect.element(list.getByText(/alpha repeat 9950,/)).toBeVisible();
  expect(list.getByRole("button").query()).toBeNull();
});
