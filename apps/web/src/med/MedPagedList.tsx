import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsLeftIcon,
  ChevronsRightIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "../components/ui/button";

// Page only after matching and sorting the complete set. Keep keyboard users at the
// start of the new results even when they navigate from the bottom of a long list.
export function useMedPages<T>(items: readonly T[], label: string, size = 50, group?: string) {
  const [position, setPosition] = useState({ page: 0, group });
  function setPage(page: number) {
    setPosition({ page, group });
  }
  const start = useRef<HTMLDivElement>(null);
  const last = Math.max(0, Math.ceil(items.length / size) - 1);
  const current = position.group === group ? Math.min(last, position.page) : 0;
  if (current !== position.page || position.group !== group) setPage(current);
  const offset = current * size;
  const visible = items.slice(offset, offset + size);
  const controls =
    last > 0 ? (
      <div
        role="group"
        aria-label={`Browse ${label}`}
        className="flex flex-wrap items-center gap-1"
      >
        {[
          { name: "First", target: 0, Icon: ChevronsLeftIcon },
          { name: "Previous", target: current - 1, Icon: ChevronLeftIcon },
          { name: "Next", target: current + 1, Icon: ChevronRightIcon },
          { name: "Last", target: last, Icon: ChevronsRightIcon },
        ].map(({ name, target, Icon }) => (
          <Button
            key={name}
            variant="outline"
            size="icon-xl"
            aria-label={`${name} page of ${label}`}
            title={`${name} page of ${label}`}
            disabled={target < 0 || target > last || target === current}
            onClick={() => {
              setPage(target);
              start.current?.focus({ preventScroll: true });
              start.current?.scrollIntoView({ block: "start" });
            }}
          >
            <Icon aria-hidden />
          </Button>
        ))}
      </div>
    ) : null;
  const range = `${offset + 1}–${offset + visible.length} of ${items.length} ${label}`;
  return {
    visible,
    before: controls && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        {controls}
        <div
          role="status"
          tabIndex={-1}
          ref={start}
          className="scroll-mt-14 text-xs wrap-anywhere text-muted-foreground tabular-nums"
        >
          {range}
        </div>
      </div>
    ),
    after: controls && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        {controls}
        <span className="text-xs wrap-anywhere text-muted-foreground tabular-nums">{range}</span>
      </div>
    ),
    reset: () => setPage(0),
  };
}

export function MedPagedList<T>({
  items,
  label,
  size,
  children,
}: {
  readonly items: readonly T[];
  readonly label: string;
  readonly size?: number;
  readonly children: (visible: readonly T[]) => ReactNode;
}) {
  const { visible, before, after } = useMedPages(items, label, size);
  return (
    <>
      {before}
      {children(visible)}
      {after}
    </>
  );
}
