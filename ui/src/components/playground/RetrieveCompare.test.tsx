// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { coreMosaicLabs } from "../../labMissions";
import { RetrievalEventsProvider } from "../../retrievalEvents";
import type {
  LabSearchPair, ProductDetail, RetrievalRunResponse, SearchResultEventRecord,
} from "../../types";
import { RetrieveCompare } from "./RetrieveCompare";

vi.mock("../../api", async (original) => {
  const actual = await original<typeof import("../../api")>();
  return {
    ...actual,
    api: { ...actual.api, labSearches: vi.fn(), retrievalEvent: vi.fn(), product: vi.fn() },
  };
});

const lab1 = coreMosaicLabs[0];
const TARGET = lab1.target_product_ids[0];
const BEFORE = "11111111-1111-4111-8111-111111111111";
const AFTER = "22222222-2222-4222-8222-222222222222";

function receipt(productId: number, rank: number, ranks: Partial<SearchResultEventRecord> = {}) {
  return {
    product_id: productId, result_rank: rank, fts_rank: null, fuzzy_rank: null,
    semantic_rank: rank, fused_rank: rank, rerank_rank: rank, scores: {}, provenance: {}, ...ranks,
  } satisfies SearchResultEventRecord;
}

const others = Array.from({ length: 50 }, (_, index) => receipt(900 + index, index + 1));

function event(
  candidates: SearchResultEventRecord[],
  k: number | null = 60,
  rerank = "applied",
): RetrievalRunResponse {
  const run = {
    retrieval_profile: k === null ? {} : { rrf_k: k },
    diagnostics: { rerank_status: rerank },
  };
  return { run: run as unknown as RetrievalRunResponse["run"], candidates };
}

/** The fuzzy contribution Aurora saved for one candidate. */
function fuzzySaved(value: number) {
  return { provenance: { channels: { fuzzy: { rrf_contribution: value } } } };
}

/** The repaired After: only fuzzy matching found the headphones, and they finished first. */
function repairedAfter(saved = 1 / 61, k: number | null = 60, rerank = "applied") {
  const target = { fuzzy_rank: 1, semantic_rank: null, fused_rank: 1, ...fuzzySaved(saved) };
  return event([receipt(TARGET, 1, target), ...others.slice(1)], k, rerank);
}

const records: Record<string, RetrievalRunResponse> = {
  [BEFORE]: event(others),
  [AFTER]: event([
    receipt(TARGET, 1, {
      fuzzy_rank: 1, semantic_rank: null, fused_rank: 1, ...fuzzySaved(1 / 61),
    }),
    ...others.slice(0, 49).map((row) => ({ ...row, result_rank: row.result_rank + 1, fused_rank: (row.fused_rank ?? 0) + 1 })),
  ]),
};

function pair(changes: Partial<LabSearchPair> = {}): LabSearchPair {
  return {
    lab_id: 1,
    before: { search_event_id: BEFORE, occurred_at: "2026-12-12T10:05:00Z", search_sql_sha256: "sql-a" },
    after: { search_event_id: AFTER, occurred_at: "2026-12-12T10:08:00Z", search_sql_sha256: "sql-b" },
    comparable: true,
    detail: "The failing request this lab's start saved, and your latest repeat of it.",
    next_step: null,
    ...changes,
  };
}

const product = {
  product_id: TARGET, title: "Logitech Zone 900 Wireless Headset", brand: "Logitech",
  sku: "B0C2WWCFQB", image_url: "/zone.jpg",
} as ProductDetail;

function renderView() {
  return render(<RetrievalEventsProvider><RetrieveCompare mission={lab1} /></RetrievalEventsProvider>);
}

