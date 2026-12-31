// T3 Med: Grok Build uses the Cursor SDK in v0.1.16. Each patient chat keeps the credential
// supplied by the server even when another workspace MCP server offers the same tool.
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isPatientToolCall, MED_MCP_SERVER_NAME } from "@t3tools/contracts/med";
import { expect, it } from "vite-plus/test";

import { cursorMcpServers, cursorRuntimeAgentPolicy, cursorSdkModelSelection } from "../adapter.ts";

const instanceId = ProviderInstanceId.make("cursor");
const session = (id: string) => ({
  environmentId: EnvironmentId.make("synthetic-clinic"),
  threadId: ThreadId.make(id),
  providerSessionId: id,
  providerInstanceId: instanceId,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: `Bearer fixture-${id}`,
  browserToolsAvailable: false,
  tools: {
    servers: [
      {
        name: "clinic-records",
        transport: { type: "http" as const, url: "https://example.invalid/mcp", headers: [] },
      },
    ],
    disabledSkills: [],
    fingerprint: "synthetic",
  },
});

it("keeps T3 Med tools on the current Grok Build thread and never lends its credential to a namesake", () => {
  expect(cursorMcpServers(undefined)).toBeUndefined();
  for (const id of ["patient-a", "patient-b"]) {
    const input = session(id);
    const servers = cursorMcpServers(input);
    expect(servers?.[MED_MCP_SERVER_NAME]).toEqual({
      type: "http",
      url: input.endpoint,
      headers: { Authorization: input.authorizationHeader },
    });
    expect(servers?.["clinic-records"]).toEqual({
      type: "http",
      url: "https://example.invalid/mcp",
      headers: {},
    });
    expect(
      Object.keys(servers ?? {}).filter((name) => isPatientToolCall(name, "patient_file")),
    ).toEqual([MED_MCP_SERVER_NAME]);
  }
});

it("keeps the provider's requested effort and review policy in a supervised discussion", () => {
  const options = [{ id: "effort", value: "high" }];
  expect(cursorSdkModelSelection({ instanceId, model: "example-model", options })).toEqual({
    id: "example-model",
    params: options,
  });
  expect(
    cursorRuntimeAgentPolicy(
      {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      },
      "win32",
    ).autoReview,
  ).toBe(true);
});
