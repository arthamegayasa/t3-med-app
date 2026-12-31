import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MED_DOCUMENT_MAX_FILES,
  MED_DOCUMENT_MEDIA_TYPES,
  type MedDocumentDrafts,
  type MedDocumentFile,
  type MedDocumentImport,
  type MedDocumentInspection,
  type MedDocumentSource,
  type MedNote,
} from "@t3tools/contracts/med";
import { FilePlus2Icon, FilesIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { useEnvironmentSessionId } from "../state/session";
import { cn, randomUUID } from "../lib/utils";
import { toastManager } from "../components/ui/toast";
import { refreshMedData, useMedEnvironmentId, useMedMayChange } from "./medData";
import { documentFiles, fileLimit } from "./medDocument";
import { requestDocument } from "./medDocumentClient";
import { MedDocumentPreview } from "./MedDocumentPreview";
import { MedDocumentReview, type ReportPatient } from "./MedDocumentReview";

type Note = Pick<MedNote, "id" | "reviewVersion" | "title" | "date" | "kind" | "hasDocument">;
interface Context {
  readonly patient?: ReportPatient | null;
  readonly current?: boolean;
}
export function MedDocumentIntake({ patient = null, current = true }: Context) {
  const environmentId = useMedEnvironmentId();
  const mayChange = useMedMayChange();
  const sessionId = useEnvironmentSessionId(environmentId);
  if (!environmentId || !mayChange) return null;
  return (
    <ReportButton
      key={JSON.stringify([
        environmentId,
        sessionId,
        patient?.id,
        patient?.reviewVersion,
        patient?.status,
      ])}
      environmentId={environmentId}
      patient={patient}
      current={current}
      note={null}
      mayChange
    />
  );
}
export function MedDocumentSourceButton({
  patient = null,
  note,
  current = true,
}: Context & { readonly note: Note }) {
  const environmentId = useMedEnvironmentId();
  const mayChange = useMedMayChange();
  const sessionId = useEnvironmentSessionId(environmentId);
  if (!environmentId || !note.reviewVersion || !note.hasDocument) return null;
  return (
    <ReportButton
      key={JSON.stringify([
        environmentId,
        sessionId,
        patient?.id,
        patient?.status,
        note.kind,
        patient?.reviewVersion,
        note.id,
        note.reviewVersion,
        mayChange,
      ])}
      environmentId={environmentId}
      patient={patient}
      current={current}
      note={note}
      mayChange={mayChange}
    />
  );
}
interface ReportContext {
  readonly environmentId: EnvironmentId;
  readonly patient: ReportPatient | null;
  readonly note: Note | null;
  readonly current: boolean;
  readonly mayChange: boolean;
}
function ReportButton(props: ReportContext) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return (
    <>
      <Button
        variant="outline"
        size="sm-touch"
        disabled={!props.current}
        onClick={() => setOpen(true)}
      >
        {props.note ? (
          <>
            <FilesIcon aria-hidden />
            View original
          </>
        ) : (
          <>
            <FilePlus2Icon aria-hidden />
            Import report
          </>
        )}
      </Button>
      {open && (
        <ReportDialog
          key={attempt}
          {...props}
          retry={() => setAttempt(attempt + 1)}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ReportDialog({
  environmentId,
  patient,
  note,
  current,
  mayChange,
  close,
  retry,
}: ReportContext & { close: () => void; retry: () => void }) {
  const [pages, setPages] = useState<readonly { id: string; file: File }[]>([]);
  const [text, setText] = useState("");
  const [source, setSource] = useState<MedDocumentSource | null>(null);
  const [review, setReview] = useState<{
    files: readonly MedDocumentFile[];
    inspection: MedDocumentInspection;
  } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<"source" | "inspect" | "save" | null>(note ? "source" : null);
  const active = useRef<AbortController | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const patientId = patient?.id ?? null;
  const noteId = note?.id;
  const noteVersion = note?.reviewVersion;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An original is fetched only while its versioned note is open. Closing also cancels outstanding transfers.
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    if (noteId && noteVersion) {
      void requestDocument(environmentId, controller.signal, "source", (api) =>
        api.source({ headers: {}, params: { noteId }, payload: { patientId, noteVersion } }),
      )
        .then((value) => {
          if (controller.signal.aborted) return;
          if (
            value.patientId !== patientId ||
            value.noteId !== noteId ||
            value.noteVersion !== noteVersion ||
            !value.files.length
          )
            setProblem("The report changed. Close and reopen it.");
          else setSource(value);
          setBusy(null);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setProblem(error instanceof Error ? error.message : "Could not load the original.");
          setBusy(null);
        });
    }
    return () => controller.abort();
  }, [environmentId, noteId, noteVersion, patientId]);

  function changeStep(next: typeof review) {
    // Start each step at its heading, even after scrolling to the last action.
    popup.current?.scrollTo(0, 0);
    setReview(next);
  }
  function addFiles(files: readonly File[]) {
    if (pages.length + files.length > MED_DOCUMENT_MAX_FILES) {
      setProblem(fileLimit);
      return;
    }
    setProblem(null);
    setPages([...pages, ...files.map((file) => ({ file, id: randomUUID() }))]);
  }
  async function inspect() {
    const signal = active.current?.signal;
    if (!signal || busy || !current || !mayChange || (note && !source)) return;
    setProblem(null);
    setBusy("inspect");
    try {
      const files =
        source?.files ??
        (await documentFiles(
          pages.map((entry) => entry.file),
          text,
        ));
      const inspection = await requestDocument(environmentId, signal, "inspect", (api) =>
        api.inspect({ headers: {}, payload: { files } }),
      );
      if (signal.aborted) return;
      if (
        source &&
        (inspection.sourceVersion !== source.sourceVersion ||
          (inspection.duplicate &&
            (inspection.duplicate.noteId !== source.noteId ||
              inspection.duplicate.patientId !== source.patientId)))
      ) {
        setProblem("The original changed. Close and reopen the report.");
      } else changeStep({ files, inspection });
    } catch (error) {
      if (!signal.aborted)
        setProblem(error instanceof Error ? error.message : "Could not inspect the report.");
    }
    if (!signal.aborted) setBusy(null);
  }
  async function save(payload: MedDocumentImport | MedDocumentDrafts) {
    const signal = active.current?.signal;
    if (!signal || busy || !current || !mayChange || !review) return;
    setBusy("save");
    setProblem(null);
    try {
      const saved = await requestDocument(environmentId, signal, "save", (api) => {
        if ("files" in payload) return api.importReport({ headers: {}, payload });
        if (!noteId) throw new Error("Reopen the original report.");
        return api.addDrafts({ headers: {}, params: { noteId }, payload });
      });
      if (signal.aborted) return;
      if (saved.patientId !== payload.patientId || (note && saved.noteId !== note.id)) {
        setProblem("Save could not be confirmed. Refresh and check the record.");
      } else {
        toastManager.add({
          type: "success",
          title: note
            ? "Draft results added"
            : saved.patientId
              ? "Report saved"
              : "Report saved in Inbox",
        });
        close();
      }
    } catch (error) {
      if (!signal.aborted)
        setProblem(error instanceof Error ? error.message : "Check the record before retrying.");
    }
    if (!signal.aborted) setBusy(null);
    refreshMedData();
  }
  const canReprocess =
    !!note && mayChange && (!patient || (!!patient.reviewVersion && patient.status !== "archived"));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy !== "save") close();
      }}
    >
      <DialogPopup
        ref={popup}
        className={cn(
          review ? "sm:max-w-5xl" : "sm:max-w-2xl",
          // Focus can scroll an overflow-hidden wrapper as well as its viewport,
          // moving the sticky original under the header in two-column review.
          review && "lg:[&>div:has(>[data-slot=scroll-area-viewport])]:overflow-clip",
          // Let short, single-column dialogs scroll as a whole so the actions
          // cannot obscure the original. Two-column review needs its sticky source.
          "max-lg:[@media(max-height:32rem)]:block max-lg:[@media(max-height:32rem)]:overflow-y-auto",
          "max-lg:[@media(max-height:32rem)]:[&>div]:h-auto",
          // Let wheel and touch input over the report reach the scrolling dialog.
          "max-lg:[@media(max-height:32rem)]:[&>div>[data-slot=scroll-area-viewport]]:overscroll-y-auto",
        )}
        showCloseButton={busy !== "save"}
      >
        <DialogHeader>
          <DialogTitle>
            {note
              ? review
                ? note.kind === "lab_sheet"
                  ? "Review new drafts"
                  : "Extracted text"
                : "Original report"
              : review
                ? "Review report"
                : "Import report"}
          </DialogTitle>
          <DialogDescription>
            {note ? (
              <span className="line-clamp-2 wrap-anywhere">
                {note.title} · {note.date}
              </span>
            ) : (
              "Keep all pages of one report together. Inspection does not save or verify results."
            )}
          </DialogDescription>
        </DialogHeader>
        {review ? (
          <MedDocumentReview
            {...review}
            patient={patient}
            existing={
              source
                ? {
                    kind:
                      note?.kind === "lab_sheet" || note?.kind === "imaging_report"
                        ? note.kind
                        : "other",
                    noteVersion: source.noteVersion,
                  }
                : null
            }
            busy={!!busy || !current}
            problem={problem}
            save={(payload) => void save(payload)}
            back={() => {
              setProblem(null);
              changeStep(null);
            }}
          />
        ) : (
          <>
            <DialogPanel inert={!!busy}>
              {note ? (
                source ? (
                  <MedDocumentPreview files={source.files} />
                ) : null
              ) : (
                <>
                  <div className="space-y-2 text-sm">
                    <label className="block font-medium">
                      PDF, PNG, JPEG or plain text
                      <Input
                        type="file"
                        nativeInput
                        multiple
                        accept={MED_DOCUMENT_MEDIA_TYPES.join(",")}
                        onChange={(e) => {
                          addFiles(Array.from(e.target.files ?? []));
                          e.target.value = "";
                        }}
                      />
                    </label>
                    <p className="text-muted-foreground">
                      {fileLimit} Pasted text counts as one file.
                    </p>
                    <ol className="divide-y" aria-label="Selected files">
                      {pages.map(({ file: page, id }, index) => (
                        <li key={id} className="flex min-h-11 items-center gap-2">
                          <span className="min-w-0 flex-1 wrap-anywhere">
                            {index + 1}. <bdi>{page.name}</bdi>
                          </span>
                          <Button
                            variant="ghost"
                            size="sm-touch"
                            aria-label={`Remove file ${index + 1}`}
                            onClick={() => {
                              setProblem(null);
                              setPages(pages.filter((_, i) => i !== index));
                            }}
                          >
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ol>
                  </div>
                  <label className="block text-sm font-medium">
                    Paste report text or screenshots
                    <Textarea
                      rows={4}
                      aria-label="Paste report text or screenshots"
                      spellCheck={false}
                      autoComplete="off"
                      value={text}
                      onChange={(e) => {
                        setProblem(null);
                        setText(e.target.value);
                      }}
                      onPaste={(e) => {
                        if (e.clipboardData.files.length) {
                          e.preventDefault();
                          addFiles(Array.from(e.clipboardData.files));
                        }
                      }}
                    />
                  </label>
                </>
              )}
              {problem && (
                <p role="alert" className="text-sm text-error-foreground">
                  {problem}
                </p>
              )}
            </DialogPanel>
            {busy && (
              <p role="status" className="px-6 pb-3 text-sm">
                {busy === "source" ? "Loading original…" : "Inspecting on the local server…"}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                {note ? "Done" : "Cancel"}
              </Button>
              {note && !source && !busy ? (
                <Button disabled={!current} onClick={retry}>
                  Retry
                </Button>
              ) : !note || canReprocess ? (
                <Button
                  disabled={!!busy || !current || (!note && !pages.length && !text.trim())}
                  onClick={() => void inspect()}
                >
                  {note ? "Reprocess report" : "Inspect report"}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
