import type { SVGProps } from "react";
import { T3MED } from "../med/t3med";

import { T3_WORDMARK_PATH } from "./t3WordmarkPath";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  if (T3MED) {
    return (
      <svg {...props} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <rect width="24" height="24" rx="5" fill="var(--color-teal-600)" />
        <path
          d="M12 6v12M6 12h12"
          fill="none"
          stroke="var(--color-white)"
          strokeWidth="4.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg {...props} viewBox="15.5309 37 94.3941 56.96" xmlns="http://www.w3.org/2000/svg">
      <path d={T3_WORDMARK_PATH} fill="currentColor" />
    </svg>
  );
}
