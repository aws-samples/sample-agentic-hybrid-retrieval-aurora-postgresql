import { describe, expect, it } from "vitest";
import { compareIds, placeSentence, targetPlace } from "./retrieveCompare";
import type { RetrievalRunResponse, SearchResultEventRecord } from "./types";

function receipt(productId: number, rank: number, ranks: Partial<SearchResultEventRecord> = {}) {
  return {
    product_id: productId, result_rank: rank, fts_rank: null, fuzzy_rank: null, semantic_rank: rank,
    fused_rank: rank, rerank_rank: rank, scores: {}, provenance: {}, ...ranks,
  } satisfies SearchResultEventRecord;
}

function record(candidates: SearchResultEventRecord[]): RetrievalRunResponse {
  return { run: {} as RetrievalRunResponse["run"], candidates };
}

describe("the typed ID against the listing ID", () => {
  it("marks the two letters a transposition swapped, from the strings themselves", () => {
    const { typed, listing, summary } = compareIds("B0C2WWFCQB", "B0C2WWCFQB");
    expect(typed.map((cell) => cell.char).join("")).toBe("B0C2WWFCQB");
    expect(typed.filter((cell) => cell.differs).map((cell) => cell.char)).toEqual(["F", "C"]);
    expect(listing.filter((cell) => cell.differs).map((cell) => cell.char)).toEqual(["C", "F"]);
    expect(summary).toBe("Two letters switched places.");
  });

  it("calls swapped digits characters, not letters", () => {
    expect(compareIds("AB12", "AB21").summary).toBe("Two characters switched places.");
  });

  it("counts differences that are not a swap", () => {
    expect(compareIds("ABCD", "AXCY").summary).toBe("2 characters differ.");
    expect(compareIds("ABCD", "ABCE").summary).toBe("1 character differs.");
  });

  it("says when the IDs match or differ in length", () => {
    expect(compareIds("ABCD", "ABCD").summary).toBe("The typed ID and the listing ID match.");
    const longer = compareIds("ABC", "ABCD");
    expect(longer.summary).toBe("The typed ID and the listing ID have different lengths.");
    expect(longer.listing.at(-1)).toEqual({ char: "D", differs: true });
  });
});

describe("where the wanted product sits in one saved search", () => {
  const pool = Array.from({ length: 50 }, (_, index) => receipt(100 + index, index + 1));

  it("is missing from the pool when no receipt names it", () => {
    expect(targetPlace(record(pool), 1492978, 10)).toEqual({
      kind: "missing", shortlist: 50, pooled: { fts: 0, fuzzy: 0, semantic: 50 },
    });
  });

  it("reads each search's position, the combined rank and the final rank from its receipt", () => {
    const rows = [receipt(1492978, 1, { fts_rank: null, fuzzy_rank: 1, semantic_rank: null, fused_rank: 3 }), ...pool.slice(1)];
    expect(targetPlace(record(rows), 1492978, 10)).toEqual({
      kind: "shown", shortlist: 50, combined: 3, final: 1,
      sources: { fts: null, fuzzy: 1, semantic: null },
    });
  });

  it("is outside the displayed page when its final rank is past the page", () => {
    const rows = [...pool.slice(0, 11), receipt(1492978, 12, { fused_rank: 30 })];
    expect(targetPlace(record(rows), 1492978, 10)).toMatchObject({ kind: "beyond_page", final: 12, combined: 30 });
  });
});

describe("the sentence under the rank", () => {
  it("names the searches that found it and its finishing place", () => {
    const place = { kind: "shown", shortlist: 50, combined: 3, final: 1, sources: { fts: null, fuzzy: 1, semantic: null } } as const;
    expect(placeSentence(place, "Logitech Zone 900", 10)).toBe(
      "Fuzzy matching brought the Logitech Zone 900 into the shortlist. It finished first.",
    );
  });

  it("joins two searches and gives a true rank past first", () => {
    const place = { kind: "shown", shortlist: 50, combined: 4, final: 6, sources: { fts: 2, fuzzy: null, semantic: 9 } } as const;
    expect(placeSentence(place, "Logitech Zone 900", 10)).toBe(
      "Full-text search and semantic search brought the Logitech Zone 900 into the shortlist. It finished #6.",
    );
  });

  it("says the product never reached reranking when it is missing", () => {
    expect(placeSentence({ kind: "missing", shortlist: 50, pooled: { fts: 0, fuzzy: 0, semantic: 50 } }, "Logitech Zone 900", 10)).toBe(
      "The Logitech Zone 900 is missing from the combined shortlist of 50, so reranking never saw it.",
    );
  });

  it("says a product past the page was found but not shown", () => {
    const place = { kind: "beyond_page", shortlist: 50, combined: 30, final: 12, sources: { fts: null, fuzzy: 4, semantic: null } } as const;
    expect(placeSentence(place, "Logitech Zone 900", 10)).toBe(
      "Fuzzy matching brought the Logitech Zone 900 into the shortlist. It finished #12, outside the 10 shown.",
    );
  });
});
