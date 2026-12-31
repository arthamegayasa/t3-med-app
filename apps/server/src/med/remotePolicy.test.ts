import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS as O } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { MED_REMOTE_SUBJECT } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { allowsPairedRpc, limitPairedDispatch } from "./remotePolicy.ts";

const common = { commandId: CommandId.make("command-1"), threadId: ThreadId.make("thread-1") };
const message = {
  ...common,
  type: "message.dispatch" as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
  messageId: MessageId.make("message-1"),
  text: "Summarise the selected draft.",
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
};

it.effect(
  "applies the medical pairing boundary to real RPC dispatch without reducing the local desktop's rights",
  () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof O.dispatchCommand
          > => tag !== O.dispatchCommand,
        ),
      );
      const received: string[] = [];
      const handler = group.toLayerHandler(O.dispatchCommand, (command) =>
        Effect.sync(() => {
          received.push(command.type);
          return { sequence: 1 };
        }),
      );
      const client = (subject: string) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer(
                [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                undefined,
                subject,
              ),
            ),
          ),
        );
      const paired = (yield* client(MED_REMOTE_SUBJECT))[O.dispatchCommand];
      const local = (yield* client("desktop-bootstrap"))[O.dispatchCommand];
      const setMode = {
        ...common,
        type: "thread.runtime-mode.set" as const,
        runtimeMode: "full-access" as const,
      };
      yield* paired(message);
      yield* paired({ ...common, type: "thread.metadata.update", title: "Return visit" });
      yield* paired({ ...common, type: "thread.archive" });
      yield* local(setMode);
      for (const denied of [
        setMode,
        { ...common, type: "thread.delete" as const },
        {
          ...common,
          type: "thread.metadata.update" as const,
          worktreePath: "/local",
          title: "Return visit",
        },
        { ...message, senderThreadId: ThreadId.make("another") },
        { ...message, dispatchMode: { type: "defer_start" as const } },
      ]) {
        expect(yield* paired(denied).pipe(Effect.flip)).toMatchObject({
          requiredScope: AuthAccessWriteScope,
        });
      }
      expect(received).toEqual([
        "message.dispatch",
        "thread.metadata.update",
        "thread.archive",
        "thread.runtime-mode.set",
      ]);
    }).pipe(Effect.scoped),
);

it("allows only fresh supervised launches in the clinical workspace and declines new unclassified capabilities", () => {
  const launch = {
    runtimeMode: "approval-required",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Synthetic case", attachments: [] },
  };
  expect(allowsPairedRpc(O.launchThread, launch)).toBe(true);
  for (const runtimeMode of ["read-only", "auto-accept-edits", "auto", "full-access", undefined])
    expect(allowsPairedRpc(O.launchThread, { ...launch, runtimeMode })).toBe(false);
  for (const patch of [
    { reuseExistingThread: true },
    { workspaceStrategy: { type: "existing_worktree" } },
    { workspaceStrategy: { type: "worktree" } },
    { workspaceStrategy: { type: "root", branch: "main" } },
    { initialMessage: { context: { records: [{}] } } },
  ])
    expect(allowsPairedRpc(O.launchThread, { ...launch, ...patch })).toBe(false);
  for (const method of [
    WS_METHODS.deviceAction,
    WS_METHODS.secretsAnswerRequest,
    WS_METHODS.threadHandoffStart,
    WS_METHODS.serverPrepareTriage,
    WS_METHODS.mcpAppsCallTool,
    WS_METHODS.projectsMutate,
    WS_METHODS.agentFeedbackAnswerRequest,
    WS_METHODS.agentSessionsImport,
    WS_METHODS.scheduledTasksListWebhookDeliveries,
    O.subscribeCommandOutput,
    "unreviewed.rpc",
  ])
    expect(allowsPairedRpc(method, {}), method).toBe(false);
  for (const method of [
    O.subscribeShell,
    O.getThreadProjection,
    O.searchThreads,
    WS_METHODS.attachmentsCreateUploadUrl,
    WS_METHODS.serverGetConfig,
  ])
    expect(allowsPairedRpc(method, {}), method).toBe(true);
  expect(allowsPairedRpc(WS_METHODS.assetsCreateUrl, { resource: { _tag: "attachment" } })).toBe(
    true,
  );
  for (const resource of [
    { _tag: "attachment", renderIntent: "mcp-app" },
    { _tag: "project-favicon" },
    { _tag: "workspace-file" },
    { _tag: "media-file" },
  ])
    expect(allowsPairedRpc(WS_METHODS.assetsCreateUrl, { resource })).toBe(false);
});

it.effect(
  "limits a queued paired turn at the orchestrator's locked mode check, including after a mode change",
  () =>
    Effect.gen(function* () {
      const run = Effect.service(DispatchModeLimit);
      const limit = yield* run.pipe(limitPairedDispatch(MED_REMOTE_SUBJECT));
      expect(limit).toEqual({ runtimeMode: "approval-required", interactionMode: "default" });
      if (limit === undefined) return;
      expect(
        exceededDispatchModeLimit(limit, {
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      ).toBe("runtime");
      expect(
        exceededDispatchModeLimit(limit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
      ).toBeUndefined();
      expect(yield* run.pipe(limitPairedDispatch("desktop-bootstrap"))).toBeUndefined();
    }),
);
