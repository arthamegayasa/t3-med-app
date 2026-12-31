/**
 * T3 Med: one test's results over time. The line is an SVG stretched to the plot; dots and
 * labels are positioned in percent over it, so the chart follows the panel's width without
 * being measured and its text keeps its size.
 */
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type PointerEvent, type ReactNode, useState } from "react";
import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";
import { formatDay } from "./medLogic";
import {
  chartGeometry,
  type ChartGeometry,
  describeSeries,
  type LabPoint,
  type LabSeries,
  notOnChartLabel,
} from "./medPanelLogic";

// Past this many points the value labels would run into each other; the table has every value.
const MAX_LABELLED_POINTS = 6;
const MAX_INDIVIDUAL_POINTS = 50;

const dayWithYear = (isoDate: string) => formatDay(isoDate, "");

/** A point in full: the day, the result as written, the converted number when there is one. */
function pointTitle(point: LabPoint, unit: string): string {
  const value = point.converted
    ? `${point.value} ${unit} (written ${point.written})`
    : point.written;
  return `${dayWithYear(point.collected)}: ${value}, ${point.draft ? "draft" : "verified"}`;
}

function LegendItem({ swatch, children }: { readonly swatch: string; readonly children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn("shrink-0", swatch)} />
      {children}
    </span>
  );
}

type PlotPoints = ChartGeometry["points"];

// The horizontal axis is elapsed time. Pick an actual collection date, even across long gaps.
function nearestReading(points: PlotPoints, x: number) {
  let low = 0;
  let high = points.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (points[mid]!.x < x) low = mid + 1;
    else high = mid;
  }
  return low > 0 && x - points[low - 1]!.x <= points[low]!.x - x ? low - 1 : low;
}

// Keep the SVG outside the cursor's state updates. The two buttons also let a touch
// user reach adjacent observations that share the same screen pixel.
function InspectablePlot({
  name,
  points,
  unit,
  children,
}: {
  readonly name: string;
  readonly points: PlotPoints;
  readonly unit: string;
  readonly children: ReactNode;
}) {
  const last = points.length - 1;
  const [position, setPosition] = useState(last);
  const index = Math.min(last, position);
  const point = points[index]!;
  const reading = pointTitle(point, unit);
  const detail = `${index + 1} of ${points.length} · ${reading}${point.baseline ? " · baseline" : ""}`;
  function inspect(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width > 0) setPosition(nearestReading(points, (100 * (event.clientX - left)) / width));
  }
  return (
    <div className="relative">
      {children}
      <div
        role="slider"
        tabIndex={0}
        aria-label={`Inspect ${name} results`}
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={index + 1}
        aria-valuetext={detail}
        className="absolute inset-x-7 top-6 h-28 cursor-crosshair touch-pan-y rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onPointerDown={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          inspect(event);
        }}
        onPointerMove={inspect}
        onKeyDown={(event) => {
          const targets: Record<string, number> = {
            ArrowLeft: index - 1,
            ArrowDown: index - 1,
            ArrowRight: index + 1,
            ArrowUp: index + 1,
            Home: 0,
            End: last,
            PageUp: index + 10,
            PageDown: index - 10,
          };
          const target = targets[event.key];
          if (target === undefined) return;
          event.preventDefault();
          setPosition(Math.max(0, Math.min(target, last)));
        }}
      >
        <span
          aria-hidden
          className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-info ring-2 ring-background"
          style={{ left: `${point.x}%`, top: `${point.y}%` }}
        />
      </div>
      <div className="mt-3 flex items-center gap-2 px-1">
        <Button
          variant="outline"
          size="icon-xl"
          aria-label="Previous result"
          disabled={index === 0}
          onClick={() => setPosition(index - 1)}
        >
          <ChevronLeftIcon aria-hidden />
        </Button>
        <span
          role="status"
          className="min-w-0 flex-1 text-center text-xs wrap-anywhere tabular-nums"
        >
          {detail}
        </span>
        <Button
          variant="outline"
          size="icon-xl"
          aria-label="Next result"
          disabled={index === last}
          onClick={() => setPosition(index + 1)}
        >
          <ChevronRightIcon aria-hidden />
        </Button>
      </div>
    </div>
  );
}

