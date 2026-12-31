import {
  MED_DOCUMENT_MAX_BYTES,
  MED_DOCUMENT_MAX_FILES,
  MED_DOCUMENT_MAX_TEXT,
  MED_DOCUMENT_MEDIA_TYPES,
  type MedDocumentFile,
} from "@t3tools/contracts/med";
import * as Base64 from "effect/encoding/Base64";

export const fileLimit = `Up to ${MED_DOCUMENT_MAX_FILES} files, ${MED_DOCUMENT_MAX_BYTES / 1024 / 1024} MiB total.`;

export async function documentFiles(
  pages: readonly File[],
  text: string,
): Promise<MedDocumentFile[]> {
  if (text.length > MED_DOCUMENT_MAX_TEXT)
    throw new Error("The pasted text is too long. Split it into smaller reports.");
  const originals = text.trim()
    ? [...pages, new File([text], "Pasted text.txt", { type: "text/plain" })]
    : pages;
  if (
    !originals.length ||
    originals.length > MED_DOCUMENT_MAX_FILES ||
    originals.reduce((sum, file) => sum + file.size, 0) > MED_DOCUMENT_MAX_BYTES
  )
    throw new Error(fileLimit);
  const files: MedDocumentFile[] = [];
  for (const file of originals) {
    if (!file.size) throw new Error("Remove empty files before inspecting.");
    const mediaType = MED_DOCUMENT_MEDIA_TYPES.find((type) => type === file.type);
    if (!mediaType) throw new Error("Use PDF, PNG, JPEG or plain text files.");
    const dataBase64 = Base64.encode(new Uint8Array(await file.arrayBuffer()));
    if (files.some((entry) => entry.dataBase64 === dataBase64))
      throw new Error("Remove repeated originals before inspecting.");
    files.push({ name: file.name, mediaType, dataBase64 });
  }
  return files;
}
