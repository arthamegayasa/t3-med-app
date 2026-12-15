import {
  moveSidebarRowToken,
  withoutSidebarRowItem,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { T3MED } from "../../med/t3med";

export * from "@t3tools/client-runtime/thread-row-layout";

/** Hide unavailable items before folding lines. Never persist changes to a saved layout. */
export function patientSidebarLayout(layout: SidebarRowLayout): SidebarRowLayout {
  if (!T3MED) return layout;
  // Even an older custom layout with project names hidden must identify linked patients.
  const patient = moveSidebarRowToken(layout, "projectName", "top", 0);
  const hidden = [
    "projectIcon",
    "branch",
    "terminals",
    "environment",
    "pullRequest",
    "issues",
  ] as const;
  return hidden.reduce(withoutSidebarRowItem, patient);
}

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
