import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { resolveWebNewThreadProject } from "./newThreadProject";

const local: EnvironmentProject = {
  id: ProjectId.make("local-project"),
  environmentId: EnvironmentId.make("local"),
  title: "demo",
  workspaceRoot: "/work/demo",
  repositoryIdentity: {
    canonicalKey: "github.com/example/demo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/example/demo",
    },
  },
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const remote = {
  ...local,
  environmentId: EnvironmentId.make("other"),
  id: ProjectId.make("other-project"),
  workspaceRoot: "/srv/demo",
};

it("keeps Med chats on the assigned machine when only a grouped checkout has a ready provider", () => {
  const input = {
    project: local,
    projects: [local, remote],
    settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    hasReadyProvider: (project: EnvironmentProject) =>
      project.environmentId === remote.environmentId,
  };
  expect(resolveWebNewThreadProject(input, false)).toEqual(remote);
  expect(resolveWebNewThreadProject(input, true)).toEqual(local);
});
