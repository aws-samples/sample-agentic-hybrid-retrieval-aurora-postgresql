import type { CalcLine } from "./rankShift";
import type { RetrievalRunResponse } from "./types";

export type IdCell = { char: string; differs: boolean };
export type IdComparison = { typed: IdCell[]; listing: IdCell[]; summary: string };

const isLetter = (char: string | undefined) => Boolean(char && /\p{L}/u.test(char));

function idSummary(typed: string, listing: string, positions: number[]): string {
  if (!positions.length) return "The typed ID and the listing ID match.";
  if (typed.length !== listing.length) return "The typed ID and the listing ID have different lengths.";
  const [first, second] = positions;
  const swapped = positions.length === 2 && second === first + 1
    && typed[first] === listing[second] && typed[second] === listing[first];
  if (swapped) {
    const kind = isLetter(typed[first]) && isLetter(typed[second]) ? "letters" : "characters";
    return `Two ${kind} switched places.`;
  }
  return positions.length === 1 ? "1 character differs." : `${positions.length} characters differ.`;
}

/** Aligns the two IDs by position and marks every place they differ, from the strings alone. */
export function compareIds(typed: string, listing: string): IdComparison {
  const length = Math.max(typed.length, listing.length);
  const differs = Array.from({ length }, (_, index) => typed[index] !== listing[index]);
  const cells = (text: string) => [...text].map((char, index) => ({ char, differs: differs[index] }));
  const positions = differs.flatMap((differ, index) => (differ ? [index] : []));
  return { typed: cells(typed), listing: cells(listing), summary: idSummary(typed, listing, positions) };
}

export type SourceRanks = { fts: number | null; fuzzy: number | null; semantic: number | null };

/**
 * Where the wanted product sits in one saved search: missing from the combined pool,
 * or in it, shown on the page or past it. Every number is the receipt's own.
 */
export type TargetPlace =
  | { kind: "missing"; shortlist: number; pooled: Record<keyof SourceRanks, number> }
  | {
    kind: "shown" | "beyond_page";
    shortlist: number;
    combined: number | null;
    final: number;
    sources: SourceRanks;
  };

export function targetPlace(record: RetrievalRunResponse, productId: number, pageSize: number): TargetPlace {
  const shortlist = record.candidates.length;
  const row = record.candidates.find((candidate) => candidate.product_id === productId);
  if (!row) {
    const count = (rank: (candidate: typeof record.candidates[number]) => number | null) => (
      record.candidates.filter((candidate) => rank(candidate) != null).length
    );
    const pooled = {
      fts: count((candidate) => candidate.fts_rank),
      fuzzy: count((candidate) => candidate.fuzzy_rank),
      semantic: count((candidate) => candidate.semantic_rank),
    };
    return { kind: "missing", shortlist, pooled };
  }
  return {
    kind: row.result_rank <= pageSize ? "shown" : "beyond_page",
    shortlist,
    combined: row.fused_rank,
    final: row.result_rank,
    sources: { fts: row.fts_rank, fuzzy: row.fuzzy_rank, semantic: row.semantic_rank },
  };
}

/** How the receipts count one search's contribution to the combined pool. */
export const SOURCE_MATCHES: Record<keyof SourceRanks, string> = {
  fts: "Full-text matches",
  fuzzy: "Fuzzy matches",
  semantic: "Semantic matches",
};

export const SOURCE_NAMES: Record<keyof SourceRanks, string> = {
  fts: "Full-text search",
  fuzzy: "Fuzzy matching",
  semantic: "Semantic search",
};

function joined(names: string[]): string {
  const [first, ...rest] = names;
  const lowered = rest.map((name) => name.charAt(0).toLowerCase() + name.slice(1));
  if (!lowered.length) return first;
  return `${[first, ...lowered.slice(0, -1)].join(", ")} and ${lowered.at(-1)}`;
}

/** One sentence under the rank: which searches found it, and where it finished. */
export function placeSentence(place: TargetPlace, name: string, pageSize: number): string {
  if (place.kind === "missing") {
    return `The ${name} never made the shortlist. Reranking had no chance to select it.`;
  }
  const finders = (Object.keys(SOURCE_NAMES) as (keyof SourceRanks)[])
    .filter((source) => place.sources[source] != null)
    .map((source) => SOURCE_NAMES[source]);
  const found = finders.length
    ? `${joined(finders)} brought the ${name} into the shortlist.`
    : `The ${name} reached the shortlist.`;
  const finish = place.final === 1 ? "first" : `#${place.final}`;
  const page = place.kind === "beyond_page" ? `, outside the ${pageSize} shown` : "";
  return `${found} It finished ${finish}${page}.`;
}

/**
 * How the wanted listing reached the shortlist, from the searches that returned it. Fuzzy
 * matching is told first because it is the search Lab 1 repairs.
 */
export function matchSentence(typed: string, listing: string | null, sources: SourceRanks): string {
  const found = listing ?? "the listing";
  const others = (["fts", "semantic"] as const)
    .filter((source) => sources[source] != null)
    .map((source) => SOURCE_NAMES[source]);
  if (sources.fuzzy == null) {
    const finders = others.length
      ? `${joined(others)} found ${found}.`
      : `No search returned ${found}.`;
    return `Alex typed ${typed}. ${finders} Fuzzy matching did not return it.`;
  }
  const rest = others.length
    ? `${joined(others)} also returned it.`
    : "Neither of the other searches returned this listing.";
  const how = `Fuzzy matching found ${found} by comparing short groups of characters.`;
  return `Alex typed ${typed}. ${how} ${rest}`;
}

/**
 * One search's contribution: the formula over the run's k beside the value Aurora saved. They
 * are joined by an equals sign only when the saved value is what the formula gives.
 */
export function contributionText(k: number | null, line: CalcLine): string {
  if (line.formula === null || k === null) {
    return line.saved
      ? `The run’s k was not saved · Saved ${line.saved}`
      : "The run’s k and this contribution were not saved";
  }
  if (!line.saved || line.savedValue === null) return `${line.formula} · Contribution not saved`;
  // Compared past the four printed places, so a near miss never earns an equals sign.
  const agrees = (1 / (k + line.rank)).toFixed(5) === line.savedValue.toFixed(5);
  return agrees ? `${line.formula} = ${line.saved}` : `${line.formula} · Saved ${line.saved}`;
}
