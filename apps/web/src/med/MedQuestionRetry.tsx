import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { PencilIcon } from "lucide-react";
import { createContext, use, useRef, useState } from "react";
import { recallableComposerPrompt } from "../components/chat/composerPromptHistory";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Textarea } from "../components/ui/textarea";
import type { ComposerHandleRef } from "../composerHandleContext";
import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { ChatMessage } from "../types";
import { medQuery, useMedEnvironmentId, useMedQuery, useThreadPatientState } from "./medData";

interface RetryTarget {
  readonly thread: ScopedThreadRef;
  readonly patient: { readonly id: string; readonly name: string } | null;
  readonly submit: (text: string) => boolean;
}

export const MedQuestionRetryContext = createContext<RetryTarget | null>(null);

export function useMedQuestionRetry(
  thread: ScopedThreadRef,
  composer: ComposerHandleRef,
  enabled: boolean,
): RetryTarget | null {
  const primary = useMedEnvironmentId();
  const state = useThreadPatientState(thread.environmentId, enabled ? thread.threadId : null);
  const available =
    enabled &&
    primary === thread.environmentId &&
    (state.kind === "linked" || state.kind === "none");
  const patient = state.kind === "linked" ? state.patient : null;
  const submit = useStableCallback(
    (key: string, patientId: string | undefined, text: string) =>
      available &&
      patientId === patient?.id &&
      key === scopedThreadKey(thread) &&
      composer.current?.submitReviewedText?.(key, text) === true,
  );
  return available
    ? { thread, patient, submit: (text) => submit(scopedThreadKey(thread), patient?.id, text) }
    : null;
}

export function MedQuestionRetry({
  threadKey,
  source,
  message,
}: {
  readonly threadKey: string;
  readonly source: OrchestrationV2ProjectedTurnItem | undefined;
  readonly message: ChatMessage;
}) {
  const target = use(MedQuestionRetryContext);
  if (
    !target ||
    scopedThreadKey(target.thread) !== threadKey ||
    source?.visibility !== "local" ||
    source.sourceThreadId !== target.thread.threadId ||
    source.item.type !== "user_message" ||
    source.item.threadId !== target.thread.threadId ||
    source.item.messageId !== message.id ||
    source.item.createdBy !== "user" ||
    source.item.inputIntent !== "turn_start" ||
    !["completed", "failed", "interrupted", "cancelled"].includes(source.item.status) ||
    source.item.scheduledTaskId ||
    source.item.senderThreadId ||
    source.item.linkedSender ||
    source.item.workflowScript ||
    source.item.idleCompaction ||
    message.role !== "user"
  )
    return null;
  const prompt = recallableComposerPrompt(message.text);
  if (!prompt || prompt.startsWith("/")) return null;
  return (
    <RetryButton
      key={JSON.stringify([
        threadKey,
        target.patient?.id,
        target.patient?.name,
        source.item.id,
        message.id,
      ])}
      target={target}
      prompt={prompt}
      hasExtras={
        source.item.attachments.length > 0 ||
        !!source.item.context?.records.length ||
        !!message.attachments?.length ||
        !!message.context?.records.length ||
        prompt !== message.text.trim()
      }
    />
  );
}

interface ReviewProps {
  readonly target: RetryTarget;
  readonly prompt: string;
  readonly hasExtras: boolean;
}

function RetryButton(props: ReviewProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Edit and retry"
            onClick={() => setOpen(true)}
          />
        }
        label="Edit and retry"
      >
        <PencilIcon className="size-3" />
      </SharedTooltipTrigger>
      {open && <ReviewQuestion {...props} close={() => setOpen(false)} />}
    </>
  );
}

function ReviewQuestion({
  target,
  prompt,
  hasExtras,
  close,
}: ReviewProps & { readonly close: () => void }) {
  const [text, setText] = useState(prompt);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState(false);
  const { thread, patient } = target;
  const [identity] = useState(() =>
    medQuery("retry-identity", (client) =>
      client.patients.identity({ headers: {}, params: { threadId: thread.threadId } }),
    ),
  );
  const query = useMedQuery(identity);
  const current = query.data;
  const busy = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(thread)),
  );
  const matches = (link: typeof current) =>
    link !== null &&
    !link.conflicted &&
    link.patient?.id === patient?.id &&
    link.patient?.name === patient?.name &&
    link.reservedPatientId === (patient?.id ?? null) &&
    (patient ? !!link.threadVersion : link.threadVersion === null);
  const valid = query.isSuccess && !query.isPending && matches(current);
  const [reviewedVersion, setReviewedVersion] = useState<string | null | undefined>(undefined);
  if (valid && current && reviewedVersion === undefined) setReviewedVersion(current.threadVersion);
  const stale = !valid || current?.threadVersion !== reviewedVersion;
  const command =
    text.trimStart().startsWith("/") || collectComposerContextReferences(text).length > 0;
  const editor = useRef<HTMLTextAreaElement>(null);
  const [checking, setChecking] = useState(false);
  const blocked = checking || stale || busy || !text.trim() || command || (hasExtras && !confirmed);
  const send = async () => {
    if (blocked) return;
    setChecking(true);
    // A different client may have changed the link since the review opened.
    appAtomRegistry.refresh(identity);
    const fresh = await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, identity, { suspendOnWaiting: true }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
    // Closing the review or changing routes unmounts the original editor.
    if (!editor.current) return;
    setChecking(false);
    if (!matches(fresh) || fresh?.threadVersion !== reviewedVersion || !target.submit(text)) {
      setError(true);
      return;
    }
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Edit and retry</DialogTitle>
          <DialogDescription>
            {patient ? patient.name : "General chat"} · Send another question in this chat using the
            current model. The original question and answer stay in history.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            ref={editor}
            readOnly={checking}
            aria-label="Question"
            rows={4}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {hasExtras && (
            <label className="mt-3 flex items-start gap-2 text-sm">
              <Checkbox
                disabled={checking}
                aria-label="Send text only"
                checked={confirmed}
                onCheckedChange={setConfirmed}
              />
              Send text only. Previous attachments and context stay in history. To attach files,
              cancel and use the composer.
            </label>
          )}
          {query.isPending || checking ? (
            <p role="status">Checking patient identity…</p>
          ) : stale ? (
            <p role="alert">Unable to confirm this chat's patient. Close and check the link.</p>
          ) : busy ? (
            <p role="alert">Finish your unsent draft first. It has not been changed.</p>
          ) : command ? (
            <p role="alert">Use plain text without commands or context references.</p>
          ) : error ? (
            <p role="alert">Check the composer and provider before trying again.</p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button disabled={blocked} onClick={() => void send()}>
            Send as new message
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
