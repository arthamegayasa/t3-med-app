// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest registers runIf before the Effect FileSystem layer exists.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MED_DOCUMENT_MAX_FILES,
  MED_DOCUMENT_MAX_LABS,
  MED_DOCUMENT_MAX_TEXT,
  type MedDocumentFile,
} from "@t3tools/contracts/med";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Documents from "./documents.ts";
import * as MedDatabase from "./MedDatabase.ts";
import * as PatientStore from "./PatientStore.ts";

const services = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3med-import-test-" });
    return Documents.layer.pipe(
      Layer.provideMerge(PatientStore.layer),
      Layer.provideMerge(MedDatabase.layerFromPath(path.join(directory, "t3med.sqlite"))),
    );
  }),
);

const pasted = (text: string): MedDocumentFile => ({
  name: "Clipboard.txt",
  mediaType: "text/plain",
  dataBase64: Base64.encode(text),
});
const report = [
  "Name: Test Patient",
  "URN: 000-123",
  "LDL 105 mg/dL 0-100 H",
  "Hemoglobin | 12,5 | g/dL | 11-16 | N",
  "Triglycerides 9.800 mg/dL",
  "HDL <20 mg/dL",
].join("\n");

// Synthetic 560 x 160 monochrome PNG containing only the words "REPORT 742".
const scan = {
  mediaType: "image/png",
  name: "scan.png",
  dataBase64:
    "iVBORw0KGgoAAAANSUhEUgAAAjAAAACgAQAAAAA6c2uoAAAC7ElEQVR42u2ZO27cMBCGf+4SXhWGV6WLAKsjuExnHiVH8A3M+AQ5go/CvYGPwAApXNLBFnKg1aTQi0/BjlMZw8YDWvo0z58SVhD+x9qAMYxhDGMYwxjGMIYxjGEMYxjzmTEk9Ds4NCwHbIkMgH0LbInIYU9kgD21AHBP3jIHCpfnzVktpgZ+4DcA4GXeFUJIADVI/VoJyi7mI6AxfhRHsRHwB+cVjPPNM4DBPRPe0QNtwvYxrW92oNE9G97RAS5hz5hbch1ARA4Haju0O1gHEBm3I3dL2nuY3Rtb9Oaqn80LwF3jugWAr56TkMOfu5tyboRn9rDNeI/0e2PIoNGVK+dGB6bCpouvoAqwgPDYKYZ802iIfsrpXKV6Sm5bxijfFJN7wq9SM/q6eetMPYTuLS2hczetTriKN5wCvWvCKTcHgEafNuSaNxJAE29aoJPAlw/K1hFANQ5WEWNWwluyXAMTLI/xSnvsqxksg/K5JuqltS4eVh37L3PpjTDnTZZ4qoL4jPJCy2FOg06qiPjkzUI1PcE1BcxR1EsSTnLRXxU++HtOyoJRnbz/KbDztpcHdzXGM8CoMqZOiclIjAnXVK7Ut8X01M079dpmfC6JclBbPdTiNfTgKhT0oYmLQnHbXi67u9kDsjeZJu7K6ndxmqwDedp2/RToxKDBbVXEiD7pTQdAhnJpGwBwdbmL74P9dizSxhsfq4GjfFF4bMoYlX0RyTgJaPVRoRi2dBnTxEc1rA6n9Dj14HZlwmub1Z5MrEm9fUx4oPZTlE0aa1Lvshbr6KSbXzy6vUnq7WPCDqEpLV6sD0HzFDCbQGCVHkUhfnnInoPFoBqDXhb+Z/QKJmo0O8p/NA3I5sz3JpiG+hnPVRrrcKEQ1WpQYr6gekUTFYTkm172g0aTEENfp0NF65ig0bbzkN1/6NNDY/tvXzDBUOEOl2sCkv+CSVcffrSsL8E/ujGGMYxhDGMYwxjGMIYxjGEMYxjDmM+D+QuT4UvtDlVgtQAAAABJRU5ErkJggg==",
} as const;

