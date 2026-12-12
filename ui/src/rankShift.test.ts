import { describe, expect, it } from "vitest";
import { RACE_ROWS } from "./components/playground/RankRace";
import {
  buildRankShift,
  calculation,
  categoryNoun,
  compareRows,
  defaultFollow,
  movementSentence,
  partnerFor,
  shortName,
  type RankShift,
  type ShiftOptions,
} from "./rankShift";
import type { ProductSummary, SearchResultEventRecord } from "./types";

const idAt = (combined: number) => 1000 + combined;

/**
 * A saved shortlist whose products are named by their combined rank. `finalTop` lists the
 * combined ranks of the final order's first rows; the rest keep their combined order after them.
 */
function pool(finalTop: number[], size = 50): SearchResultEventRecord[] {
  const rest = Array.from({ length: size }, (_, index) => index + 1).filter(
    (rank) => !finalTop.includes(rank),
  );
  return [...finalTop, ...rest].map((combined, index) => ({
    product_id: idAt(combined),
    result_rank: index + 1,
    fused_rank: combined,
    fts_rank: null,
    fuzzy_rank: null,
    semantic_rank: combined,
    rerank_rank: index + 1,
    scores: { rrf: 0.0143, rerank: 0.857 },
    provenance: { channels: { semantic: { rrf_contribution: 0.01429 } } },
  }));
}

const SHIFTED = [1, 4, 2, 21, 3, 8, 22, 47];
const options: ShiftOptions = {
  windowRows: RACE_ROWS,
  rerankApplied: true,
  followId: null,
  noun: "monitor",
};

function ready(
  candidates: SearchResultEventRecord[],
  changes: Partial<ShiftOptions> = {},
): RankShift {
  const shift = buildRankShift(candidates, { ...options, ...changes });
  if (shift.status !== "ready") throw new Error(`expected a drawable order, got: ${shift.reason}`);
  return shift;
}

