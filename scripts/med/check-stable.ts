#!/usr/bin/env node
// T3 Med: discover published stable releases or verify the source before packaging.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MED_UPSTREAM_COMMIT, MED_UPSTREAM_VERSION } from "@t3tools/shared/medRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

class ReleaseCheckError extends Schema.TaggedError<ReleaseCheckError>()("ReleaseCheckError", {
  message: Schema.String,
}) {}

const checked = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new ReleaseCheckError({
        message: cause instanceof Error ? cause.message : "T3 Code release check failed.",
      }),
  });

const remoteCommit = Effect.fn("MedRelease.remoteCommit")(function* (tag: string) {
  if (!STABLE.test(tag))
    return yield* new ReleaseCheckError({ message: "Expected a stable T3 Code tag." });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ref = `refs/tags/${tag}`;
  const listing = yield* spawner
    .string(
      ChildProcess.make("git", ["ls-remote", "--tags", REMOTE, ref, `${ref}^{}`], {
        extendEnv: true,
        env: { GIT_TERMINAL_PROMPT: "0" },
      }),
    )
    .pipe(Effect.timeout("45 seconds"));
  return yield* checked(() => officialTagCommit(tag, listing));
});

const confirmedReleases = Effect.fn("MedRelease.confirmedReleases")(function* () {
  const releases: unknown[] = [];
  for (let page = 1; page <= 20; page++) {
    const rows = yield* HttpClient.get(
      `https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`,
      { headers: { Accept: "application/vnd.github+json", "User-Agent": "T3-Med-maintainer" } },
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout("30 seconds"),
    );
    if (!Array.isArray(rows))
      return yield* new ReleaseCheckError({ message: "Invalid release list." });
    releases.push(...rows);
    if (rows.some((row) => publishedTag(row) === TAG)) return releases;
    if (rows.length < 100) break;
  }
  return yield* new ReleaseCheckError({
    message: `Could not confirm the integrated release ${TAG}.`,
  });
});

const run = Effect.fn("MedRelease.checkStable")(function* ({
  verify,
}: {
  readonly verify: boolean;
}) {
  const releases = yield* confirmedReleases();
  if (verify) {
    const official = yield* remoteCommit(TAG);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const status = yield* spawner.exitCode(
      ChildProcess.make("git", ["merge-base", "--is-ancestor", official, "HEAD"]),
    );
    yield* checked(() => verifyUpstream(MED_UPSTREAM_COMMIT, official, status === 0));
    return yield* Console.log(`Verified ${TAG} at ${official} in this Med checkout.`);
  }
  const pending = yield* checked(() => pendingStableReleases(MED_UPSTREAM_VERSION, releases));
  yield* Console.log(
    `Integrated T3 Code ${TAG}. Pending stable releases: ${pending.join(", ") || "none"}.`,
  );
  const next = pending[0];
  if (next === undefined) return;
  const sha = yield* remoteCommit(next);
  yield* Console.log(
    `Next candidate: ${next} at ${sha}\n` +
      `https://github.com/${REPOSITORY}/releases/tag/${next}\n` +
      "Follow docs/t3-med/BRANDING.md. Keep the Med installer and run the clinical and model gates before publishing.",
  );
});

const command = Command.make(
  "check-stable",
  {
    verify: Flag.Boolean("verify").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Check that the published tag matches the integrated commit and is in the release history.",
      ),
    ),
  },
  run,
);

if (import.meta.main) {
  Command.run(command, { version: MED_UPSTREAM_VERSION }).pipe(
    Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
