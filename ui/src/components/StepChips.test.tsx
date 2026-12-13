// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { SearchResponse, ToolTraceStep } from "../types";
import { StepChips, agentChips, searchChips } from "./StepChips";

afterEach(cleanup);

const response = (rerank: "applied" | "disabled") => ({
  results: new Array(12).fill(null),
  diagnostics: {
    rerank_status: rerank,
    candidate_counts: { fts_in_pool: 3, fuzzy_in_pool: 0, semantic_in_pool: 42, fused_pool: 50 },
    stage_timings_ms: { postgresql_retrieval: 161.4, rerank: 1827 },
  },
}) as unknown as SearchResponse;

const step = (sequence: number, tool: string, outcome: ToolTraceStep["outcome"], latency: number | null): ToolTraceStep => ({
  sequence, tool, outcome, latency_ms: latency, detail: tool, retrieval_run_id: null, result_count: null, arguments: {},
});

it("reads a search as the pipeline ran it, from its own counts and timings", () => {
  const chips = searchChips(response("applied"));
  expect(chips.map((chip) => [chip.label, chip.value ?? "", chip.state])).toEqual([
    ["Full-text search", "3", "done"],
    ["Fuzzy matching", "0", "quiet"],
    ["Semantic search", "42", "done"],
    ["Combined (RRF)", "50 · 161 ms", "done"],
    ["Reranked", "1.8 s", "done"],
    ["Shown", "12", "done"],
  ]);
});

it("marks a search as the fault only when the caller holds that verdict", () => {
  expect(searchChips(response("applied")).every((chip) => chip.state !== "fault")).toBe(true);
  const chips = searchChips(response("applied"), "fuzzy");
  expect(chips.filter((chip) => chip.state === "fault").map((chip) => chip.key)).toEqual(["fuzzy"]);
});

it("names the reranker and the shortlist in the chips' titles", () => {
  const applied = { ...response("applied"), diagnostics: { ...response("applied").diagnostics!, rerank_model_id: "cohere.rerank-v3-5:0" } } as SearchResponse;
  const chips = searchChips(applied);
  expect(chips.find((chip) => chip.key === "rerank")?.title).toBe("Cohere Rerank reordered the shortlist of 50");
  expect(chips.find((chip) => chip.key === "combined")?.title).toContain("a shortlist of 50");
});

it("says a search was not reranked rather than showing a time it does not have", () => {
  const rerank = searchChips(response("disabled")).find((chip) => chip.key === "rerank");
  expect(rerank).toMatchObject({ label: "Not reranked", value: undefined, state: "quiet" });
});

it("names each tool call in plain words and keeps denied apart from failed", () => {
  const chips = agentChips([
    step(1, "search_products", "success", 412),
    step(2, "search_products", "error", null),
    step(3, "synthesize_cited_answer", "denied", 90),
  ], "reason", true);
  expect(chips.map((chip) => [chip.label, chip.state])).toEqual([
    ["Search", "done"], ["Search", "failed"], ["Write cited answer", "quiet"], ["Writing the answer", "running"],
  ]);
});

it("shows a refused draft as refused, not failed", () => {
  const refused = { ...step(1, "synthesize_cited_answer", "error", 31176), refused: true };
  const chips = agentChips([refused, step(2, "synthesize_cited_answer", "error", 90)], "reason", false);
  expect(chips.map((chip) => chip.state)).toEqual(["refused", "failed"]);
});

it("draws the chips as one labelled list with arrows between the pipeline's stages", () => {
  render(<StepChips chips={searchChips(response("applied"))} label="How this search ran" />);
  const list = screen.getByRole("list", { name: "How this search ran" });
  expect(within(list).getByText("Semantic search").closest(".step-chip")?.getAttribute("data-state")).toBe("done");
  expect(list.querySelectorAll(".step-chip-then")).toHaveLength(3);
});
