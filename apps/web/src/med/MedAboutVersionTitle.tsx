import { msg, T, useGT, Var } from "gt-react";

import { APP_VERSION } from "../branding";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { InlineButton } from "../components/ui/button";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { describeMedVersion } from "./medVersion";

export function AboutVersionTitle() {
  const gt = useGT();
  const version = describeMedVersion(APP_VERSION);
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: error.message,
        }),
      );
    },
  });

  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>
        <T>Version</T>
      </span>
      <code className="text-2xs font-medium">
        <SharedTooltipTrigger
          render={
            <InlineButton
              tone="muted"
              aria-label={gt`Copy version ${{ version: version.label }}`}
              onClick={() => copyToClipboard(version.copyText, undefined)}
            >
              {version.label}
            </InlineButton>
          }
          label={
            <>
              <T>Copy version</T>
            </>
          }
        />
      </code>
      <span className="text-2xs font-normal text-muted-foreground">
        <T>
          Unofficial fork <Var>{version.builtOn}</Var>. T3 Tools, Inc. has no affiliation with this
          project and does not endorse or maintain it.
        </T>
      </span>
    </span>
  );
}
