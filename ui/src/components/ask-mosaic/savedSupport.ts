import { withoutReviewMarkup } from "../../format";
import type { AgentCitation } from "../../types";
import { isReview } from "./comparison";
import { citedExcerpt, figureMarks, recordText } from "./quoteLines";

/**
 * The passage a citation is read at, and whether the answer check saved it.
 *
 * The answer check keeps the quotes that supported a claim, and the service returns them
 * (`GET /api/agent-turns/{id}/saved-support`). A quote counts only when it sits exactly once
 * inside one line of the record; otherwise the line is a suggestion picked by shared figures
 * and words, which the page must never call saved support. `scripts/read_citation.py` holds
 * the terminal to the same rule, and these are its labels.
 */
export const SAVED_LABEL = "The answer check's saved supporting passage";
export const SUGGESTED_LABEL = "Suggested line to inspect";
export const SAVED_NOTE =
  "The answer check saved this quote for the claim. Other lines may support it too.";
export const SUGGESTED_NOTE =
  "Picked by shared figures and words, not by the answer check. The claim may rest on other lines.";

/** One of the saved quotes' reads: still asking, answered, or refused. */
export type SavedSupportRead =
  | { status: "pending" }
  | { status: "failed" }
  | { status: "ready"; quotesByNumber: Map<number, string[]> };

const squash = (text: string) => withoutReviewMarkup(text).split(/\s+/).filter(Boolean).join(" ");

type Spans = Map<number, Array<[number, number]>>;

/**
 * Where each quote sits in the record: line index to character spans in the squashed line.
 * Every quote must occur exactly once in the record and inside one line, or the place is not
 * certain and the result is null. Overlapping quotes merge.
 */
export function locateQuotes(lines: string[], quotes: string[]): Spans | null {
  const squashed = lines.map(squash);
  const found: Spans = new Map();
  for (const quote of quotes) {
    const hits = squashed.flatMap((line, index) => (line.includes(quote) ? [index] : []));
    if (hits.length !== 1) return null;
    const line = squashed[hits[0]];
    const start = line.indexOf(quote);
    if (!quote || start !== line.lastIndexOf(quote)) return null;
    found.set(hits[0], [...(found.get(hits[0]) ?? []), [start, start + quote.length]]);
  }
  const merged: Spans = new Map();
  for (const [index, spans] of found) {
    const joined: Array<[number, number]> = [];
    for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
      const last = joined.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(end, last[1]);
      else joined.push([start, end]);
    }
    merged.set(index, joined);
  }
  return merged.size ? merged : null;
}

const LABEL = /^(?:title|description)\s*:\s*/i;

/**
 * The record as the page shows it. A review's saved title goes first as `Review title:`
 * unless its text already opens with it, because the answer check may quote that title.
 */
function shownRecord(citation: AgentCitation): string {
  const text = citation.quote;
  const title = squash(citation.title ?? "");
  const first = withoutReviewMarkup(text).split("\n").find((line) => line.trim())?.trim() ?? "";
  const opening = squash(first.replace(LABEL, ""));
  if (!title || opening === title) return text;
  if (isReview(citation)) return `Review title: ${title}\n\n${text}`;
  return /^title:/i.test(first) ? text : `Title: ${title}\n\n${text}`;
}

/** One line of the record, with the spans that are the passage and the figures inside them. */
export interface PassageLine {
  text: string;
  /** Offsets in `text` of the passage. */
  passage: Array<[number, number]>;
  /** Offsets in `text`, inside the passage, of the figures the answer cited the record for. */
  figures: Array<[number, number]>;
}

export interface CitedPassage {
  lines: PassageLine[];
  /** True only when the passage is the answer check's saved supporting quote. */
  saved: boolean;
  /** Figures the answer states for this record that no line of it states. */
  unstated: string[];
  /** Index of the first line with a passage, or -1 when the record has none to point at. */
  focus: number;
}

function suggestedSpans(lines: string[], excerptLine: string): Spans {
  const index = excerptLine ? lines.findIndex((line) => line.includes(excerptLine)) : -1;
  if (index < 0) return new Map();
  const start = lines[index].indexOf(excerptLine);
  return new Map([[index, [[start, start + excerptLine.length] as [number, number]]]]);
}

/**
 * Every line of a cited record with its passage marked: the answer check's saved quote
 * where `quotes` can be placed in the record, and otherwise the suggested line.
 */
export function citedPassage(
  citation: AgentCitation,
  answer: string,
  quotes?: string[],
): CitedPassage {
  const lines = recordText(shownRecord(citation));
  const excerpt = citedExcerpt(citation, answer);
  const located = quotes?.length ? locateQuotes(lines, quotes) : null;
  const spans = located ?? suggestedSpans(lines, excerpt.line);
  const shown = lines.map((line, index) => {
    const text = located?.has(index) ? squash(line) : line;
    const passage = spans.get(index) ?? [];
    const inside = figureMarks(text, answer, citation.number).filter(([start, end]) =>
      passage.some(([from, to]) => start >= from && end <= to),
    );
    return { text, passage, figures: inside };
  });
  return {
    lines: shown,
    saved: Boolean(located),
    unstated: excerpt.unstated,
    focus: shown.findIndex((line) => line.passage.length > 0),
  };
}
