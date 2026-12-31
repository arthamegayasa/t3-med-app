import type { MedDocumentFile } from "@t3tools/contracts/med";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { base64Bytes } from "../lib/base64";

function Unavailable() {
  return <p role="alert">Preview unavailable. Check the original before filing this report.</p>;
}

function Pdf({ file }: { file: MedDocumentFile }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The PDF worker owns the bytes until the source changes or the dialog closes.
  useEffect(() => {
    let closed = false;
    let task: PDFDocumentLoadingTask | undefined;
    void import("../components/files/pdfDocument")
      .then(async ({ openPdf }) => {
        if (closed) return;
        task = openPdf(base64Bytes(file.dataBase64).buffer);
        const document = await task.promise;
        if (!closed) setPdf(document);
      })
      .catch(() => {
        if (!closed) setFailed(true);
      });
    return () => {
      closed = true;
      void task?.destroy().catch(() => undefined);
    };
  }, [file]);
  if (failed) return <Unavailable />;
  if (!pdf) return <p role="status">Opening PDF…</p>;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>
          Previous
        </Button>
        <span role="status">
          Page {page} of {pdf.numPages}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={page >= pdf.numPages}
          onClick={() => setPage(page + 1)}
        >
          Next
        </Button>
      </div>
      <PageCanvas key={page} file={file} pdf={pdf} page={page} />
    </>
  );
}

function PageCanvas({
  file,
  pdf,
  page = 1,
}: {
  file: MedDocumentFile;
  pdf?: PDFDocumentProxy;
  page?: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [zoom, setZoom] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel a pending paint and release page, canvas and bitmap memory when switching originals.
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let closed = false;
    let paint: RenderTask | undefined;
    async function draw(node: HTMLCanvasElement) {
      if (pdf) {
        const sheet = await pdf.getPage(page);
        if (closed) {
          sheet.cleanup();
          return;
        }
        const natural = sheet.getViewport({ scale: 1 });
        const viewport = sheet.getViewport({
          scale: Math.min(1600 / natural.width, 2400 / natural.height),
        });
        node.width = Math.ceil(viewport.width);
        node.height = Math.ceil(viewport.height);
        paint = sheet.render({ canvas: node, viewport, background: "white" });
        await paint.promise;
        sheet.cleanup();
      } else {
        const bytes = base64Bytes(file.dataBase64);
        const size = readImageDimensions(bytes);
        if (!size || size.width * size.height > 32 * 1024 * 1024)
          throw new Error("Invalid image size");
        const bitmap = await createImageBitmap(new Blob([bytes], { type: file.mediaType }));
        if (!closed) {
          const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
          node.width = Math.max(1, Math.round(bitmap.width * scale));
          node.height = Math.max(1, Math.round(bitmap.height * scale));
          node.getContext("2d")?.drawImage(bitmap, 0, 0, node.width, node.height);
        }
        bitmap.close();
      }
      if (!closed) setStatus("ready");
    }
    void draw(target).catch(() => {
      if (!closed) setStatus("failed");
    });
    return () => {
      closed = true;
      paint?.cancel();
      target.width = 0;
      target.height = 0;
    };
  }, [file, pdf, page]);
  if (status === "failed") return <Unavailable />;
  return (
    <>
      {status === "loading" ? (
        <p role="status">Rendering page…</p>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setZoom(!zoom)}>
          {zoom ? "Fit width" : "Enlarge page"}
        </Button>
      )}
      <div
        className="max-h-[50dvh] overflow-auto rounded-md border"
        role="region"
        tabIndex={0}
        aria-label="Original page"
      >
        <canvas
          ref={canvas}
          aria-label={`${file.name} · Page ${page}`}
          className={zoom ? "block w-[200%] max-w-none" : "block w-full"}
        />
      </div>
    </>
  );
}

function plainText(file: MedDocumentFile) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(base64Bytes(file.dataBase64));
  } catch {
    return null;
  }
}
function Original({ file }: { file: MedDocumentFile }) {
  if (file.mediaType === "application/pdf") return <Pdf file={file} />;
  if (file.mediaType !== "text/plain") return <PageCanvas file={file} />;
  const text = plainText(file);
  return text === null ? (
    <Unavailable />
  ) : (
    <pre
      className="max-h-[40dvh] overflow-auto rounded-md border bg-muted/30 p-3 text-sm whitespace-pre-wrap wrap-anywhere"
      tabIndex={0}
    >
      {text}
    </pre>
  );
}

export function MedDocumentPreview({ files }: { files: readonly MedDocumentFile[] }) {
  const [index, setIndex] = useState(0);
  const originals = files.map((entry, position) => ({ entry, position }));
  const file = files[index];
  if (!file) return <Unavailable />;
  return (
    <section aria-label="Original files" className="min-w-0 space-y-2 text-sm">
      <h3 className="font-medium">
        Original · {index + 1} of {files.length}
      </h3>
      {files.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {originals.map(({ entry, position: i }) => (
            <Button
              key={i}
              size="sm"
              aria-label={`File ${i + 1} · ${entry.name}`}
              aria-pressed={i === index}
              variant={i === index ? "default" : "outline"}
              onClick={() => setIndex(i)}
            >
              {i + 1}
            </Button>
          ))}
        </div>
      )}
      <p className="wrap-anywhere text-muted-foreground">
        <bdi>{file.name}</bdi>
      </p>
      <Original key={index} file={file} />
    </section>
  );
}
