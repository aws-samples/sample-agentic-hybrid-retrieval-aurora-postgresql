import {
  pickName,
  requirementsFrom,
  type Requirement,
} from "./components/ask-mosaic/comparison";
import { formatAttributeLabel, formatRrf, SPEC_ORDER, specFacts } from "./format";
import type { ProductSummary, SearchResultEventRecord } from "./types";

/**
 * The order change between Aurora's combined list and the reranked list, drawn from one
 * saved search's receipt. Every number is a saved rank or score; a receipt that cannot
 * support the picture yields `unavailable` instead of a guess.
 */

export type SourceKey = "fts" | "fuzzy" | "semantic";
export const SOURCE_KEYS: SourceKey[] = ["fts", "fuzzy", "semantic"];
export type Direction = "up" | "down" | "same";

/** One product with its combined and final rank; change is combined minus final. */
export interface ShiftRow {
  productId: number;
  final: number;
  combined: number;
  change: number;
  direction: Direction;
}

/**
 * One entry of the combined column. Inside the window every rank keeps its own slot, so a
 * run of unnamed ranks spans as many slots as it holds; below the window only the products
 * that reached the final order appear, at their true ranks.
 */
export type LeftEntry =
  | { kind: "product"; rank: number; productId: number }
  | { kind: "other"; rank: number }
  | { kind: "others"; from: number; to: number; count: number };

/** How many row slots an entry of the combined column occupies. */
export const slotSpan = (entry: LeftEntry): number => (entry.kind === "others" ? entry.count : 1);

export interface ShiftLine {
  productId: number;
  leftSlot: number;
  rightSlot: number;
}
export interface RankGap {
  from: number;
  to: number;
}

export interface RankShift {
  status: "ready";
  window: number;
  poolSize: number;
  rerankApplied: boolean;
  noun: string;
  left: LeftEntry[];
  right: ShiftRow[];
  pinned: { gap: RankGap | null; row: ShiftRow } | null;
  followed: ShiftRow | null;
  lines: ShiftLine[];
  /** Products the view shows by name, so their names are the only ones worth reading. */
  namedIds: number[];
}

export interface RankUnavailable {
  status: "unavailable";
  reason: string;
}

export interface ShiftOptions {
  windowRows: number;
  rerankApplied: boolean;
  followId: number | null;
  noun: string;
}

const isRank = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1;

interface Entry {
  row: SearchResultEventRecord;
  combined: number;
}

/** The first rank in 1..`window` the set lacks, or null. */
function firstMissing(ranks: Set<number>, window: number): number | null {
  for (let rank = 1; rank <= window; rank += 1) if (!ranks.has(rank)) return rank;
  return null;
}

function finalProblem(rows: SearchResultEventRecord[], window: number): string | null {
  const finals = rows.map((row) => row.result_rank);
  if (finals.some((rank) => !isRank(rank)) || new Set(finals).size !== finals.length) {
    return "The saved final rank is missing or repeated, so the reranked order cannot be drawn.";
  }
  const missing = firstMissing(new Set(finals), window);
  return missing === null
    ? null
    : `The saved final rank #${missing} is missing, so the reranked order cannot be drawn.`;
}

function fusedProblem(
  rows: SearchResultEventRecord[],
  window: number,
  followId: number | null,
): string | null {
  const fused = rows.map((row) => row.fused_rank).filter((rank) => rank != null);
  if (new Set(fused).size !== fused.length || fused.some((rank) => !isRank(rank))) {
    return "A saved combined rank is repeated or invalid, so the combined order cannot be drawn.";
  }
  const needed = rows.filter((row) => row.result_rank <= window || row.product_id === followId);
  if (needed.some((row) => row.fused_rank == null)) {
    return "A product in the final order has no saved combined rank, so the combined order "
      + "cannot be drawn.";
  }
  // Every shortlisted product has a combined rank, so one missing in the window is a gap in
  // the receipt: drawing it as another product would claim what the receipt does not hold.
  const missing = firstMissing(new Set(fused), window);
  return missing === null
    ? null
    : `The saved combined rank #${missing} is missing, so the combined order cannot be drawn.`;
}

/** With reranking off the two orders are one; a receipt saying otherwise cannot be drawn. */
function unrerankedProblem(rows: SearchResultEventRecord[]): string | null {
  const differs = rows.some((row) => row.fused_rank != null && row.fused_rank !== row.result_rank);
  return differs
    ? "The search says reranking did not run, but its saved combined and final positions differ, "
      + "so the order cannot be drawn."
    : null;
}

