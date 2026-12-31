import { expect, it } from "vite-plus/test";
import { MED_DOCUMENT_MAX_FILES } from "@t3tools/contracts/med";
import { documentFiles } from "./medDocument";

it("keeps pasted text and pages in order without silently dropping or duplicating a source", async () => {
  const page = new File(["first"], "page.txt", { type: "text/plain" });
  const files = await documentFiles([page], "µg");
  expect(files).toEqual([
    { name: "page.txt", mediaType: "text/plain", dataBase64: "Zmlyc3Q=" },
    { name: "Pasted text.txt", mediaType: "text/plain", dataBase64: "wrVn" },
  ]);
  await expect(documentFiles([page], "first")).rejects.toThrow(/repeated/i);
  await expect(
    documentFiles(
      Array.from({ length: MED_DOCUMENT_MAX_FILES }, () => page),
      "extra",
    ),
  ).rejects.toThrow(/files/i);
  await expect(
    documentFiles([new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })], ""),
  ).rejects.toThrow(/PDF/);
});
