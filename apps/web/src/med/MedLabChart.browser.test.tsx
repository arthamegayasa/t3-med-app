import "~/index.css";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { MedLabChart } from "./MedLabChart";
import type { LabSeries } from "./medPanelLogic";

function chart(count: number, name = "Synthetic", gap = 0) {
  const series: LabSeries = {
    unit: "mg/dL",
    notNumeric: 0,
    notConverted: 0,
    points: Array.from({ length: count }, (_, i) => ({
      id: name + i,
      collected: new Date(Date.UTC(1990, 0, 1 + i + (i === 0 ? 0 : gap)))
        .toISOString()
        .slice(0, 10),
      value: i === 1 ? 123.456789 : i + 100,
      label: i === 1 ? "123.46" : String(i + 100),
      written: i === 1 ? "3.192 mmol/L" : i + 100 + " mg/dL",
      converted: i === 1,
      draft: false,
      baseline: i === 0,
    })),
  };
  return (
    <div className="w-[280px]">
      <MedLabChart name={name} series={series} />
    </div>
  );
}

it("keeps individual labels and a full accessible description on a small chart", async () => {
  await using screen = await render(chart(3));
  expect(screen.getByRole("slider").query()).toBeNull();
  await expect.element(screen.getByText("123.46")).toBeVisible();
  expect(screen.getByRole("img").element().getAttribute("aria-label")).toBe(
    "Synthetic in mg/dL: 100 on 1 Jan 1990 (baseline, verified), 123.46 on 2 Jan 1990 (verified), 102 on 3 Jan 1990 (verified).",
  );
});

it("snaps across a long gap to the nearer collection date without inventing a reading", async () => {
  await using screen = await render(chart(101, "Irregular", 500));
  const slider = screen.getByRole("slider");
  await slider.click();
  await expect.element(slider).toHaveAttribute("aria-valuenow", "2");
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("2 of 101 · 17 May 1991: 123.456789 mg/dL (written 3.192 mmol/L), verified");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(slider).toHaveAttribute("aria-valuenow", "1");
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("1 of 101 · 1 Jan 1990: 100 mg/dL, verified · baseline");
});

it("keeps every measured vertex in one path and makes exact readings available without per-point controls", async () => {
  const count = 10_001;
  await using screen = await render(chart(count));
  const figure = screen.getByRole("figure").element();
  expect(figure.querySelectorAll("*").length).toBeLessThan(60);
  const paths = screen.getByRole("img").element().querySelectorAll("svg path");
  expect(paths).toHaveLength(1);
  expect(paths[0]?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(count);
  const image = screen.getByRole("img").element();
  expect(image.getAttribute("aria-label")).toContain(count + " verified results");
  expect(image.getAttribute("aria-label")?.length).toBeLessThan(220);
  const slider = screen.getByRole("slider", { name: "Inspect Synthetic results" });
  (slider.element() as HTMLElement).focus();
  await userEvent.keyboard("{Home}{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuenow", "2");
  expect(slider.element().getAttribute("aria-valuetext")).toContain(
    "2 Jan 1990: 123.456789 mg/dL (written 3.192 mmol/L)",
  );
  await userEvent.keyboard("{End}");
  await expect.element(slider).toHaveAttribute("aria-valuenow", String(count));
  await slider.click();
  await expect.element(slider).toHaveAttribute("aria-valuenow", String(Math.ceil(count / 2)));
  await screen.getByRole("button", { name: "Previous result" }).click();
  await expect.element(slider).toHaveAttribute("aria-valuenow", String(Math.floor(count / 2)));
  expect(figure.scrollWidth).toBeLessThanOrEqual(figure.clientWidth + 1);
  await screen.rerender(chart(80, "Another"));
  await expect
    .element(screen.getByRole("slider", { name: "Inspect Another results" }))
    .toHaveAttribute("aria-valuenow", "80");
});