function syntheticPdf(withScan: boolean): MedDocumentFile {
  const text = "BT /F1 20 Tf 50 80 Td (LDL 105 mg/dL) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    withScan
      ? "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>"
      : "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 560 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  if (withScan) {
    // Reuse the PNG's single IDAT stream so page two has no searchable text.
    const image = Buffer.from(scan.dataBase64, "base64").subarray(41, -16).toString("hex") + ">";
    const draw = "q 560 0 0 160 0 0 cm /Im Do Q";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 560 160] /Resources << /XObject << /Im 8 0 R >> >> /Contents 7 0 R >>",
      `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 560 /Height 160 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter [/ASCIIHexDecode /FlateDecode] /DecodeParms [null << /Predictor 15 /Columns 560 /BitsPerComponent 1 >>] /Length ${image.length} >>\nstream\n${image}\nendstream`,
    );
  }
  let body = "%PDF-1.4\n";
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [index, value] of objects.entries()) {
    xref += `${String(body.length).padStart(10, "0")} 00000 n \n`;
    body += `${index + 1} 0 obj\n${value}\nendobj\n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`;
  return {
    name: "report.pdf",
    mediaType: "application/pdf",
    dataBase64: Base64.encode(body + xref + trailer),
  };
}

function localTools(...outputs: Array<string | undefined>) {
  return ChildProcessSpawner.make(() => {
    const output = outputs.shift();
    const code = ChildProcessSpawner.ExitCode(output === undefined ? 1 : 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(output ?? "LDL 999 mg/dL")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Medical documents", (it) => {
  it.effect(
    "limits concurrent OCR and releases slots after timeouts without returning partial output",
    () =>
      Effect.gen(function* () {
        const busy = yield* Deferred.make<void>();
        const recovered = localTools("HDL 50 mg/dL");
        let started = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (++started > 2) return yield* recovered.spawn(command);
            if (started === 2) yield* Deferred.succeed(busy, undefined);
            return yield* Effect.never;
          }),
        );
        yield* Effect.gen(function* () {
          const documents = yield* Documents.Documents;
          const inspect = documents.inspect({ files: [scan] });
          const first = yield* Effect.forkChild(inspect);
          const second = yield* Effect.forkChild(inspect);
          yield* Deferred.await(busy);
          const third = yield* inspect;
          assert.strictEqual(third.method, "manual");
          assert.match(third.warnings.join(" "), /busy/i);
          yield* TestClock.adjust("11 seconds");
          for (const result of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
            assert.strictEqual(result.method, "manual");
            assert.isEmpty(result.labs);
            assert.match(result.warnings.join(" "), /timed out/i);
          }
          const retry = yield* inspect;
          assert.strictEqual(retry.method, "ocr");
          assert.strictEqual(retry.labs[0]?.value, 50);
          assert.match(retry.warnings.join(" "), /OCR.*unverified/i);
        }).pipe(
          Effect.provide(Documents.layer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      }),
  );

  it.effect("keeps PDF page order and isolates failed OCR from adjacent draft rows", () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const result = yield* documents.inspect({ files: [syntheticPdf(true)] });
      assert.strictEqual(result.method, "mixed");
      assert.strictEqual(result.extractedText, "LDL 100 mg/dL\nHDL 50 mg/dL");
      assert.deepStrictEqual(
        result.labs.map((row) => row.value),
        [100, 50],
      );
      assert.match(result.warnings.join(" "), /page 2.*manual/i);
      assert.notMatch(result.warnings.join(" "), /999|report.pdf/);
    }).pipe(
      Effect.provide(Documents.layer),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        localTools("Pages: 3\n", "LDL 100 mg/dL\n\f\fHDL 50 mg/dL\n\f", undefined),
      ),
    ),
  );
  it.effect(
    "falls back without partial rows for oversized images, excessive PDF pages or excessive output",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents.Documents;
        const oversized = Buffer.from(scan.dataBase64, "base64");
        oversized.writeUInt32BE(8192, 16);
        oversized.writeUInt32BE(8192, 20);
        const result = yield* documents.inspect({
          files: [{ ...scan, dataBase64: Base64.encode(oversized) }, syntheticPdf(true), scan],
        });
        assert.strictEqual(result.method, "manual");
        assert.isEmpty(result.labs);
        assert.isEmpty(result.extractedText);
        assert.match(result.warnings.join(" "), /pixel limit.*page limit.*OCR/i);
      }).pipe(
        Effect.provide(Documents.layer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          localTools("Pages: 10000\n", "LDL 999 mg/dL\n" + "a".repeat(4 * MED_DOCUMENT_MAX_TEXT)),
        ),
      ),
  );

  it.effect(
    "retains text on hosts without local extraction and never sends images to another provider",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents.Documents;
        const result = yield* documents.inspect({
          files: [scan, syntheticPdf(true), pasted("HDL 55 mg/dL")],
        });
        assert.strictEqual(result.method, "mixed");
        assert.strictEqual(result.extractedText, "HDL 55 mg/dL");
        assert.match(result.warnings.join(" "), /OCR unavailable.*PDF.*unavailable/i);
      }).pipe(
        Effect.provide(Documents.layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Unexpected process")),
        ),
      ),
  );

  it.effect("keeps page boundaries and qualifies spaced limits on repeated inspection", () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const first = pasted("LDL 180");
      const second = pasted("mg/dL\nHDL < 20 mg/dL");
      const inspected = yield* documents.inspect({ files: [first, second] });
      assert.strictEqual(inspected.extractedText, "LDL 180\nmg/dL\nHDL < 20 mg/dL");
      assert.deepStrictEqual(
        inspected.labs.map((row) => [row.testAsWritten, row.valueText, row.value]),
        [["HDL", "< 20", null]],
      );
      assert.deepStrictEqual(yield* documents.inspect({ files: [first, second] }), inspected);
      const reversed = yield* documents.inspect({ files: [second, first] });
      assert.notStrictEqual(reversed.sourceVersion, inspected.sourceVersion);
    }).pipe(Effect.provide(Documents.layer)),
  );

  it.effect("rejects invalid or oversized input without partial drafts or echoing the source", () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const file = pasted("LDL 105 mg/dL");
      for (const files of [
        [],
        Array.from({ length: MED_DOCUMENT_MAX_FILES + 1 }, () => file),
        [file, { ...file, dataBase64: "invalid!" }],
        [file, { ...file, dataBase64: Base64.encode(Uint8Array.of(0xff)) }],
        [pasted("  ")],
        [pasted("LDL 1 mg/dL\u0000")],
        [pasted("%PDF-1.7\nLDL 105 mg/dL\n%%EOF")],
        [pasted("LDL 105 mg/dL\n\u0001\u001b")],
        [file, pasted("a".repeat(MED_DOCUMENT_MAX_TEXT))],
        [pasted("LDL 1 mg/dL\n".repeat(MED_DOCUMENT_MAX_LABS + 1))],
      ]) {
        const error = yield* Effect.flip(documents.inspect({ files }));
        assert.strictEqual(error._tag, "MedDocumentInvalidError");
        assert.notMatch(error.message, /invalid!|LDL|Clipboard/);
      }
    }).pipe(Effect.provide(Documents.layer)),
  );

  it.effect("keeps uncertain rows traceable and never derives flags from reference intervals", () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const text = [
        "Collection: 03/04/26",
        "LDL 180 mg/dL 0-100",
        "LDL | 1,200 | mg/dL | | L",
        "HbA1c | ≤ 5,3 | % | <6 |",
        "Glukosa puasa 1.234,5 mg/dL",
        "Patient 000123 mg/dL",
        "HDL | | 50 | mg/dL | N",
        "Hb 9007199254740993 g/dL",
      ].join("\r\n");
      const inspected = yield* documents.inspect({ files: [pasted(text)] });
      assert.strictEqual(inspected.extractedText, text);
      assert.deepStrictEqual(
        inspected.labs.map((row) => [row.testAsWritten, row.valueText, row.value, row.flag]),
        [
          ["LDL", "180", 180, null],
          ["LDL", "1,200", null, "low"],
          ["HbA1c", "≤ 5,3", null, null],
          ["Glukosa puasa", "1.234,5", 1234.5, null],
          ["Hb", "9007199254740993", null, null],
        ],
      );
      assert.isTrue(inspected.labs.every((row) => row.collected === "" && row.lab === ""));
      assert.match(inspected.warnings.join(" "), /line 3\b.*ambiguous/i);
      assert.match(inspected.warnings.join(" "), /line 4\b.*qualified/i);
      assert.match(inspected.warnings.join(" "), /unparsed/i);
    }).pipe(Effect.provide(Documents.layer)),
  );

  it.effect("PDFs and images require manual review even when their bytes resemble lab text", () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const scan = { ...pasted(report), name: "scan.png", mediaType: "image/png" } as const;
      const pdf = { ...pasted(report), name: "scan.pdf", mediaType: "application/pdf" } as const;
      const manual = yield* documents.inspect({ files: [scan, pdf] });
      assert.strictEqual(manual.method, "manual");
      assert.strictEqual(manual.extractedText, "");
      assert.deepStrictEqual(manual.labs, []);
      assert.match(manual.warnings.join(" "), /OCR.*unavailable/i);
      assert.match(manual.warnings.join(" "), /PDF.*unavailable/i);
      assert.match(manual.warnings.join(" "), /invalid/i);

      const mixed = yield* documents.inspect({ files: [scan, pasted("Hb 10 g/dL")] });
      assert.strictEqual(mixed.method, "mixed");
      assert.strictEqual(mixed.extractedText, "Hb 10 g/dL");
      assert.deepStrictEqual(
        mixed.labs.map((row) => row.testAsWritten),
        ["Hb"],
      );
      assert.match(mixed.warnings.join(" "), /OCR.*unavailable/i);
    }).pipe(Effect.provide(Documents.layer)),
  );

  it.effect(
    "inspection never assigns a patient or infers missing dates, flags or ambiguous values",
    () =>
      Effect.gen(function* () {
        const store = yield* PatientStore.PatientStore;
        const documents = yield* Documents.Documents;
        const patient = yield* store.createPatient({ name: "Test Patient", urn: "000123" });
        const inspected = yield* documents.inspect({ files: [pasted(report)] });
        assert.strictEqual(inspected.method, "text");
        assert.strictEqual(inspected.extractedText, report);
        assert.isNull(inspected.duplicate);
        assert.isNotEmpty(inspected.warnings);
        assert.deepStrictEqual(
          inspected.labs.map((row) => [
            row.testAsWritten,
            row.valueText,
            row.value,
            row.unit,
            row.referenceRange,
            row.flag,
            row.collected,
          ]),
          [
            ["LDL", "105", 105, "mg/dL", "0-100", "high", ""],
            ["Hemoglobin", "12,5", 12.5, "g/dL", "11-16", "normal", ""],
            ["Triglycerides", "9.800", null, "mg/dL", "", null, ""],
            ["HDL", "<20", null, "mg/dL", "", null, ""],
          ],
        );
        assert.deepStrictEqual((yield* store.getPatientHome(patient.id)).notes, []);
        assert.deepStrictEqual((yield* store.listNeedsYou()).inbox, []);
      }).pipe(Effect.provide(services)),
  );
});