function findProblem(
  rows: SearchResultEventRecord[],
  window: number,
  rerankApplied: boolean,
  followId: number | null,
): string | null {
  return finalProblem(rows, window)
    ?? (rerankApplied ? fusedProblem(rows, window, followId) : unrerankedProblem(rows));
}

const directionOf = (change: number): Direction =>
  change > 0 ? "up" : change < 0 ? "down" : "same";

function shiftRow(entry: Entry, rerankApplied: boolean): ShiftRow {
  const final = entry.row.result_rank;
  const change = rerankApplied ? entry.combined - final : 0;
  return {
    productId: entry.row.product_id,
    final,
    combined: entry.combined,
    change,
    direction: directionOf(change),
  };
}

function leftWindow(
  byCombined: Map<number, Entry>,
  window: number,
  followId: number | null,
): LeftEntry[] {
  const left: LeftEntry[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length === 1) left.push({ kind: "other", rank: run[0] });
    else if (run.length > 1)
      left.push({ kind: "others", from: run[0], to: run[run.length - 1], count: run.length });
    run = [];
  };
  for (let rank = 1; rank <= window; rank += 1) {
    const entry = byCombined.get(rank);
    const named = entry && (entry.row.result_rank <= window || entry.row.product_id === followId);
    if (!entry || !named) {
      run.push(rank);
      continue;
    }
    flush();
    left.push({ kind: "product", rank, productId: entry.row.product_id });
  }
  flush();
  return left;
}

function leftBelow(entries: Entry[], window: number, followId: number | null): LeftEntry[] {
  const below = entries
    .filter(
      (entry) =>
        entry.combined > window &&
        (entry.row.result_rank <= window || entry.row.product_id === followId),
    )
    .sort((a, b) => a.combined - b.combined);
  return below.map((entry): LeftEntry => ({
    kind: "product",
    rank: entry.combined,
    productId: entry.row.product_id,
  }));
}

function linesFor(left: LeftEntry[], right: ShiftRow[], pinned: RankShift["pinned"]): ShiftLine[] {
  const starts = new Map<number, number>();
  let slot = 0;
  for (const entry of left) {
    if (entry.kind === "product") starts.set(entry.productId, slot);
    slot += slotSpan(entry);
  }
  const slotOf = (productId: number) => starts.get(productId) ?? -1;
  const lines = right.map((row, index) => ({
    productId: row.productId,
    leftSlot: slotOf(row.productId),
    rightSlot: index,
  }));
  if (pinned) {
    const rightSlot = right.length + (pinned.gap ? 1 : 0);
    lines.push({
      productId: pinned.row.productId,
      leftSlot: slotOf(pinned.row.productId),
      rightSlot,
    });
  }
  return lines;
}

/**
 * Builds the two columns from the saved receipt, or says why they cannot be drawn.
 *
 * The window is the first `windowRows` final ranks, or the whole pool when it is shorter.
 * With reranking off the final order is the combined order, so every change is zero.
 */
export function buildRankShift(
  candidates: SearchResultEventRecord[],
  options: ShiftOptions,
): RankShift | RankUnavailable {
  const { windowRows, rerankApplied, noun } = options;
  if (!candidates.length)
    return { status: "unavailable", reason: "The saved search has no candidates." };
  const window = Math.min(windowRows, candidates.length);
  const inPool = candidates.some((row) => row.product_id === options.followId);
  const followId = inPool ? options.followId : null;
  const problem = findProblem(candidates, window, rerankApplied, followId);
  if (problem) return { status: "unavailable", reason: problem };

  const entries: Entry[] = candidates.map((row) => ({
    row,
    combined: rerankApplied ? (row.fused_rank as number) : row.result_rank,
  }));
  const byCombined = new Map(entries.map((entry) => [entry.combined, entry]));
  const finalEntries = entries
    .filter((entry) => entry.row.result_rank <= window)
    .sort((a, b) => a.row.result_rank - b.row.result_rank);
  const right = finalEntries.map((entry) => shiftRow(entry, rerankApplied));
  const followedEntry = entries.find((entry) => entry.row.product_id === followId);
  const followed = followedEntry ? shiftRow(followedEntry, rerankApplied) : null;
  const pinned =
    followed && followed.final > window
      ? {
          gap: followed.final > window + 1 ? { from: window + 1, to: followed.final - 1 } : null,
          row: followed,
        }
      : null;
  const left = [
    ...leftWindow(byCombined, window, followId),
    ...leftBelow(entries, window, followId),
  ];
  return {
    status: "ready",
    window,
    poolSize: candidates.length,
    rerankApplied,
    noun,
    left,
    right,
    pinned,
    followed,
    lines: linesFor(left, right, pinned),
    namedIds: [...right.map((row) => row.productId), ...(pinned ? [pinned.row.productId] : [])],
  };
}