export function MedLabChart({
  name,
  series,
}: {
  readonly name: string;
  readonly series: LabSeries;
}) {
  const { points, baselineY } = chartGeometry(series);
  const first = points[0];
  const last = points.at(-1);
  const labelled = points.length <= MAX_LABELLED_POINTS;
  const hasDraft = points.some((point) => point.draft);
  const hasVerified = points.some((point) => !point.draft);
  const baseline = points.find((point) => point.baseline);
  const notOnChart = notOnChartLabel(series);
  const dense = points.length > MAX_INDIVIDUAL_POINTS;
  const description = describeSeries(
    name,
    series,
    dense ? "Use the slider to inspect each result." : undefined,
  );
  const plot = (
    <div role="img" aria-label={description} className="px-7 pt-6 pb-5">
      <div className="relative h-28">
        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
        >
          <line
            x1="-6"
            x2="106"
            y1={baselineY}
            y2={baselineY}
            vectorEffect="non-scaling-stroke"
            className="stroke-muted-foreground/50"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          {dense ? (
            <path
              d={points.map((point, i) => `${i === 0 ? "M" : "L"}${point.x} ${point.y}`).join(" ")}
              fill="none"
              vectorEffect="non-scaling-stroke"
              className="stroke-info"
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : (
            points.slice(1).map((point, index) => {
              const previous = points[index];
              return previous === undefined ? null : (
                <line
                  key={point.id}
                  x1={previous.x}
                  y1={previous.y}
                  x2={point.x}
                  y2={point.y}
                  vectorEffect="non-scaling-stroke"
                  className="stroke-info"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray={point.draft ? "4 4" : undefined}
                />
              );
            })
          )}
        </svg>
        {!dense &&
          points.map((point, index) => (
            <Tooltip key={point.id}>
              <TooltipTrigger
                render={
                  <span
                    // Positions come from the data, so they cannot be classes.
                    style={{ left: `${point.x}%`, top: `${point.y}%` }}
                    className={cn(
                      "absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background",
                      point.draft ? "border-2 border-info bg-background" : "bg-info",
                    )}
                  />
                }
              >
                {labelled || index === 0 || index === points.length - 1 ? (
                  <span
                    aria-hidden
                    className="absolute bottom-full left-1/2 mb-1 -translate-x-1/2 font-medium text-foreground text-xs tabular-nums"
                  >
                    {point.label}
                  </span>
                ) : null}
              </TooltipTrigger>
              <TooltipPopup side="top">{pointTitle(point, series.unit)}</TooltipPopup>
            </Tooltip>
          ))}
        <div
          aria-hidden
          className="absolute inset-x-0 top-full mt-2 flex justify-between text-muted-foreground text-xs tabular-nums"
        >
          {first === undefined || last === undefined ? null : first.collected === last.collected ? (
            <span className="mx-auto">{dayWithYear(first.collected)}</span>
          ) : (
            <>
              <span className="-ml-5">{dayWithYear(first.collected)}</span>
              <span className="-mr-5">{dayWithYear(last.collected)}</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-2">
      {dense ? (
        <InspectablePlot key={first?.id} name={name} points={points} unit={series.unit}>
          {plot}
        </InspectablePlot>
      ) : (
        plot
      )}
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2.5 text-muted-foreground text-xs">
        {hasVerified ? (
          <LegendItem swatch="size-2 rounded-full bg-info">Verified</LegendItem>
        ) : null}
        {hasDraft ? (
          <LegendItem swatch="size-2 rounded-full border-2 border-info">Draft</LegendItem>
        ) : null}
        {baseline === undefined ? null : (
          <LegendItem swatch="w-4 border-muted-foreground/50 border-t border-dashed">
            {`Baseline ${baseline.label} ${series.unit}`}
          </LegendItem>
        )}
      </figcaption>
      {notOnChart === null ? null : (
        <p className="m-0 px-2.5 text-muted-foreground text-xs">{notOnChart}</p>
      )}
    </figure>
  );
}
