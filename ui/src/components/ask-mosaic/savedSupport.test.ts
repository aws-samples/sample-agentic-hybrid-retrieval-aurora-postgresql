import { describe, expect, it } from "vitest";
import shared from "../../../../data/cited_line_cases.json";
import type { AgentCitation } from "../../types";
import { citedPassage, locateQuotes, SAVED_LABEL, SUGGESTED_LABEL } from "./savedSupport";

const records = shared.records as Record<string, { evidence_type: string; quote: string }>;
const ANSWER = shared.cases[0].answer;
const cite = (number: number, record: string): AgentCitation => ({
  number,
  evidence_id: 1000 + number,
  evidence_type: records[record].evidence_type,
  product_id: 1551237,
  source_uri: "u",
  revision: "r",
  title: "",
  quote: records[record].quote,
});
const marked = (lines: ReturnType<typeof citedPassage>["lines"]) =>
  lines.flatMap((line) => line.passage.map(([start, end]) => line.text.slice(start, end)));

describe("locateQuotes", () => {
  it("places a quote that sits exactly once inside one line", () => {
    expect([...locateQuotes(["one two", "three four five"], ["four five"])!]).toEqual([[1, [[6, 15]]]]);
  });

  it("gives up, rather than guess, when a quote is missing, repeated or crosses lines", () => {
    expect(locateQuotes(["a b c"], ["nowhere"])).toBeNull();
    expect(locateQuotes(["a b c", "a b c"], ["a b"])).toBeNull();
    expect(locateQuotes(["a b a b"], ["a b"])).toBeNull();
    expect(locateQuotes(["very very very quiet"], ["very very"])).toBeNull();
    expect(locateQuotes(["a b", "c d"], ["b c"])).toBeNull();
  });

  it("merges quotes that overlap", () => {
    expect([...locateQuotes(["abcdef ghij"], ["abcdef", "def ghij"])!]).toEqual([[0, [[0, 11]]]]);
  });
});

describe("citedPassage", () => {
  const listing = cite(1, "viewsonic_listing");

  it("keeps a listing title distinct from a review even without ingest labels", () => {
    const short = { ...listing, title: "Office monitor", quote: "Power: 90W" };
    const passage = citedPassage(short, "The monitor is rated for 90W [1].");
    expect(passage.lines.map((line) => line.text)).toEqual([short.title, short.quote]);
    expect(marked(passage.lines)).toEqual([short.quote]);
  });

  it("counts a figure in a review title and can mark the title as saved support", () => {
    const review = { ...cite(2, "viewsonic_review"), title: "Lasted 14 hours" };
    const passage = citedPassage(review, "One reviewer reports 14 hours [2].", ["Lasted 14 hours"]);
    expect(passage.saved).toBe(true);
    expect(marked(passage.lines)).toEqual(["Lasted 14 hours"]);
    expect(passage.unstated).toEqual([]);
  });

  it("is a suggestion, with the figure marked, when nothing was saved", () => {
    for (const quotes of [undefined, [] as string[]]) {
      const passage = citedPassage(listing, ANSWER, quotes);
      expect(passage.saved).toBe(false);
      expect(marked(passage.lines)).toEqual([
        "DITCH THE DOCK: Ethernet RJ45 and USB-C connectivity for fast data, audio and video transfer, 90W charging over one cable",
      ]);
      const figureLine = passage.lines[passage.focus];
      expect(figureLine.figures.map(([a, b]) => figureLine.text.slice(a, b))).toEqual(["90W"]);
    }
  });

  it("marks the answer check's saved quote instead of the suggestion when it can place it", () => {
    const passage = citedPassage(listing, ANSWER, ["90W charging over one cable"]);

    expect(passage.saved).toBe(true);
    expect(marked(passage.lines)).toEqual(["90W charging over one cable"]);
    expect(passage.lines[passage.focus].text).toContain("DITCH THE DOCK");
  });

  it("falls back to the suggestion when a saved quote cannot be placed", () => {
    const passage = citedPassage(listing, ANSWER, ["a sentence the record never says"]);

    expect(passage.saved).toBe(false);
    expect(marked(passage.lines)[0]).toContain("DITCH THE DOCK");
  });

  it("keeps the record's own lines, without ingest labels or the category path", () => {
    const { lines } = citedPassage(listing, ANSWER, undefined);

    expect(lines[0].text).toContain("ViewSonic VG2756-4K 27 Inch IPS 4K Docking Monitor");
    expect(lines.some((line) => /^(Title|Categories|Description):/.test(line.text))).toBe(false);
  });

  it("names a figure the record never states, and marks nothing for it", () => {
    const passage = citedPassage(listing, "It needs 100W and the listing states 90W [1].", undefined);

    expect(passage.unstated).toEqual(["100W"]);
  });

  it("quotes a review's line without marking a figure it does not state", () => {
    const passage = citedPassage(cite(2, "viewsonic_review"), ANSWER, undefined);

    expect(passage.saved).toBe(false);
    expect(marked(passage.lines)[0]).toContain("pass battery charging to my laptop");
    expect(passage.lines.every((line) => line.figures.length === 0)).toBe(true);
  });

  it("carries the labels the terminal prints", () => {
    expect(SAVED_LABEL).toBe("The answer check's saved supporting passage");
    expect(SUGGESTED_LABEL).toBe("Suggested line to inspect");
  });
});