describe("buildRankShift", () => {
  it("lists the final window with each product's combined rank and its change", () => {
    const shift = ready(pool(SHIFTED));
    expect(shift.window).toBe(8);
    expect(shift.right.map((row) => [row.final, row.combined, row.change, row.direction])).toEqual([
      [1, 1, 0, "same"],
      [2, 4, 2, "up"],
      [3, 2, -1, "down"],
      [4, 21, 17, "up"],
      [5, 3, -2, "down"],
      [6, 8, 2, "up"],
      [7, 22, 15, "up"],
      [8, 47, 39, "up"],
    ]);
  });

  it("collapses a run of unnamed combined ranks and keeps true labels below the window", () => {
    const shift = ready(pool(SHIFTED));
    expect(shift.left).toEqual([
      { kind: "product", rank: 1, productId: idAt(1) },
      { kind: "product", rank: 2, productId: idAt(2) },
      { kind: "product", rank: 3, productId: idAt(3) },
      { kind: "product", rank: 4, productId: idAt(4) },
      { kind: "others", from: 5, to: 7, count: 3 },
      { kind: "product", rank: 8, productId: idAt(8) },
      { kind: "gap", from: 9, to: 20 },
      { kind: "product", rank: 21, productId: idAt(21) },
      { kind: "product", rank: 22, productId: idAt(22) },
      { kind: "gap", from: 23, to: 46 },
      { kind: "product", rank: 47, productId: idAt(47) },
    ]);
  });

  it("shows a single unnamed combined rank as one other product", () => {
    const shift = ready(pool([1, 2, 4, 5, 6, 7, 8, 9]));
    expect(shift.left[2]).toEqual({ kind: "other", rank: 3 });
  });

  it("connects each final-window product's rows by slot", () => {
    const shift = ready(pool(SHIFTED));
    expect(shift.lines.find((line) => line.productId === idAt(21))).toEqual({
      productId: idAt(21),
      leftSlot: 7,
      rightSlot: 3,
    });
    expect(shift.lines).toHaveLength(8);
  });

  it("draws an unchanged order with no change anywhere", () => {
    const shift = ready(pool([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(shift.right.every((row) => row.direction === "same" && row.change === 0)).toBe(true);
    expect(shift.left.every((entry) => entry.kind === "product")).toBe(true);
  });

  it("draws a decline as a negative change", () => {
    const shift = ready(pool([2, 3, 4, 5, 6, 7, 8, 1]));
    expect(shift.right.at(-1)).toMatchObject({
      productId: idAt(1),
      combined: 1,
      final: 8,
      change: -7,
      direction: "down",
    });
  });

  it("uses the pool as the window when it is shorter", () => {
    const shift = ready(pool([2, 1, 3], 3));
    expect(shift.window).toBe(3);
    expect(shift.right).toHaveLength(3);
    expect(shift.left.every((entry) => entry.kind === "product")).toBe(true);
  });

  it("reads reranking off as the combined order with no changes", () => {
    const shift = ready(pool([1, 2, 3, 4, 5, 6, 7, 8]), { rerankApplied: false });
    expect(shift.rerankApplied).toBe(false);
    expect(shift.right.every((row) => row.direction === "same")).toBe(true);
  });

  it("pins a followed product beyond the window at its true rank, with a gap marker", () => {
    const shift = ready(pool(SHIFTED), { followId: idAt(10) });
    expect(shift.pinned).toMatchObject({
      gap: { from: 9, to: 12 },
      row: { final: 13, combined: 10 },
    });
    expect(shift.left).toContainEqual({ kind: "product", rank: 10, productId: idAt(10) });
    expect(shift.left).toContainEqual({ kind: "gap", from: 9, to: 9 });
    expect(shift.lines.find((line) => line.productId === idAt(10))?.rightSlot).toBe(9);
  });

  it("names a followed product that is inside the combined window but outside the final one", () => {
    const shift = ready(pool(SHIFTED), { followId: idAt(5) });
    expect(shift.left).toContainEqual({ kind: "product", rank: 5, productId: idAt(5) });
    expect(shift.left).toContainEqual({ kind: "others", from: 6, to: 7, count: 2 });
    expect(shift.pinned?.row).toMatchObject({ combined: 5, final: 9, direction: "down" });
  });

  it("ignores a followed product that is not in the pool", () => {
    const shift = ready(pool(SHIFTED), { followId: 5 });
    expect(shift.followed).toBeNull();
    expect(shift.pinned).toBeNull();
  });

  it("marks the products the view names", () => {
    const shift = ready(pool(SHIFTED), { followId: idAt(10) });
    expect(shift.namedIds).toHaveLength(9);
    expect(shift.namedIds).toContain(idAt(10));
  });
});

describe("buildRankShift on an inconsistent receipt", () => {
  const unavailable = (
    candidates: SearchResultEventRecord[],
    changes: Partial<ShiftOptions> = {},
  ) => {
    const shift = buildRankShift(candidates, { ...options, ...changes });
    expect(shift.status).toBe("unavailable");
    return shift.status === "unavailable" ? shift.reason : "";
  };

  it("rejects a duplicate final rank at the window's edge", () => {
    const rows = pool(SHIFTED);
    rows[8].result_rank = 8;
    expect(unavailable(rows)).toContain("final rank");
  });

  it("rejects a missing first final rank", () => {
    const rows = pool(SHIFTED).filter((row) => row.result_rank !== 1);
    expect(unavailable(rows)).toContain("#1");
  });

  it("rejects a duplicate combined rank", () => {
    const rows = pool(SHIFTED);
    rows[2].fused_rank = rows[1].fused_rank;
    expect(unavailable(rows)).toContain("combined rank");
  });

  it("rejects a final-window row with no combined rank", () => {
    const rows = pool(SHIFTED);
    rows[3].fused_rank = null;
    expect(unavailable(rows)).toContain("combined rank");
  });

  it("rejects a followed product with no combined rank", () => {
    const rows = pool(SHIFTED);
    rows[20].fused_rank = null;
    expect(unavailable(rows, { followId: rows[20].product_id })).toContain("combined rank");
  });

  it("rejects an empty receipt", () => {
    expect(unavailable([])).toContain("no candidates");
  });

  it("rejects reranking off when the saved combined and final positions differ", () => {
    expect(unavailable(pool(SHIFTED), { rerankApplied: false })).toContain("differ");
  });

  it("rejects a combined rank missing inside the window instead of drawing it as another", () => {
    const rows = pool(SHIFTED).filter((row) => row.fused_rank !== 5);
    expect(unavailable(rows)).toContain("combined rank #5");
  });
});

describe("movementSentence", () => {
  const row = (combined: number, final: number) => {
    const shift = ready(pool(SHIFTED), { followId: idAt(combined) });
    expect(shift.followed?.final).toBe(final);
    return shift.followed as NonNullable<RankShift["followed"]>;
  };
  const record = (found: Array<"fts" | "fuzzy" | "semantic">) => ({
    fts_rank: found.includes("fts") ? 3 : null,
    fuzzy_rank: found.includes("fuzzy") ? 4 : null,
    semantic_rank: found.includes("semantic") ? 10 : null,
  });

  it("says how far reranking moved the product and how many searches found it", () => {
    expect(movementSentence(row(21, 4), record(["semantic"]), true, "monitor"))
      .toBe("Reranking moved this monitor up 17 places. One search found it.");
    expect(movementSentence(row(2, 3), record(["fts", "semantic"]), true, "monitor"))
      .toBe("Reranking moved this monitor down 1 place. Two searches found it.");
    expect(movementSentence(row(1, 1), record(["fts", "fuzzy", "semantic"]), true, "monitor"))
      .toBe("This monitor led the combined list and stayed first. All three searches found it.");
  });

  it("says reranking did not run instead of describing a move", () => {
    expect(movementSentence(row(1, 1), record(["semantic"]), false, "monitor"))
      .toBe("Reranking did not run, so this monitor kept its combined position. One search found it.");
  });

  it("names an unmoved product below first by its position", () => {
    const shift = ready(pool([2, 1, 3, 4, 5, 6, 7, 8]), { followId: idAt(3) });
    expect(movementSentence(shift.followed as NonNullable<RankShift["followed"]>, record(["fts"]), true, "monitor"))
      .toBe("Reranking left this monitor at #3. One search found it.");
  });
});

describe("defaultFollow and partnerFor", () => {
  it("follows the mission's first target found in the pool, else final #1", () => {
    const rows = pool(SHIFTED);
    expect(defaultFollow(rows, [999, idAt(21)])).toBe(idAt(21));
    expect(defaultFollow(rows, [999])).toBe(idAt(1));
    expect(defaultFollow(rows, [])).toBe(idAt(1));
  });

  it("pairs a product with the final-window product that moved up the most", () => {
    const shift = ready(pool(SHIFTED));
    expect(partnerFor(shift, idAt(21))).toBe(idAt(47));
    expect(partnerFor(shift, idAt(47))).toBe(idAt(21));
  });

  it("falls back to final #1, or #2 for the leader, when nothing moved up", () => {
    const flat = ready(pool([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(partnerFor(flat, idAt(5))).toBe(idAt(1));
    expect(partnerFor(flat, idAt(1))).toBe(idAt(2));
  });
});

describe("categoryNoun", () => {
  it("singularizes the last word of the category key and falls back to product", () => {
    expect(categoryNoun("monitor")).toBe("monitor");
    expect(categoryNoun("over-ear-headphones")).toBe("headphone");
    expect(categoryNoun(undefined)).toBe("product");
    expect(categoryNoun("")).toBe("product");
  });
});

describe("calculation", () => {
  it("reports the saved contributions, total and rerank score without computing any", () => {
    const row = { ...pool(SHIFTED)[3], semantic_rank: 10, fts_rank: null };
    const result = calculation(row, { k: 60, rerankApplied: true });
    expect(result.lines).toEqual([
      { source: "semantic", rank: 10, formula: "1 / (60 + 10)", saved: "0.01429" },
    ]);
    expect(result.total).toBe("0.01430");
    expect(result.rerank).toEqual({ kind: "score", text: "0.857" });
  });

  it("reads a row with no provenance as not saved", () => {
    const row = { ...pool(SHIFTED)[0], provenance: null } as unknown as SearchResultEventRecord;
    const calc = calculation(row, { k: 60, rerankApplied: true });
    expect(calc.lines.map((line) => line.saved)).toEqual([null]);
  });

  it("says a missing saved value was not saved", () => {
    const row = { ...pool(SHIFTED)[3], scores: {}, provenance: {}, semantic_rank: 4 };
    const result = calculation(row, { k: null, rerankApplied: true });
    expect(result.lines[0]).toEqual({ source: "semantic", rank: 4, formula: null, saved: null });
    expect(result.total).toBeNull();
    expect(result.rerank).toEqual({ kind: "missing" });
    expect(calculation(row, { k: 60, rerankApplied: false }).rerank).toEqual({ kind: "off" });
  });
});

describe("compareRows", () => {
  const product = (id: number, specs: ProductSummary["specs"]) =>
    ({ product_id: id, specs }) as ProductSummary;
  const left = product(1, {
    resolution: { value: "3840x2160", source: "listing", quote: "4K" },
    usb_c_power_w: { value: 90, source: "listing", quote: "90W" },
  });
  const right = product(2, { resolution: { value: "2560x1440", source: "title", quote: "1440p" } });

  it("builds one row per requirement the query states, from each product's own specs", () => {
    const { requirements, rows } = compareRows("4K monitor with 90W charging", [left, right]);
    expect(requirements).toEqual(["90W charging", "4K, 3840 × 2160"]);
    expect(rows.map((row) => row.key)).toEqual(["usb_c_power_w", "resolution"]);
    expect(rows[0].cells.map((cell) => cell.status)).toEqual(["met", "not_stated"]);
    expect(rows[1].cells.map((cell) => [cell.text, cell.status])).toEqual([
      ["3840 × 2160", "met"],
      ["2560 × 1440", "not_met"],
    ]);
  });

  it("has no rows when the query states no requirement", () => {
    expect(compareRows("a good monitor", [left, right])).toEqual({ requirements: [], rows: [] });
  });
});

describe("shortName", () => {
  const listing = (title: string, brand = "", model = ""): ProductSummary =>
    ({ title, brand, model, source_dataset: "reviews-2023-v2" }) as ProductSummary;

  it("keeps a listing's words up to its first model-like token, at most three", () => {
    const names = [
      'Dell UltraSharp U2720Q 27" LCD LED Monitor - 3840 x 2160 4K',
      "SAMSUNG S80A Computer Monitor, 27 Inch 4K , Vertical , USB C",
      "ViewSonic VG2756-4K 27 Inch IPS 4K Docking Monitor with Integrated USB 3.2",
      'Acer CB273U bemipruzx 27" WQHD 2560 x 1440 IPS Professional',
      "INNOCN 27 Inch 4K Monitor Computer UHD 3840 x 2160 LCD IPS",
      'ASUS ProArt Display PA27UCX-K 27" 4K HDR Mini LED PC Monitor',
      'Dell UltraSharp 27" 4K UHD (3840 x 2160) IPS Anti-Glare',
    ].map((title) => shortName(listing(title)));
    expect(names).toEqual([
      "Dell UltraSharp U2720Q",
      "SAMSUNG S80A",
      "ViewSonic VG2756-4K",
      "Acer CB273U",
      "INNOCN 27 Inch",
      "ASUS ProArt Display",
      "Dell UltraSharp 27″",
    ]);
  });

  it("uses brand and model for a product without a source listing", () => {
    expect(shortName({ title: "x", brand: "Acme", model: "M21", source_dataset: null } as ProductSummary))
      .toBe("Acme M21");
  });
});
