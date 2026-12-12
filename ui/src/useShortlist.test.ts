// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { RetrievalEventsProvider } from "./retrievalEvents";
import { seedRun } from "./retrievalSeed";
import type { ProductSummary, SearchResponse, SearchResultEventRecord } from "./types";
import { boardProductIds, useShortlist } from "./useShortlist";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function receipt(productId: number, ranks: Partial<SearchResultEventRecord>): SearchResultEventRecord {
  return {
    product_id: productId, result_rank: 50, fts_rank: null, fuzzy_rank: null, semantic_rank: null,
    fused_rank: null, rerank_rank: null, scores: {}, provenance: {}, ...ranks,
  };
}

describe("boardProductIds", () => {
  it("takes each order's first five and the wanted product the shortlist holds", () => {
    const receipts = Array.from({ length: 20 }, (_, index) =>
      receipt(index + 1, { semantic_rank: index + 1, fused_rank: index + 1, result_rank: index + 1 }));
    receipts.push(receipt(90, { fuzzy_rank: 1, fused_rank: 30, result_rank: 30 }));
    expect(boardProductIds(receipts, 18).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 18, 90]);
    expect(boardProductIds(receipts, 999)).not.toContain(999);
  });
});

describe("useShortlist", () => {
  it("keeps the page's own products and ranks the rest from their saved receipts", async () => {
    const shown = seedRun.results.slice(0, 2);
    const response = { ...seedRun, results: shown };
    const below = { ...structuredClone(seedRun.results[0]), product_id: 777, title: "Below the page", signals: null } as ProductSummary;
    vi.spyOn(api, "retrievalEvent").mockResolvedValue({
      run: {} as never,
      candidates: [
        receipt(shown[0].product_id, { semantic_rank: 1, fused_rank: 1, result_rank: 1 }),
        receipt(shown[1].product_id, { semantic_rank: 2, fused_rank: 2, result_rank: 2 }),
        receipt(777, { fuzzy_rank: 1, fused_rank: 9, rerank_rank: 14, result_rank: 14, scores: { fuzzy: 0.4 } }),
      ],
    });
    const detail = vi.spyOn(api, "product");
    const batch = vi.spyOn(api, "retrievalEventProducts").mockResolvedValue({ search_event_id: seedRun.search_event_id, products: [below] });
    const { result } = renderHook(() => useShortlist(response, null));
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).not.toBeNull());
    // Summaries in one batch of the search's own candidates; no detail page, no evidence write.
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith(seedRun.search_event_id, [777]);
    expect(detail).not.toHaveBeenCalled();
    expect(result.current!.filter((item) => shown.includes(item))).toHaveLength(2);
    const loaded = result.current!.find((item) => item.product_id === 777)!;
    expect(loaded.signals).toMatchObject({
      fuzzy: { rank: 1, raw_score: 0.4 }, fts: { rank: null }, pre_rerank_rank: 9, final_rank: 14,
    });
  });

  it("stays null when the saved shortlist cannot be read, so the board ranks the page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(api, "retrievalEvent").mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useShortlist(seedRun, null));
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(result.current).toBeNull();
    expect(String(warn.mock.calls[0][0])).toContain(seedRun.search_event_id);
  });
});

describe("useShortlist under one provider: one event read and one batch per search", () => {
  /** Twelve leaders below the page, six from full-text search and six from fuzzy matching. */
  function saved(eventId: string): { response: SearchResponse; candidates: SearchResultEventRecord[]; below: ProductSummary[] } {
    const shown = seedRun.results.slice(0, 2);
    const ids = Array.from({ length: 12 }, (_, index) => 900 + index);
    const candidates = [
      receipt(shown[0].product_id, { semantic_rank: 1, fused_rank: 1, result_rank: 1 }),
      receipt(shown[1].product_id, { semantic_rank: 2, fused_rank: 2, result_rank: 2 }),
      ...ids.map((id, index) => receipt(id, index < 6
        ? { fts_rank: index + 1, fused_rank: 10 + index, result_rank: 10 + index }
        : { fuzzy_rank: index - 5, fused_rank: 20 + index, result_rank: 20 + index })),
    ];
    const below = ids.map((id) => ({ ...structuredClone(seedRun.results[0]), product_id: id, title: `Leader ${id}`, signals: null }) as ProductSummary);
    return { response: { ...seedRun, search_event_id: eventId, results: shown }, candidates, below };
  }
  const wrapper = ({ children }: { children: ReactNode }) => createElement(RetrievalEventsProvider, null, children);

  it("reads the event once and the summaries once, and a second board asks nothing new", async () => {
    const first = saved("event-one");
    const event = vi.spyOn(api, "retrievalEvent").mockResolvedValue({ run: {} as never, candidates: first.candidates });
    const batch = vi.spyOn(api, "retrievalEventProducts").mockImplementation(async (id, ids) => ({
      search_event_id: id, products: first.below.filter((product) => ids.includes(product.product_id)),
    }));
    const detail = vi.spyOn(api, "product");
    const { result, rerender } = renderHook(({ glance }) => ({
      race: useShortlist(first.response, null, 8),
      glance: useShortlist(glance ? first.response : null, null, 5),
    }), { wrapper, initialProps: { glance: false } });
    await waitFor(() => expect(result.current.race).not.toBeNull());
    expect(event).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);

    rerender({ glance: true });
    await waitFor(() => expect(result.current.glance).not.toBeNull());
    expect(event).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(detail).not.toHaveBeenCalled();
    expect(result.current.glance!.map((product) => product.product_id)).toEqual(expect.arrayContaining([900, 906]));
  });

  it("reads a different search afresh", async () => {
    const first = saved("event-one");
    const second = saved("event-two");
    const event = vi.spyOn(api, "retrievalEvent").mockImplementation(async (id) => ({
      run: {} as never, candidates: (id === "event-one" ? first : second).candidates,
    }));
    const batch = vi.spyOn(api, "retrievalEventProducts").mockImplementation(async (id, ids) => ({
      search_event_id: id, products: first.below.filter((product) => ids.includes(product.product_id)),
    }));
    const { result, rerender } = renderHook(({ response }) => useShortlist(response, null, 8), {
      wrapper, initialProps: { response: first.response },
    });
    await waitFor(() => expect(result.current).not.toBeNull());
    rerender({ response: second.response });
    await waitFor(() => expect(event).toHaveBeenCalledWith("event-two"));
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(2));
    expect(batch.mock.calls[1][0]).toBe("event-two");
  });

  it("asks again after a failed batch instead of keeping the failure", async () => {
    const first = saved("event-one");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(api, "retrievalEvent").mockResolvedValue({ run: {} as never, candidates: first.candidates });
    const batch = vi.spyOn(api, "retrievalEventProducts").mockRejectedValueOnce(new Error("offline")).mockImplementation(async (id, ids) => ({
      search_event_id: id, products: first.below.filter((product) => ids.includes(product.product_id)),
    }));
    const { result, rerender } = renderHook(({ top }) => useShortlist(first.response, null, top), { wrapper, initialProps: { top: 8 } });
    await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
    expect(result.current).toBeNull();
    rerender({ top: 5 });
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(batch).toHaveBeenCalledTimes(2);
  });
});
