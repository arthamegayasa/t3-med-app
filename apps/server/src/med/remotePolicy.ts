/**
 * A browser paired by Med receives the upstream orchestration scopes for chat and HTTP.
 * Those scopes also power unrelated host features. Only these RPCs are clinical operations.
 * Keep this list closed when an upstream release adds methods or new command fields.
 */
import { ORCHESTRATION_V2_WS_METHODS as O } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { MED_REMOTE_SUBJECT } from "@t3tools/contracts/med";
import * as Effect from "effect/Effect";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";

const pairedMethods = new Set<string>([
  O.searchThreads,
  O.searchThread,
  O.searchThreadStream,
  O.getArchivedShellSnapshot,
  O.getThreadFamily,
  O.getThreadTitles,
  O.getThreadLinkMetadata,
  O.getOlderSettledThreads,
  O.getThreadProjection,
  O.getTurnItem,
  O.subscribeShell,
  O.subscribeThread,
  O.subscribePromptSuggestion,
  WS_METHODS.serverGetConfig,
  WS_METHODS.serverProbe,
  WS_METHODS.serverGetSettings,
  WS_METHODS.serverGetProviderRuntimeModeLimits,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.serverReportClientActivity,
  WS_METHODS.assetsPersistChatAttachments,
  WS_METHODS.attachmentsCreateUploadUrl,
]);

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).every((key) => value[key] === undefined || fields.includes(key));
const common = ["type", "commandId", "threadId"];
const plainMessage = (value: Record<string, unknown>) =>
  typeof value.text === "string" &&
  Array.isArray(value.attachments) &&
  (value.context === undefined ||
    (record(value.context) &&
      value.context.guest === undefined &&
      Array.isArray(value.context.records) &&
      value.context.records.length === 0));
const supervised = (value: Record<string, unknown>) => value.runtimeMode === "approval-required";

const deliveryModes = new Set<unknown>([
  "start_immediately",
  "steer_active",
  "restart_active",
  "queue_after_active",
]);
const clinicalCommand = (command: Record<string, unknown>): boolean => {
  switch (command.type) {
    case "thread.create":
      return (
        supervised(command) &&
        command.branch === null &&
        command.worktreePath === null &&
        only(command, [
          ...common,
          "createdBy",
          "creationSource",
          "projectId",
          "title",
          "titleRenamed",
          "modelSelection",
          "runtimeMode",
          "interactionMode",
          "branch",
          "worktreePath",
          "group",
        ])
      );
    case "thread.visit":
      return only(command, [...common, "visitedAt", "opened", "searchQuery"]);
    case "thread.mark-unread":
    case "thread.archive":
    case "thread.unarchive":
      return only(command, common);
    case "thread.metadata.update":
      return typeof command.title === "string" && only(command, [...common, "title"]);
    case "thread.model-selection.set":
      return only(command, [...common, "modelSelection"]);
    case "thread.interaction-mode.set":
      return only(command, [...common, "interactionMode"]);
    case "message.dispatch":
      return (
        plainMessage(command) &&
        command.createdBy === "user" &&
        only(command, [
          ...common,
          "createdBy",
          "creationSource",
          "messageId",
          "text",
          "attachments",
          "context",
          "titleSeed",
          "modelSelection",
          "dispatchMode",
          "deliveryIntent",
          "explicitQueue",
          "freshContext",
        ]) &&
        record(command.dispatchMode) &&
        deliveryModes.has(command.dispatchMode.type)
      );
    case "run.interrupt":
      return only(command, [...common, "runId", "reason"]);
    case "queued-run.cancel":
      return only(command, [...common, "runId"]);
    default:
      return false;
  }
};

export function allowsPairedRpc(method: string, payload: unknown): boolean {
  if (pairedMethods.has(method)) return true;
  if (!record(payload)) return false;
  if (method === WS_METHODS.assetsCreateUrl) {
    const resource = payload.resource;
    return (
      record(resource) &&
      resource._tag === "attachment" &&
      resource.renderIntent === undefined &&
      resource.mcpAppDocumentId === undefined
    );
  }
  if (method === O.dispatchCommand) return clinicalCommand(payload);
  if (method !== O.launchThread) return false;
  const strategy = payload.workspaceStrategy;
  return (
    supervised(payload) &&
    payload.reuseExistingThread !== true &&
    record(strategy) &&
    strategy.type === "root" &&
    only(strategy, ["type"]) &&
    (payload.initialMessage === undefined ||
      (record(payload.initialMessage) && plainMessage(payload.initialMessage))) &&
    only(payload, [
      "commandId",
      "creationSource",
      "threadId",
      "reuseExistingThread",
      "projectId",
      "title",
      "generateTitle",
      "modelSelection",
      "runtimeMode",
      "interactionMode",
      "workspaceStrategy",
      "group",
      "initialMessage",
    ])
  );
}

// Apply inside the startup queue, so its worker carries the same ceiling as the caller.
// The orchestrator rechecks under the command lock against the actual target thread.
export const limitPairedDispatch =
  (subject: string) =>
  <A, E, R>(action: Effect.Effect<A, E, R>) =>
    subject === MED_REMOTE_SUBJECT
      ? Effect.provideService(action, DispatchModeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        })
      : action;
