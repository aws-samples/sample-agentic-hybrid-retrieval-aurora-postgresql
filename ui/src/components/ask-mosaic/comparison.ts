import { formatAttributeLabel, specFacts } from "../../format";
import { armShortLabel } from "../../retrievalLanguage";
import type { AgentCitation, ProductSpec, ProductSummary } from "../../types";

/**
 * The answer's comparison, derived only from what the response carries.
 *
 * Every cell says where its fact came from: a spec field the listing states, a
 * figure found only in the title, a review, or nothing at all. A requirement is
 * read from the shopper's own words and decided against the stated value, never
 * against prose, so "Not met" means the listing states less than was asked. A
 * cell cites a record only when that record's text contains the quoted figure.
 */

export type CellSource = "listing" | "title" | "review" | "not_stated";
export type RequirementStatus = "met" | "not_met" | null;

export interface ComparisonCell {
  text: string;
  source: CellSource;
  citations: number[];
  status: RequirementStatus;
}

export interface ComparisonRow {
  key: string;
  label: string;
  cells: ComparisonCell[];
  /** A requirement from the latest question, drawn as the change it is. */
  changed: boolean;
  /** The shopper named this figure in a question, so a pick that omits it leaves it unknown. */
  requested: boolean;
}

export interface Requirement {
  key: "usb_c_power_w" | "size_in" | "refresh_hz" | "resolution";
  label: string;
  meets: (value: unknown) => boolean;
}

const LISTING_TITLE_BREAK = / \(| - | \| |, /;

/**
 * A listing's own words, short enough for a table header. A bare number right
 * after the same figure in inches is dropped: sellers write `27" 27 4K`.
 */
export function pickName(product: ProductSummary): string {
  if (!product.source_dataset) return `${product.brand} ${product.model}`.trim();
  const words = product.title.split(LISTING_TITLE_BREAK)[0].replace(/"/g, "″").split(/\s+/);
  const kept = words.filter((word, index) => !(index && words[index - 1] === `${word}″`));
  return kept.slice(0, 5).join(" ");
}

/** The wattage a question states, such as 100 for "needs 100W charging", or null. */
export function requiredWattage(question: string): number | null {
  const watts = /(?<![\d.])(\d{2,3})\s?(?:w|watts?)\b/i.exec(question);
  return watts ? Number(watts[1]) : null;
}

/** The measurable requirements a question states, in the spec fields that decide them. */
export function requirementsFrom(question: string): Requirement[] {
  const found: Requirement[] = [];
  const bound = requiredWattage(question);
  if (bound != null) {
    found.push({ key: "usb_c_power_w", label: `${bound}W charging`, meets: (value) => Number(value) >= bound });
  }
  const inches = /(?<![\d.])(\d{2}(?:\.\d)?)\s?(?:"|”|″|-?\s?inch(?:es)?\b)/i.exec(question);
  if (inches) {
    const size = Number(inches[1]);
    found.push({ key: "size_in", label: `${inches[1]}-inch screen`, meets: (value) => Math.abs(Number(value) - size) <= 1 });
  }
  if (/\b4k\b|3840\s?[x×]\s?2160/i.test(question)) {
    found.push({ key: "resolution", label: "4K, 3840 × 2160", meets: (value) => value === "3840x2160" });
  }
  const hertz = /(?<![\d.])(\d{2,3})\s?hz\b/i.exec(question);
  if (hertz) {
    const bound = Number(hertz[1]);
    found.push({ key: "refresh_hz", label: `${bound} Hz or faster`, meets: (value) => Number(value) >= bound });
  }
  return found;
}

export const isReview = (citation: AgentCitation) => /review/i.test(citation.evidence_type);

const comparable = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The pick's cited listing records whose text states this figure verbatim. */
export function specCitations(product: ProductSummary, spec: ProductSpec, citations: AgentCitation[]): number[] {
  const figure = comparable(spec.quote);
  return citations
    .filter((citation) => (
      citation.product_id === product.product_id
      && !isReview(citation)
      && Boolean(figure)
      && comparable(citation.quote).includes(figure)
    ))
    .map((citation) => citation.number);
}

/**
 * One row per typed spec any pick states, plus every requirement the shopper
 * named, then the reviewers. `questions` runs oldest first; requirements from
 * the last one are marked as changed.
 */
export function comparisonRows(
  picks: ProductSummary[],
  citations: AgentCitation[],
  questions: string[],
): ComparisonRow[] {
  const latest = new Set<string>(requirementsFrom(questions.at(-1) ?? "").map((item) => item.key));
  const requirements = new Map<string, Requirement>();
  for (const question of questions) {
    for (const requirement of requirementsFrom(question)) requirements.set(requirement.key, requirement);
  }
  const keys = [
    ...new Set([
      ...picks.flatMap((pick) => specFacts(pick.specs).map((fact) => fact.key)),
      ...requirements.keys(),
    ]),
  ];
  const rows: ComparisonRow[] = keys.map((key) => {
    const requirement = requirements.get(key);
    return {
      key,
      label: requirement?.label ?? formatAttributeLabel(key),
      changed: latest.has(key) && questions.length > 1,
      requested: Boolean(requirement),
      cells: picks.map((pick) => {
        const fact = specFacts(pick.specs).find((item) => item.key === key);
        const spec = pick.specs?.[key];
        if (!fact || !spec) {
          return { text: "Not stated", source: "not_stated", citations: [], status: null };
        }
        return {
          text: fact.value,
          source: spec.source === "title" ? "title" : "listing",
          citations: specCitations(pick, spec, citations),
          status: requirement ? (requirement.meets(spec.value) ? "met" : "not_met") : null,
        };
      }),
    };
  });
  rows.push({
    key: "reviews",
    label: "Reviewers",
    changed: false,
    requested: false,
    cells: picks.map((pick) => {
      const reviews = citations.filter((citation) => citation.product_id === pick.product_id && isReview(citation));
      return reviews.length
        ? { text: reviews.length === 1 ? "1 review cited" : `${reviews.length} reviews cited`, source: "review", citations: reviews.map((c) => c.number), status: null }
        : { text: "None cited", source: "not_stated", citations: [], status: null };
    }),
  });
  return rows;
}

/**
 * "Full-text #3 + Semantic #7 → Combined #10 → Final #1", from the pick's own
 * signals, in the words of Shop's product cards. The searches that found it run
 * side by side, so they join with "+"; the stages follow one another.
 */
export function retrievalPath(product: ProductSummary): string[] {
  const signals = product.signals;
  if (!signals) return [];
  const found = (["fts", "fuzzy", "semantic"] as const)
    .filter((arm) => signals[arm]?.rank != null)
    .map((arm) => `${armShortLabel[arm]} #${signals[arm].rank}`);
  return [
    ...(found.length ? [found.join(" + ")] : []),
    ...(signals.pre_rerank_rank != null ? [`Combined #${signals.pre_rerank_rank}`] : []),
    ...(signals.final_rank != null ? [`Final #${signals.final_rank}`] : []),
  ];
}