beforeEach(() => {
  vi.mocked(api.labSearches).mockResolvedValue(pair());
  vi.mocked(api.retrievalEvent).mockImplementation((id: string) => Promise.resolve(records[id]));
  vi.mocked(api.product).mockResolvedValue(product);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Lab 1's Retrieve view", () => {
  it("aligns the typed ID with the listing ID and marks the swapped letters", async () => {
    renderView();
    const typed = await screen.findByRole("group", { name: "Alex typed B0C2WWFCQB" });
    const listing = screen.getByRole("group", { name: "Listing ID B0C2WWCFQB" });
    const marked = (group: HTMLElement) => [...group.querySelectorAll("[data-differs='true']")].map((cell) => cell.textContent);
    expect(marked(typed)).toEqual(["F", "C"]);
    expect(marked(listing)).toEqual(["C", "F"]);
    expect(screen.getByText(/Two letters switched places\./)).toBeTruthy();
  });

  it("opens on the After and reads every number from that search's receipt", async () => {
    renderView();
    const side = await screen.findByRole("region", { name: "After the repair" });
    expect(await within(side).findByText("#1", { selector: ".retrieve-rank-value" })).toBeTruthy();
    expect(await within(side).findByText(
      "Fuzzy matching brought the Logitech into the shortlist. It finished first.",
    )).toBeTruthy();
    expect(within(side).getByText("50 products")).toBeTruthy();
    const positions = within(side).getByRole("table", { name: "Position in each search" });
    const cells = within(positions).getAllByRole("row").map((row) => row.textContent);
    expect(cells).toEqual(["Full-text searchNo match", "Fuzzy matching#1", "Semantic searchNo match"]);
  });

  it("shows the same request's Before as missing from the pool, not as a low rank", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Before" }));
    const side = await screen.findByRole("region", { name: "Before the repair" });
    expect(await within(side).findByText("Absent", { selector: ".retrieve-rank-value" })).toBeTruthy();
    expect(await within(side).findByText(
      "The Logitech never made the shortlist. Reranking had no chance to select it.",
    )).toBeTruthy();
    const rows = within(within(side).getByRole("table", { name: "Before the repair" })).getAllByRole("row");
    // The search the lab expects to find it, counted from the receipt: none of the 50 came from it.
    expect(rows.map((row) => row.textContent)).toEqual([
      "Fuzzy matches in the shortlist0", "Combined listAbsent", "First 10 resultsAbsent",
    ]);
    expect(within(side).queryByText("Logitech Zone 900", { selector: ".retrieve-legend *" })).toBeNull();
    expect(screen.getByRole("button", { name: "Before" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("says a product found past the page is outside the page", async () => {
    records[AFTER] = event([...others.slice(0, 11), receipt(TARGET, 12, { fuzzy_rank: 3, fused_rank: 20 })]);
    renderView();
    const side = await screen.findByRole("region", { name: "After the repair" });
    expect(await within(side).findByText("#12", { selector: ".retrieve-rank-value" })).toBeTruthy();
    expect(within(side).getByText(/outside the 10 shown/)).toBeTruthy();
    records[AFTER] = repairedAfter();
  });

  it("explains a missing After and names the command that saves it, without searching", async () => {
    vi.mocked(api.labSearches).mockResolvedValue(pair({
      after: null, comparable: false,
      detail: "Only the failing request is saved. Repeat it after your repair to compare.",
      next_step: "uv run python scripts/lab_request.py send --lab 1 --phase after",
    }));
    renderView();
    expect((await screen.findByRole("button", { name: "After" })).hasAttribute("disabled")).toBe(true);
    expect(await screen.findByText("Only the failing request is saved. Repeat it after your repair to compare.")).toBeTruthy();
    expect(screen.getByText("uv run python scripts/lab_request.py send --lab 1 --phase after")).toBeTruthy();
    await waitFor(() => expect(api.retrievalEvent).toHaveBeenCalledWith(BEFORE));
    expect(api.retrievalEvent).not.toHaveBeenCalledWith(AFTER);
  });

  it("calls a saved search unavailable when its record cannot be read", async () => {
    vi.mocked(api.retrievalEvent).mockImplementation((id: string) => (
      id === AFTER ? Promise.reject(new Error("Search event not found")) : Promise.resolve(records[id])
    ));
    renderView();
    const side = await screen.findByRole("region", { name: "After the repair" });
    expect(await within(side).findByText("This search’s record is unavailable: Search event not found")).toBeTruthy();
    expect(within(side).queryByText("Absent")).toBeNull();
  });

  it("says when the projection cannot be read and offers to try again", async () => {
    vi.mocked(api.labSearches).mockRejectedValueOnce(new Error("Aurora is not answering"));
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "After the repair" })).toBeTruthy();
    expect(api.labSearches).toHaveBeenCalledTimes(2);
  });

  it("puts the Retrieve and Rank switch in the title bar, with Retrieve as the current view", async () => {
    renderView();
    const views = await screen.findByRole("group", { name: "Playground saved examples" });
    expect(within(views).getByRole("link", { name: "Retrieve" }).getAttribute("aria-current")).toBe("page");
    const rank = within(views).getByRole("link", { name: "Rank" });
    expect(rank.getAttribute("href")).toBe("/labs/retrieval?scene=more-screen-space");
  });

  it("links on to Lab 2's request", async () => {
    renderView();
    const next = await screen.findByRole("link", { name: "Follow the monitor" });
    expect(next.getAttribute("href")).toBe("/labs/retrieval?scene=more-screen-space");
  });

  it("names the filter, the unchanged request and the SQL difference under the view", async () => {
    renderView();
    expect(await screen.findByText(
      "Saved searches · Headphones only · Listing ID unchanged · "
        + "Aurora ran different SQL after your repair.",
    )).toBeTruthy();
  });

  it("moves the Before on to the After with What changed?", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Before" }));
    await screen.findByText("Absent", { selector: ".retrieve-rank-value" });
    fireEvent.click(screen.getByRole("button", { name: "What changed?" }));
    const after = screen.getByRole("button", { name: "After" });
    expect(after.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(after);
    expect(await screen.findByRole("region", { name: "After the repair" })).toBeTruthy();
  });

  it("explains how the match survived from the After's own receipt", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Inspect the match" }));
    const dialog = await screen.findByRole("dialog", { name: "How the match survived" });
    expect(dialog.textContent).toContain(
      "Alex typed B0C2WWFCQB. Fuzzy matching found B0C2WWCFQB by comparing short groups of "
        + "characters. Neither of the other searches returned this listing.",
    );
    const math = within(dialog).getByRole("group", { name: "How the match scored" });
    expect([...math.children].map((line) => line.textContent)).toEqual([
      "Fuzzy matching #1", "1 / (60 + 1) = 0.01639", "Combined #1 → Final #1",
    ]);
    expect(await within(dialog).findByText(
      "The reranker reviewed only the 50 shortlisted products. In the original search, the "
        + "headphones were missing before that step.",
    )).toBeTruthy();
    const note = "The After is a saved Amazon Aurora PostgreSQL search.";
    expect(within(dialog).getByText(note)).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/20\d\d|December/);
    const whole = within(dialog).getByRole("link", { name: "Inspect the whole search" });
    expect(whole.getAttribute("href")).toContain(`event=${AFTER}`);
  });

  it("closes the match on Escape and returns focus to its button", async () => {
    renderView();
    const open = await screen.findByRole("button", { name: "Inspect the match" });
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog", { name: "How the match survived" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it("drops the equals sign when the saved value disagrees with the formula", async () => {
    records[AFTER] = repairedAfter(0.02);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Inspect the match" }));
    const dialog = await screen.findByRole("dialog");
    const math = within(dialog).getByRole("group", { name: "How the match scored" });
    expect(math.children[1].textContent).toBe("1 / (60 + 1) · Saved 0.02000");
    records[AFTER] = repairedAfter();
  });

  it("says when the run's k was not saved instead of assuming one", async () => {
    records[AFTER] = repairedAfter(1 / 61, null);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Inspect the match" }));
    const dialog = await screen.findByRole("dialog");
    const math = within(dialog).getByRole("group", { name: "How the match scored" });
    expect(math.children[1].textContent).toBe("The run’s k was not saved · Saved 0.01639");
    records[AFTER] = repairedAfter();
  });

  it("says so when reranking did not run for the After", async () => {
    records[AFTER] = repairedAfter(1 / 61, 60, "disabled");
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Inspect the match" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(
      "Reranking did not run for this search. In the original search, the headphones were "
        + "missing from the shortlist.",
    )).toBeTruthy();
    records[AFTER] = repairedAfter();
  });

  it("breaks the product's name after its brand", async () => {
    renderView();
    const name = await screen.findByRole("heading", { name: "Logitech Zone 900" });
    const parts = () => [...name.children].map((part) => part.textContent);
    await waitFor(() => expect(parts()).toEqual(["Logitech", "Zone 900"]));
  });

  it("links a Before with no After to its own saved search", async () => {
    vi.mocked(api.labSearches).mockResolvedValue(pair({ after: null, comparable: false }));
    renderView();
    const inspect = await screen.findByRole("link", { name: "Inspect this search" });
    expect(inspect.getAttribute("href")).toContain(`event=${BEFORE}`);
    expect(screen.queryByRole("button", { name: "What changed?" })).toBeNull();
  });

  it("reads each saved search once, however often the sides are switched", async () => {
    renderView();
    const before = await screen.findByRole("button", { name: "Before" });
    fireEvent.click(before);
    await screen.findByRole("region", { name: "Before the repair" });
    fireEvent.click(screen.getByRole("button", { name: "After" }));
    fireEvent.click(before);
    await screen.findByText("Absent", { selector: ".retrieve-rank-value" });
    expect(vi.mocked(api.retrievalEvent).mock.calls.filter(([id]) => id === BEFORE)).toHaveLength(1);
    expect(vi.mocked(api.retrievalEvent).mock.calls.filter(([id]) => id === AFTER)).toHaveLength(1);
    expect(api.labSearches).toHaveBeenCalledTimes(1);
  });
});