const placesText = (change: number) =>
  `${Math.abs(change)} ${Math.abs(change) === 1 ? "place" : "places"}`;

const SEARCH_COUNT = ["No search", "One search", "Two searches", "All three searches"];

/**
 * One sentence on what reranking did to a product, then how many searches found it, both
 * read from the run: the move from the two saved ranks, the count from the saved positions.
 */
export function movementSentence(
  row: ShiftRow,
  found: Pick<SearchResultEventRecord, "fts_rank" | "fuzzy_rank" | "semantic_rank">,
  rerankApplied: boolean,
  noun: string,
): string {
  const searches = [found.fts_rank, found.fuzzy_rank, found.semantic_rank]
    .filter((rank) => rank != null).length;
  const count = `${SEARCH_COUNT[searches]} found it.`;
  const places = `${Math.abs(row.change)} ${Math.abs(row.change) === 1 ? "place" : "places"}`;
  let move = `Reranking left this ${noun} at #${row.final}.`;
  if (!rerankApplied) move = `Reranking did not run, so this ${noun} kept its combined position.`;
  else if (row.direction === "up") move = `Reranking moved this ${noun} up ${places}.`;
  else if (row.direction === "down") move = `Reranking moved this ${noun} down ${places}.`;
  else if (row.final === 1) move = `This ${noun} led the combined list and stayed first.`;
  return `${move} ${count}`;
}

/** The mission's first target found in the pool, else the product at final #1. */
export function defaultFollow(
  candidates: SearchResultEventRecord[],
  targetIds: number[],
): number | null {
  const target = targetIds.find((id) => candidates.some((row) => row.product_id === id));
  return target ?? candidates.find((row) => row.result_rank === 1)?.product_id ?? null;
}

/**
 * The product to set beside `productId`: the other final-window product that moved up the
 * most, else final #1 (final #2 when `productId` is #1). Null when no other product is shown.
 */
export function partnerFor(shift: RankShift, productId: number): number | null {
  const others = shift.right.filter((row) => row.productId !== productId);
  const risen = others
    .filter((row) => row.change > 0)
    .sort((a, b) => b.change - a.change || a.final - b.final);
  return risen[0]?.productId ?? others[0]?.productId ?? null;
}

/**
 * A name short enough for one chart row: the listing's opening words up to its first
 * model-like word (one holding a digit), never more than three. The panel and the compare
 * dialog keep the longer name.
 */
export function shortName(product: ProductSummary): string {
  const words = pickName(product).split(" ");
  const model = words.findIndex((word, index) => index > 0 && /\d/.test(word));
  if (model < 0 || model > 2) return words.slice(0, 3).join(" ");
  const unit = /^inch(es)?$/i.test(words[model + 1] ?? "") ? 1 : 0;
  return words.slice(0, model + 1 + unit).join(" ");
}