it.live.runIf(
  HostProcess.Platform.defaultValue() === "linux" &&
    ["pdfinfo", "pdftotext", "pdftoppm", "tesseract"].every((tool) =>
      NodeFS.existsSync("/usr/bin/" + tool),
    ),
)(
  "extracts synthetic PDF text, PNG and mixed scanned pages with local Poppler and English Tesseract",
  () =>
    Effect.gen(function* () {
      const documents = yield* Documents.Documents;
      const digital = yield* documents.inspect({ files: [syntheticPdf(false)] });
      assert.strictEqual(digital.method, "pdf");
      assert.strictEqual(digital.extractedText, "LDL 105 mg/dL");
      assert.strictEqual(digital.labs[0]?.value, 105);

      const image = yield* documents.inspect({ files: [scan] });
      assert.strictEqual(image.method, "ocr");
      assert.match(image.extractedText, /REPORT\s+742/i);
      assert.match(image.warnings.join(" "), /English OCR.*unverified/i);

      const mixed = yield* documents.inspect({ files: [syntheticPdf(true)] });
      assert.strictEqual(mixed.method, "mixed");
      assert.match(mixed.extractedText, /^LDL 105 mg\/dL\nREPORT\s+742/i);
      assert.match(mixed.warnings.join(" "), /page 2.*OCR.*unverified/i);
      assert.deepStrictEqual(mixed.labs, digital.labs);
    }).pipe(
      Effect.provide(
        Documents.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);
