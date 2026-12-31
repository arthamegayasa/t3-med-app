import { MED_DOCUMENT_MAX_TEXT, type MedDocumentFile } from "@t3tools/contracts/med";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

type BinaryType = Exclude<MedDocumentFile["mediaType"], "text/plain">;

export function isDocumentText(text: string) {
  return (
    !text.trimStart().startsWith("%PDF-") && !/\p{Cc}/u.test(text.replaceAll(/[\t\r\n]/gu, ""))
  );
}

function jpegSize(bytes: Buffer) {
  if (
    bytes.length < 4 ||
    bytes.readUInt16BE() !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return;
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 11) return;
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    if (marker < 0xe0 && marker !== 0xdb && marker !== 0xc4 && marker !== 0xdd) return;
    offset += length;
  }
}

function pngSize(bytes: Buffer) {
  if (
    bytes.length < 57 ||
    bytes.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
    bytes.toString("hex", bytes.length - 12) !== "0000000049454e44ae426082"
  )
    return;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function binaryIssue(type: BinaryType, input: Uint8Array) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (type === "application/pdf") {
    return /^%PDF-\d\.\d/u.test(bytes.toString("latin1", 0, 8)) &&
      bytes.subarray(-1024).includes("%%EOF")
      ? null
      : "Invalid PDF format.";
  }
  const size = type === "image/png" ? pngSize(bytes) : jpegSize(bytes);
  if (!size?.width || !size.height) return "Invalid or unsupported image format.";
  if (Math.max(size.width, size.height) > 8192 || size.width * size.height > 16_000_000) {
    return "Image exceeds the local OCR pixel limit.";
  }
  return null;
}

type Tool = "pdfinfo" | "pdftotext" | "pdftoppm" | "tesseract";
type Page = {
  readonly method: "manual" | "ocr" | "pdf";
  readonly text: string;
  readonly warning?: string;
};

function decode(output: Uint8Array | null) {
  if (output === null) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } catch {
    return null;
  }
}

function manual(reason: string): Page {
  return { method: "manual", text: "", warning: `${reason} Review the original manually.` };
}

export const makeExtractor = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const slots = yield* Semaphore.make(2);

  const run = Effect.fn("Documents.runTool")(
    function* (tool: Tool, args: string[], input: Uint8Array, limit: number) {
      const child = yield* spawner.spawn(
        ChildProcess.make(`/usr/bin/${tool}`, args, {
          shell: false,
          cwd: "/",
          env: { LC_ALL: "C", OMP_THREAD_LIMIT: "1" },
          extendEnv: false,
          stdin: Stream.make(input),
          stderr: "ignore",
          killSignal: "SIGKILL",
        }),
      );
      const chunks: Uint8Array[] = [];
      let length = 0;
      yield* Stream.runForEachWhile(child.stdout, (chunk) => {
        length += chunk.length;
        if (length > limit) return Effect.succeed(false);
        chunks.push(chunk);
        return Effect.succeed(true);
      });
      if (length > limit || (yield* child.exitCode) !== 0) return null;
      return Buffer.concat(chunks);
    },
    Effect.scoped,
    Effect.orElseSucceed(() => null),
    Effect.timeout("10 seconds"),
  );

  const ocr = Effect.fn("Documents.ocr")(function* (image: Uint8Array | null) {
    if (image === null || image.length === 0) return manual("Could not render page for OCR.");
    const bytes = yield* run(
      "tesseract",
      ["stdin", "stdout", "-l", "eng", "--psm", "6"],
      image,
      4 * MED_DOCUMENT_MAX_TEXT,
    );
    const text = decode(bytes)?.trim();
    if (!text || !isDocumentText(text))
      return manual("English OCR unavailable, failed or found no readable text.");
    return {
      method: "ocr",
      text,
      warning:
        "English OCR is unverified. Check every character, number, decimal separator and unit against the original.",
    } satisfies Page;
  });

  const pdf = Effect.fn("Documents.pdf")(function* (input: Uint8Array, remainingPages: number) {
    const info = decode(yield* run("pdfinfo", ["-"], input, 64 * 1024));
    const counts = info?.match(/^Pages:[ \t]+\d+[ \t]*$/gmu);
    if (counts?.length !== 1)
      return [manual("PDF tools unavailable or the PDF is unreadable or locked.")];
    const count = Number(counts[0]?.slice(6));
    if (count < 1 || count > remainingPages) return [manual("PDF exceeds the local page limit.")];

    const output = yield* run(
      "pdftotext",
      ["-layout", "-enc", "UTF-8", "-f", "1", "-l", String(count), "-", "-"],
      input,
      4 * MED_DOCUMENT_MAX_TEXT,
    );
    const text = decode(output)?.split("\f");
    if (text?.at(-1) === "") text.pop();
    if (text?.length !== count) return [manual("PDF text extraction unavailable or incomplete.")];

    const pages: Page[] = [];
    for (const [index, content] of text.entries()) {
      const line = content.trim();
      if (line && isDocumentText(line)) {
        pages.push({ method: "pdf", text: line });
        continue;
      }
      const n = String(index + 1);
      const scanned = yield* run(
        "pdftoppm",
        ["-f", n, "-l", n, "-singlefile", "-scale-to", "2400", "-gray", "-"],
        input,
        6 * 1024 * 1024,
      ).pipe(
        Effect.flatMap(ocr),
        Effect.orElseSucceed(() => manual("Page OCR timed out.")),
      );
      pages.push(scanned);
    }
    return pages;
  });

  return Effect.fn("Documents.extract")(function* (
    type: BinaryType,
    input: Uint8Array,
    remainingPages: number,
    deadline: bigint,
  ): Effect.fn.Return<Page[]> {
    const issue = binaryIssue(type, input);
    const label = type === "application/pdf" ? "PDF extraction and OCR" : "OCR";
    if (issue || platform !== "linux")
      return [manual(`${label} unavailable. ${issue ?? "Local tools require Linux."}`)];
    if (remainingPages < 1) return [manual("Local page limit reached.")];
    const remaining = deadline - (yield* Clock.monotonicTimeNanos);
    if (remaining <= 0n) return [manual("Local extraction timed out.")];
    const work =
      type === "application/pdf"
        ? pdf(input, remainingPages)
        : ocr(input).pipe(Effect.map((page) => [page]));
    const result = yield* work.pipe(
      Effect.timeout(Duration.nanos(remaining)),
      Effect.orElseSucceed(() => [manual("Local extraction timed out.")]),
      slots.withPermitsIfAvailable(1),
    );
    return Option.getOrElse(result, () => [manual("Local extraction busy. Retry later.")]);
  });
});