/** "headphones" and "over-ear-headphones" read as "headphone"; no key reads as "product". */
export function categoryNoun(categoryKey: unknown): string {
  if (typeof categoryKey !== "string" || !categoryKey) return "product";
  const word = categoryKey.split("-").at(-1) ?? "";
  if (!word) return "product";
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

export interface CalcLine {
  source: SourceKey;
  rank: number;
  formula: string | null;
  saved: string | null;
  /** The saved value itself, for comparing with the formula beyond the printed places. */
  savedValue: number | null;
}
export type RerankNote = { kind: "score"; text: string } | { kind: "off" } | { kind: "missing" };
export interface Calculation {
  lines: CalcLine[];
  total: string | null;
  rerank: RerankNote;
}

const RANK_FIELD = { fts: "fts_rank", fuzzy: "fuzzy_rank", semantic: "semantic_rank" } as const;
const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function savedContribution(row: SearchResultEventRecord, source: SourceKey): number | null {
  const provenance = row.provenance as
    | { channels?: Record<string, { rrf_contribution?: unknown }> }
    | null
    | undefined;
  const channels = provenance?.channels;
  return asNumber(channels?.[source]?.rrf_contribution);
}

/**
 * What the receipt saved for one product's fusion: each search's rank with the formula over
 * the run's k, Aurora's saved contribution, the saved total and the reranker's own score.
 * A value the receipt lacks stays null; none is computed here.
 */
export function calculation(
  row: SearchResultEventRecord,
  context: { k: number | null; rerankApplied: boolean },
): Calculation {
  const lines = SOURCE_KEYS.flatMap((source) => {
    const rank = row[RANK_FIELD[source]];
    if (rank == null) return [];
    const formula = context.k === null ? null : `1 / (${context.k} + ${rank})`;
    const savedValue = savedContribution(row, source);
    return [{ source, rank, formula, saved: savedValue === null ? null : formatRrf(savedValue), savedValue }];
  });
  const total = asNumber(row.scores?.rrf);
  const rerank = asNumber(row.scores?.rerank);
  let note: RerankNote = { kind: "missing" };
  if (!context.rerankApplied) note = { kind: "off" };
  else if (rerank !== null) note = { kind: "score", text: rerank.toFixed(3) };
  return { lines, total: total === null ? null : formatRrf(total), rerank: note };
}

export interface CompareCell {
  text: string;
  status: "met" | "not_met" | "not_stated";
}
export interface CompareRow {
  key: string;
  label: string;
  cells: CompareCell[];
}

/** One requirement the request states, judged on one product's own typed spec. */
interface Judged {
  key: string;
  requirement: string;
  noun: string;
  value: string | null;
  raw: unknown;
  status: CompareCell["status"];
}

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "three" for 3, "12" past nine, as a sentence reads a small count. */
export const countWord = (count: number): string => NUMBER_WORDS[count] ?? String(count);

/** "a, b and c": the list a sentence names, in the order given. */
export function joinWords(items: string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Joins a figure to its unit or its other half, so "3840 × 2160" never breaks across lines. */
const keepFigures = (text: string) =>
  text.replace(/ × /g, "\u00a0×\u00a0").replace(/(\d) (W|Hz)\b/g, "$1\u00a0$2");
const nounOf = (key: string) =>
  formatAttributeLabel(key).replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
const isAre = (items: unknown[]) => (items.length === 1 ? "is" : "are");

const PHRASES: Record<string, (item: Judged) => string> = {
  size_in: (item) => `a ${Number(item.raw)}-inch screen`,
  resolution: (item) => `a ${item.value} resolution`,
  usb_c_power_w: (item) => `${item.value} charging over USB-C`,
  refresh_hz: (item) => `a ${item.value} refresh rate`,
};
const phraseOf = (item: Judged) =>
  PHRASES[item.key]?.(item) ?? `${nounOf(item.key)} ${item.value ?? ""}`;

/** The resolution's short name from the request's own words: "4K" from "4K, 3840 × 2160". */
const resolutionName = (item: Judged) => item.requirement.split(",")[0];

/**
 * A screen size and a resolution, both stated, read as one screen in prose
 * ("a 27-inch 4K screen"), as a shopper would say it.
 */
function screenTogether(items: Judged[], words: (item: Judged) => string): string[] {
  const resolution = items.find((item) => item.key === "resolution");
  if (!resolution || !items.some((item) => item.key === "size_in")) return items.map(words);
  const screen = (item: Judged) => words(item).replace(/ screen$/, ` ${resolutionName(resolution)} screen`);
  return items
    .filter((item) => item !== resolution)
    .map((item) => (item.key === "size_in" ? screen(item) : words(item)));
}

/** The request's requirements in the order a shopper weighs them, each judged for `product`. */
function judge(product: ProductSummary | undefined, requirements: Requirement[]): Judged[] {
  const rank = (key: string) => {
    const index = SPEC_ORDER.indexOf(key);
    return index < 0 ? SPEC_ORDER.length : index;
  };
  return [...requirements]
    .sort((a, b) => rank(a.key) - rank(b.key))
    .map((requirement) => {
      const fact = specFacts(product?.specs).find((item) => item.key === requirement.key);
      const spec = product?.specs?.[requirement.key];
      const base = { key: requirement.key, requirement: requirement.label, noun: nounOf(requirement.key) };
      if (!fact || !spec) return { ...base, value: null, raw: null, status: "not_stated" };
      const status = requirement.meets(spec.value) ? "met" : "not_met";
      return { ...base, value: fact.value, raw: spec.value, status };
    });
}

function split(judged: Judged[]) {
  return {
    met: judged.filter((item) => item.status === "met"),
    unmet: judged.filter((item) => item.status === "not_met"),
    unknown: judged.filter((item) => item.status === "not_stated"),
  };
}

/** A requirement as a list in a sentence names it: "a 27-inch screen", "4K (3840 × 2160)". */
const listedWords = (item: Judged) =>
  item.key === "size_in" ? `a ${item.requirement}` : item.requirement.replace(/^([^,]+), (.+)$/, "$1 ($2)");


/** One row per requirement the request states, each product judged on its own typed spec. */
export function compareRows(
  query: string,
  products: [ProductSummary, ProductSummary],
): { requirements: string[]; rows: CompareRow[] } {
  const requirements = requirementsFrom(query);
  const judged = products.map((product) => judge(product, requirements));
  const rows = judged[0].map((item, index) => ({
    key: item.key,
    label: formatAttributeLabel(item.key),
    cells: judged.map((items): CompareCell => ({
      text: items[index].value ?? "Unconfirmed",
      status: items[index].status,
    })),
  }));
  return { requirements: screenTogether(judged[0], listedWords), rows };
}

export interface InsightInput {
  row: ShiftRow;
  product: ProductSummary | undefined;
  query: string;
  found: Pick<SearchResultEventRecord, "fts_rank" | "fuzzy_rank" | "semantic_rank">;
  rerankApplied: boolean;
  noun: string;
}

/**
 * The selected product's listing against the request: what it specifies, the figure that
 * falls short, or what its saved specifications leave unconfirmed. With no requirement in
 * the request, or no listing read yet, it says what reranking did instead.
 */
export function insightSentence(input: InsightInput): string {
  const { row, product, query, rerankApplied } = input;
  const judged = product ? judge(product, requirementsFrom(query)) : [];
  if (!judged.length) return movementSentence(row, input.found, rerankApplied, input.noun);
  const { met, unmet, unknown } = split(judged);
  if (unmet.length) {
    const says = `the listing says ${joinWords(unmet.map((item) => item.value ?? ""))}.`;
    const climbed = rerankApplied && row.direction === "up";
    const lead = climbed ? `It climbed ${placesText(row.change)}, but ${says}` : capitalize(says);
    return keepFigures(
      `${lead} The request asks for ${joinWords(unmet.map((item) => item.requirement))}.`,
    );
  }
  const parts: string[] = [];
  if (met.length) parts.push(`The listing specifies ${joinWords(screenTogether(met, phraseOf))}.`);
  if (unknown.length) {
    parts.push(`Its ${joinWords(unknown.map((item) => item.noun))} ${isAre(unknown)} unconfirmed.`);
  }
  return keepFigures(parts.join(" "));
}

const brandOf = (product: ProductSummary) => shortName(product).split(" ")[0];

/** The two names a comparison uses: the brands when they differ, else the short names. */
function pairNames(products: [ProductSummary, ProductSummary]): [string, string] {
  const brands = products.map(brandOf);
  if (brands[0].toLowerCase() !== brands[1].toLowerCase()) return [brands[0], brands[1]];
  return [shortName(products[0]), shortName(products[1])];
}

/** The comparison button's words, e.g. "Compare ViewSonic and Acer". */
export function compareLabel(first: ProductSummary, second: ProductSummary): string {
  const [a, b] = pairNames([first, second]);
  return `Compare ${a} and ${b}`;
}

function allOf(count: number): string {
  if (count === 1) return "the requirement";
  return count === 2 ? "both requirements" : `all ${countWord(count)} requirements`;
}

function fitClause(name: string, judged: Judged[]): string {
  const { met, unmet, unknown } = split(judged);
  const head = `The ${name} listing`;
  const unconfirmed = `its ${joinWords(unknown.map((item) => item.noun))} ${isAre(unknown)} unconfirmed`;
  const tail = unknown.length ? `, and ${unconfirmed}` : "";
  if (unmet.length) return `${head} says ${joinWords(unmet.map((item) => item.value ?? ""))}${tail}.`;
  if (!unknown.length) return `${head} meets ${allOf(judged.length)}.`;
  if (met.length) return `${head} confirms the ${joinWords(met.map((item) => item.noun))}${tail}.`;
  if (judged.length === 1) return `${head} does not confirm the requirement.`;
  if (judged.length === 2) return `${head} confirms neither requirement.`;
  return `${head} confirms none of the ${countWord(judged.length)} requirements.`;
}

/** One sentence per listing on how it fits the requirements the request states. */
export function fitSummary(query: string, products: [ProductSummary, ProductSummary]): string {
  const requirements = requirementsFrom(query);
  if (!requirements.length) return "";
  const names = pairNames(products);
  const clauses = products.map((product, index) => fitClause(names[index], judge(product, requirements)));
  return keepFigures(clauses.join(" "));
}
