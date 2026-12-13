// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { seedRun } from "../retrievalSeed";
import type { SearchResponse } from "../types";
import { PipelineStrip } from "./PipelineStrip";
import { searchChips } from "./StepChips";

afterEach(cleanup);

function chips() {
  const strip = screen.getByRole("region", { name: "How this search ran" });
  return [...strip.querySelectorAll("li.step-chip")] as HTMLElement[];
}

describe("PipelineStrip", () => {
  it("shows the same chips as the Playground, read from the response", () => {
    render(<PipelineStrip response={seedRun} />);
    const expected = searchChips(seedRun).map((chip) => `${chip.label}${chip.value ?? ""}`);
    expect(chips().map((chip) => chip.textContent)).toEqual(expected);
    expect(expected[0]).toBe(`Full-text search${seedRun.diagnostics!.candidate_counts.fts_in_pool}`);
    // No explanatory paragraph: the chips and the link are all the strip says.
    expect(screen.getByRole("region", { name: "How this search ran" }).querySelector("p")).toBeNull();
  });

  it("links to this exact saved search in the Playground", () => {
    render(<PipelineStrip response={seedRun} />);
    const link = screen.getByRole("link", { name: /Watch the ranking change in the Playground/ });
    expect(new URL(link.getAttribute("href")!, "http://x").searchParams.get("event"))
      .toBe(seedRun.search_event_id);
  });

  it("marks a search with nothing in the pool as hollow, and a fault only when told", () => {
    const empty: SearchResponse = {
      ...seedRun,
      diagnostics: {
        ...seedRun.diagnostics!,
        candidate_counts: { ...seedRun.diagnostics!.candidate_counts, fuzzy_in_pool: 0 },
      },
    };
    const { rerender } = render(<PipelineStrip response={empty} />);
    expect(within(chips()[1]).getByText("0")).toBeTruthy();
    expect(chips()[1].dataset.state).toBe("quiet");
    rerender(<PipelineStrip response={empty} faultArm="fuzzy" />);
    expect(chips()[1].dataset.state).toBe("fault");
    expect(chips()[0].dataset.state).not.toBe("fault");
  });

  it("says so when the request was not reranked, without inventing a timing", () => {
    const plain: SearchResponse = {
      ...seedRun,
      diagnostics: { ...seedRun.diagnostics!, rerank_status: "disabled", stage_timings_ms: {} },
    };
    render(<PipelineStrip response={plain} />);
    expect(chips().map((chip) => chip.textContent)).toContain("Not reranked");
    expect(chips().find((chip) => chip.textContent === "Not reranked")).toBeTruthy();
  });
});
