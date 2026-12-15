// T3 Med: the release label and the version copied for support include the fork identity.
import { T, Var } from "gt-react";

import { APP_VERSION } from "../branding";
import { AboutVersionTitle as VersionButton } from "../components/settings/AboutVersionTitle";
import { describeMedVersion } from "./medVersion";

export function AboutVersionTitle() {
  const version = describeMedVersion(APP_VERSION);
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <VersionButton label={version.label} copyText={version.copyText} />
      <span className="text-2xs font-normal text-muted-foreground">
        <T>
          Unofficial fork <Var>{version.builtOn}</Var>. T3 Tools, Inc. has no affiliation with this
          project and does not endorse or maintain it.
        </T>
      </span>
    </span>
  );
}
