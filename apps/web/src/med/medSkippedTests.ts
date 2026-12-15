/**
 * T3 Med: the upstream tests a patient workspace skips, each with its reason. Upstream's test
 * cases are matched by `medSkippedTests.setup.ts`. Only a test of a hidden
 * control belongs here: live behaviour passes, or has a twin in a `medLive.*.browser.test.tsx`.
 */
import { T3MED } from "./t3med";

export interface MedSkippedTest {
  /** The test file, from `apps/web`. */
  readonly file: string;
  /**
   * The test's full name: its `describe` names and its own, joined by " > ". A `describe`'s name
   * alone skips every case under it. A pattern is for `it.each`, whose names carry their values.
   */
  readonly name: string | RegExp;
  readonly reason: string;
}

const NO_PROJECTS_ON_WELCOME = "T3 Med's welcome page has no Projects section.";
const NO_SCOPE_SENTENCE = "T3 Med hides the sentence that chooses a project and a machine.";
const NO_EDITOR_SHORTCUT = "T3 Med drops the open-in-editor shortcut.";

const SKIPPED: ReadonlyArray<MedSkippedTest> = [
  {
    file: "src/components/CommandPalette.browser.test.tsx",
    name: "CommandPalette open intents > numbers filtered New thread in... rows from 1 and jumps to them",
    reason: "T3 Med's palette has no New thread in....",
  },
  {
    file: "src/components/threadActionMenu.logic.test.ts",
    name: "buildThreadActionMenuItems > disables archive, moving and turning into a project while the thread is running",
    reason:
      "Med has no project or machine moves. Archive and permissions are covered in medHidden.test.ts.",
  },
  {
    file: "src/components/threadActionMenu.logic.test.ts",
    name: "buildSidebarThreadMenuItems > keeps guest sharing, copying and triage open to read-only clients",
    reason:
      "Med hides guest access and machine moves. The read-only patient menu is exercised in medHidden.test.ts.",
  },
  {
    file: "src/hooks/useHandleNewThread.test.ts",
    name: /^useNewThreadHandler with a (new|reusable) draft > opens the draft before the project file is read, then applies its workspace default$/,
    reason:
      "Med always starts in the patient workspace. A project cannot switch it to a worktree (medStoredState.test.ts).",
  },
  {
    file: "src/components/CommandPalette.browser.test.tsx",
    name: "CommandPalette open intents > opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread",
    reason: "T3 Med's palette finds no project by search.",
  },
  {
    file: "src/components/GitHubStarPrompt.test.ts",
    name: "recordPromptSent",
    reason: "T3 Med never asks a doctor to star upstream's repository.",
  },
  {
    file: "src/components/ProjectFavicon.browser.test.tsx",
    name: "asks for a new URL when a remote icon's URL stops loading",
    reason: "T3 Med draws no project icon.",
  },
  {
    file: "src/components/chat/DraftHeroHeadline.browser.test.tsx",
    name: "starting without a project moves focus to the newly mounted No project trigger",
    reason: "T3 Med's draft hero asks which patient and has no project picker.",
  },
  {
    file: "src/components/chat/OpenInPicker.browser.test.tsx",
    name: "host editor access > uses the selected grant for both the button and a retained shortcut",
    reason: NO_EDITOR_SHORTCUT,
  },
  ...[
    "reads no agent history until Find my projects is pressed, which can also allow usage stats",
    "completes accepted imports when permission is revoked after the final server write",
  ].map((name) => ({
    file: "src/components/onboarding/WelcomePage.import.browser.test.tsx",
    name,
    reason: NO_PROJECTS_ON_WELCOME,
  })),
  ...[
    "confirms a read-aloud provider in its key dialog, after the key lookup",
    "shows a catalog transport failure instead of empty model controls",
    "updates the read-aloud missing-key warning after saving and removing a key",
  ].map((name) => ({
    file: "src/components/settings/CloudVoiceConfiguration.browser.test.tsx",
    name,
    reason: "T3 Med hides hosted read-aloud controls for patient privacy.",
  })),
  {
    file: "src/components/settings/KeybindingsSettings.browser.test.tsx",
    name: "re-enables Save when a When editor closes on an expression it could not parse",
    reason:
      "T3 Med lists no Terminal: Toggle shortcut. Twin: medLive.keybindings.browser.test.tsx.",
  },
  {
    file: "src/components/settings/ProjectSettingsPanel.browser.test.tsx",
    name: "project settings scope > reaches each checkout on one environment and returns to all of them",
    reason: NO_SCOPE_SENTENCE,
  },
];

/** Every skip, or none with the fork switch off: upstream's tests then run as upstream's. */
export const MED_SKIPPED_TESTS: ReadonlyArray<MedSkippedTest> = T3MED ? SKIPPED : [];

const normalise = (filepath: string): string => filepath.replaceAll("\\", "/");

/** The entries of one test file, by its absolute or relative path. */
export function skippedTestsOfFile(
  filepath: string,
  list: ReadonlyArray<MedSkippedTest> = MED_SKIPPED_TESTS,
): ReadonlyArray<MedSkippedTest> {
  const path = normalise(filepath);
  return list.filter((entry) => path === entry.file || path.endsWith(`/${entry.file}`));
}

const matches = (entry: MedSkippedTest, fullTestName: string): boolean =>
  typeof entry.name === "string"
    ? fullTestName === entry.name || fullTestName.startsWith(`${entry.name} > `)
    : entry.name.test(fullTestName);

/** Why a test is skipped, or undefined for a test that runs. */
export const skipReasonOf = (
  entries: ReadonlyArray<MedSkippedTest>,
  fullTestName: string,
): string | undefined => entries.find((entry) => matches(entry, fullTestName))?.reason;

/** The entries that name no test of their file: upstream renamed or removed the case. */
export const staleSkips = (
  entries: ReadonlyArray<MedSkippedTest>,
  fullTestNames: ReadonlyArray<string>,
): ReadonlyArray<MedSkippedTest> =>
  entries.filter((entry) => !fullTestNames.some((name) => matches(entry, name)));
