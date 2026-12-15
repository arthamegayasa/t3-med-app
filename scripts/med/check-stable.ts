/**
 * Maintainer command. Check the public release history without touching a checkout, a provider
 * or a patient profile. --verify is the release gate for the already integrated version.
 */
// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node CLI runs before the Med build.
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import { MED_UPSTREAM_COMMIT, MED_UPSTREAM_VERSION } from "@t3tools/shared/medRelease";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { compareSemverVersions } from "@t3tools/shared/semver";

const REPOSITORY = "pingdotgg/t3code";
const REMOTE = `https://github.com/${REPOSITORY}.git`;
const TAG = `v${MED_UPSTREAM_VERSION}`;
const STABLE = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA = /^[0-9a-f]{40}$/;

function publishedTag(release: unknown): string | null {
  if (
    typeof release !== "object" ||
    release === null ||
    !("tag_name" in release) ||
    typeof release.tag_name !== "string" ||
    !STABLE.test(release.tag_name) ||
    !("draft" in release) ||
    release.draft !== false ||
    !("prerelease" in release) ||
    release.prerelease !== false ||
    !("published_at" in release) ||
    typeof release.published_at !== "string" ||
    !release.published_at
  )
    return null;
  return release.tag_name;
}

export function pendingStableReleases(current: string, releases: ReadonlyArray<unknown>): string[] {
  if (!STABLE.test(`v${current}`)) throw new Error("Expected the current stable version.");
  const tags = new Set<string>();
  for (const release of releases) {
    const tag = publishedTag(release);
    if (tag && compareSemverVersions(tag.slice(1), current) > 0) tags.add(tag);
  }
  return [...tags].toSorted((a, b) => compareSemverVersions(a.slice(1), b.slice(1)));
}

/** Prefer an annotated tag's peeled commit to the tag object. */
export function officialTagCommit(tag: string, listing: string): string {
  if (!STABLE.test(tag)) throw new Error("Expected a stable T3 Code tag.");
  const refs = new Map<string, string>();
  for (const line of listing.split(/\r?\n/)) {
    const [sha, ref] = line.split("\t");
    if (sha && ref && SHA.test(sha)) refs.set(ref, sha);
  }
  const ref = `refs/tags/${tag}`;
  const commit = refs.get(`${ref}^{}`) ?? refs.get(ref);
  if (!commit) throw new Error(`Cannot resolve ${tag} in ${REPOSITORY}.`);
  return commit;
}

export function verifyUpstream(pinned: string, official: string, merged: boolean): void {
  if (!SHA.test(pinned) || official !== pinned) {
    throw new Error("The pinned source is missing or different from the official tag.");
  }
  if (!merged)
    throw new Error("The official source must be an ancestor of the Med release commit.");
}

function remoteCommit(tag: string): string {
  if (!STABLE.test(tag)) throw new Error("Expected a stable T3 Code tag.");
  const ref = `refs/tags/${tag}`;
  const listing = NodeChildProcess.execFileSync(
    "git",
    ["ls-remote", "--tags", REMOTE, ref, `${ref}^{}`],
    {
      encoding: "utf8",
      timeout: 45_000,
      env: { ...NodeProcess.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  return officialTagCommit(tag, listing);
}

async function confirmedReleases(): Promise<ReadonlyArray<unknown>> {
  const releases: unknown[] = [];
  for (let page = 1; ; page++) {
    const rows = await Effect.runPromise(
      HttpClient.get(
        `https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`,
        {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "T3-Med-maintainer" },
        },
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.timeout("30 seconds"),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
    if (!Array.isArray(rows)) throw new Error("Invalid release list.");
    releases.push(...rows);
    if (rows.some((row) => publishedTag(row) === TAG)) break;
    if (rows.length < 100 || page >= 20)
      throw new Error(`Could not confirm the integrated release ${TAG}.`);
  }
  return releases;
}

async function check(): Promise<void> {
  const pending = pendingStableReleases(MED_UPSTREAM_VERSION, await confirmedReleases());
  const next = pending.at(0);
  NodeProcess.stdout.write(
    `Integrated T3 Code ${TAG}. Pending stable releases: ${pending.join(", ") || "none"}.\n`,
  );
  if (next === undefined) return;
  const sha = remoteCommit(next);
  NodeProcess.stdout.write(
    `Next candidate: ${next} at ${sha}\n` +
      `https://github.com/${REPOSITORY}/releases/tag/${next}\n` +
      "Follow docs/t3-med/BRANDING.md. Keep the Med installer and run the clinical and model gates before publishing.\n",
  );
}

async function main(): Promise<void> {
  const args = NodeProcess.argv.slice(2);
  if (args.length === 0) return check();
  if (args.length !== 1 || args[0] !== "--verify")
    throw new Error("Usage: node scripts/med/check-stable.ts [--verify]");
  await confirmedReleases();
  const official = remoteCommit(TAG);
  const merged = NodeChildProcess.spawnSync("git", [
    "merge-base",
    "--is-ancestor",
    official,
    "HEAD",
  ]);
  verifyUpstream(MED_UPSTREAM_COMMIT, official, merged.status === 0);
  NodeProcess.stdout.write(`Verified ${TAG} at ${official} in this Med checkout.\n`);
}

if (NodeProcess.argv[1] && import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  await main().catch((error: unknown) => {
    NodeProcess.stderr.write(
      `${error instanceof Error ? error.message : "T3 Code release check failed."}\n`,
    );
    NodeProcess.exit(1);
  });
}