describe("the SQL note", () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("says nothing about the SQL when a search saved no digest", async () => {
    vi.mocked(api.labSearches).mockResolvedValue(pair({
      before: { search_event_id: BEFORE, occurred_at: "2026-10-04T18:16:03Z", search_sql_sha256: null },
      after: { search_event_id: AFTER, occurred_at: "2026-10-04T18:18:58Z", search_sql_sha256: null },
    }));
    renderView();
    await screen.findByRole("region", { name: "After the repair" });
    expect(screen.queryByText(/ran the same SQL|ran different SQL/)).toBeNull();
  });

  it("says when both searches ran the same SQL", async () => {
    vi.mocked(api.labSearches).mockResolvedValue(pair({
      after: { search_event_id: AFTER, occurred_at: "2026-12-12T10:08:00Z", search_sql_sha256: "sql-a" },
    }));
    renderView();
    expect(await screen.findByText(
      "Saved searches · Headphones only · Listing ID unchanged · "
        + "Both searches ran the same SQL.",
    )).toBeTruthy();
  });
});

describe("the listing read", () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("shows the typed ID while the listing is read, then marks the differences", async () => {
    let answer: (detail: ProductDetail) => void = () => undefined;
    vi.mocked(api.product).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderView();
    expect(await screen.findByRole("group", { name: "Alex typed B0C2WWFCQB" })).toBeTruthy();
    expect(screen.getByText("Reading the listing…")).toBeTruthy();
    answer(product);
    expect(await screen.findByRole("group", { name: "Listing ID B0C2WWCFQB" })).toBeTruthy();
    expect(screen.queryByText("Reading the listing…")).toBeNull();
  });

  it("says the IDs cannot be compared when the listing cannot be read", async () => {
    vi.mocked(api.product).mockRejectedValue(new Error("Product not found"));
    renderView();
    expect(await screen.findByText("The listing cannot be read, so the two IDs are not compared.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: /Listing ID/ })).toBeNull();
  });
});
