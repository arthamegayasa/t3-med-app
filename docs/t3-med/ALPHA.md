# Linux desktop alpha 1

This private, synthetic-only trial runs the existing Electron desktop, local Med server and patient store. Use the prepared checkout with `./start-med-alpha.sh` from an Omarchy desktop terminal. For a new profile, choose **Start without an agent**. Do not enter patient information, connect a provider or turn on remote access.

The launcher requires a private profile owned by the current user (mode 0700) and a working Linux `flock`. It checks the profile and holds an exclusive lock before seeding and while waiting for Electron. A second launch or offline backup must wait until the first process exits. If the profile is unavailable, leave it intact and check for a running instance. Do not remove lock files or force access.

## Try it

1. Search Patients for **00123456** and select **Budi Santoso**. Investigations opens with Lab selected. The latest collection date is on the left. Click a value to inspect the corresponding report via its details. Flags are the ones stored with the individual results. The details distinguish a normal flag from **Not reported**. A missing flag does not imply a normal result.
2. Try **Out of range**, filter by LDL, and open **Radio** and **Others**. The example reports are text summaries.
3. Visit **Timeline**, **Care plan** and **Overview**. Edit a fictional patient's details and relaunch. The edits should remain. Ayu and Made have no lab values.
4. Use the Patients breadcrumb to return, or inspect Inbox, Needs you and Upcoming. Quit via the desktop app when finished.

The launcher fixes the workspace, home, XDG data and SQLite location under the ignored `.alpha1/` directory. Launching again preserves that profile. Keep the directory private. This is profile separation, not an OS sandbox. Automatic application updates and telemetry are disabled by the launcher. The clinical workflow is local, but the underlying app can still make network requests. No live AI login is needed for this trial. Run only this launcher for the alpha. A generic desktop start does not isolate state.

## Check the trial profile

The launcher requires the Alpha 1 build marker before it creates the profile. Check that the Patients page says **Fictional patients only**. On the untouched profile, Patients lists three people. The first example has twelve verified results across three dates and one draft. Inbox has one unassigned report. Open a second record to check that the lab table clears.

Quit and run the same launcher again. The counts must stay unchanged. To audit the dedicated database while the app is closed, run this read-only check from the repository root with the project Node version. Never point it at a personal profile.

```bash
node --input-type=module <<'NODE'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(".alpha1/data/userdata/t3med.sqlite", { readOnly: true });
console.log(db.prepare("SELECT count(*) AS patients FROM patients").get());
console.log(db.prepare("SELECT status, count(*) AS results FROM labs WHERE removed_at IS NULL GROUP BY status").all());
db.close();
NODE
```

## Build from the repository root

Use Linux x64, Node 26.14.0, pnpm 12.26.0, a C compiler, pkg-config and the libsecret development files. The prepared checkout already has a project-local toolchain. On a fresh development checkout with Node and pnpm on PATH, use the following commands.

```bash
pnpm install --frozen-lockfile
export PATH="$PWD/node_modules/.bin:$PATH"
node apps/desktop/scripts/ensure-electron-runtime.mjs
VITE_T3MED_ALPHA=1 vp run --filter @t3tools/desktop build
./start-med-alpha.sh
```

The build flag selects the Patients landing page and clinical design. Keep this checkout separate from regular builds and never publish the alpha assets. A normal rebuild without the flag restores the regular UI. The Med patient-record response now includes the stored note kind. Older responses without this optional field cannot reliably populate Radio and Others. There is no database schema change.

## Integration boundaries

This trial targets the local Linux desktop renderer. It reuses the existing patient read and mutation permissions, correction workflow and trend conversions. The menu and patient route are shared React surfaces. No changes to mobile, model adapters, chat assignment rules, remote access, scheduled tasks, command palette, shortcuts or release pipelines are part of this trial. Med uses English labels. The app-wide Activity design, full filter templates, document ingestion and manual patient confirmation for exact URNs remain future work.
