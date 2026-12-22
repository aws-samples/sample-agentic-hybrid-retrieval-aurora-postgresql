// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProductSummary, SearchResponse } from "../types";
import { MethodBoard } from "./MethodBoard";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const product = (id: number, final: number, combined: number, fts: number | null) => ({
  product_id: id, title: `Monitor ${id}`, brand: "", model: "", image_url: null,
  signals: {
    fts: { rank: fts, raw_score: null, rrf_contribution: null },
    fuzzy: { rank: null, raw_score: null, rrf_contribution: null },
    semantic: { rank: final + 9, raw_score: null, rrf_contribution: null },
    rrf_score: 0.01, pre_rerank_rank: combined, pre_rerank_score: 0.01,
    rerank_score: 0.5, rerank_rank: final, final_rank: final, score_semantics: "",
  },
}) as unknown as ProductSummary;

const response = {
  search_event_id: "e", query: "q", applied_filters: {},
  results: Array.from({ length: 10 }, (_, index) => product(index + 1, index + 1, index === 1 ? 30 : index + 1, index === 0 ? 1 : null)),
  diagnostics: { rerank_status: "applied", candidate_counts: { fused_pool: 50 } },
} as unknown as SearchResponse;

function boardAt(width: number, only?: ["fts", "fuzzy", "semantic"], onSelect = vi.fn()) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width } as DOMRect);
  render(<MethodBoard response={response} wantedId={10} only={only} images={new Map()} onSelect={onSelect} />);
  return onSelect;
}

it("draws one table where five columns cannot fit, with every stage's own position", () => {
  const onSelect = boardAt(580);
  const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
  const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((cell) => cell.textContent);
  expect(cells(rows[0])).toEqual(["1", "1", "–", "10", "1", "—"]);
  expect(cells(rows[1]).slice(0, 5)).toEqual(["2", "–", "–", "11", "30"]);
  expect(rows[1].textContent).toContain("up 28");
  fireEvent.click(within(rows[0]).getByRole("button", { name: "Monitor 1" }));
  expect(onSelect).toHaveBeenCalledWith(1);
});

it("adds the wanted product after the first eight when it ranked lower", () => {
  boardAt(580);
  const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
  expect(rows).toHaveLength(9);
  expect(rows[8].getAttribute("data-wanted")).toBe("true");
  expect(rows[8].textContent).toContain("Wanted");
});

it.each([[1284, undefined], [390, undefined], [580, ["fts", "fuzzy", "semantic"]]] as const)(
  "keeps the columns at %ipx with %s", (width, only) => {
    boardAt(width, only as ["fts", "fuzzy", "semantic"] | undefined);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("article").length).toBe(only ? 3 : 5);
  },
);
