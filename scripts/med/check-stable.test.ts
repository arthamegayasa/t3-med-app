// T3 Med: only published stable commits qualify for integration.
import { assert, it } from "vite-plus/test";
import { officialTagCommit, pendingStableReleases, verifyUpstream } from "./check-stable.ts";

const release = (tag_name: string) => ({
  tag_name,
  draft: false,
  prerelease: false,
  published_at: "2026-12-01T00:00:00Z",
});
const commit = "1234567890abcdef1234567890abcdef12345678";
const other = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

it("queues each newer published upstream stable release in version order", () => {
  assert.deepEqual(
    pendingStableReleases("0.1.9", [
      release("v0.2.0"),
      release("v0.1.9"),
      release("v0.1.10"),
      release("v0.1.8"),
      release("v0.1.10"),
      release("v0.2.1-preview.1"),
      release("v0.2.1-nightly.1"),
      release("v0.2.01"),
      release("med-v2026.12.1"),
      { ...release("v0.2.1"), draft: true },
      { ...release("v0.2.2"), prerelease: true },
      { ...release("v0.2.3"), published_at: null },
      { tag_name: "v0.3.0" },
    ]),
    ["v0.1.10", "v0.2.0"],
  );
  assert.deepEqual(pendingStableReleases("0.2.1", [release("v0.2.0")]), []);
});

it("checks the official tag's commit, including annotated tags, without accepting a lookalike", () => {
  assert.equal(officialTagCommit("v0.1.16", `${commit}\trefs/tags/v0.1.16\n`), commit);
  assert.equal(
    officialTagCommit("v0.1.16", `${other}\trefs/tags/v0.1.16\n${commit}\trefs/tags/v0.1.16^{}\n`),
    commit,
  );
  assert.throws(() => officialTagCommit("v0.1.16", `${commit}\trefs/tags/v0.1.160\n`));
  assert.throws(() => officialTagCommit("v0.1.16", "untrusted\trefs/tags/v0.1.16"));
});

it("blocks a Med release when the pinned source is absent, unmerged, or differs from the tag", () => {
  assert.doesNotThrow(() => verifyUpstream(commit, commit, true));
  assert.throws(() => verifyUpstream(commit, other, true), /different/);
  assert.throws(() => verifyUpstream(commit, commit, false), /ancestor/);
  assert.throws(() => verifyUpstream("", "", true));
});
