// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { askMosaicPromptHref } from "../../askMosaicEntry";
import { coreMosaicLabs } from "../../labMissions";
import { RetrievalEventsProvider } from "../../retrievalEvents";
import { seedRun } from "../../retrievalSeed";
import { fixtureCatalogPage } from "../../testProducts";
import type { ProductSummary, SearchResponse, SearchResultEventRecord } from "../../types";
import { RankShift } from "./RankShift";

vi.mock("../../api", async (original) => {
  const actual = await original<typeof import("../../api")>();
  return {
    ...actual,
    api: { ...actual.api, retrievalEvent: vi.fn(), retrievalEventProducts: vi.fn() },
  };
});

const mission = coreMosaicLabs.find((item) => item.stage === "rank")!;
const followUp = coreMosaicLabs.find((item) => item.stage === "reason")!.changed_requirement!;
const TARGET = mission.target_product_ids[0];
const K = seedRun.diagnostics!.retrieval_profile.rrf_k;
const SEARCH_ID = "55555555-5555-4555-8555-555555555555";
const SHIFTED = [1, 4, 2, 21, 3, 8, 22, 47];
const idAt = (combined: number) => (combined === 21 ? TARGET : 1000 + combined);
const bases = fixtureCatalogPage({}, 0, 1).products;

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
    semantic_rank: combined === 21 ? 10 : combined,
    rerank_rank: index + 1,
    scores: { rrf: combined === 21 ? 0.01429 : 0.02, rerank: combined === 21 ? 0.857 : 0.5 },
    provenance: { channels: { semantic: { rrf_contribution: combined === 21 ? 0.01429 : 0.02 } } },
  }));
}

function summary(combined: number): ProductSummary {
  const specs: ProductSummary["specs"] =
    combined === 21
      ? {
          resolution: { value: "3840x2160", source: "listing", quote: "4K" },
          usb_c_power_w: { value: 90, source: "listing", quote: "90W" },
        }
      : combined === 47
        ? { resolution: { value: "2560x1440", source: "title", quote: "1440p" } }
        : undefined;
  return {
    ...bases[0],
    product_id: idAt(combined),
    brand: "Acme",
    model: `M${combined}`,
    source_dataset: null,
    specs,
    signals: null,
  };
}

const onPage = [1, 2, 3, 4].map(summary);

function response(changes: Partial<SearchResponse> = {}): SearchResponse {
  return {
    search_event_id: SEARCH_ID,
    query: mission.query,
    normalized_query: mission.query,
    applied_filters: { ...mission.filters },
    results: onPage,
    diagnostics: {
      rerank_status: "applied",
      retrieval_profile: { rrf_k: K },
      candidate_counts: { fused_pool: 50 },
    } as unknown as SearchResponse["diagnostics"],
    ...changes,
  };
}

let candidates: SearchResultEventRecord[];

function renderView(run = response()) {
  return render(
    <RetrievalEventsProvider>
      <RankShift response={run} mission={mission} />
    </RetrievalEventsProvider>,
  );
}

const panel = () => screen.getByRole("complementary", { name: "Selected product" });
const fetchSpy = vi.fn();

beforeEach(() => {
  candidates = pool(SHIFTED);
  vi.stubGlobal("fetch", fetchSpy);
  vi.mocked(api.retrievalEvent).mockImplementation(async () => ({ run: {} as never, candidates }));
  vi.mocked(api.retrievalEventProducts).mockImplementation(async (id, ids) => ({
    search_event_id: id,
    products: ids.map((productId) =>
      summary([...Array(60).keys()].find((rank) => idAt(rank) === productId) as number),
    ),
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Lab 2's Rank view", () => {
  it("lists the reranked order with each product's change and follows the mission's target", async () => {
    renderView();
    const right = await screen.findByRole("list", { name: "Reranked positions" });
    expect(within(right).getAllByRole("listitem")).toHaveLength(8);
    expect(within(right).getByText("Up 17 places")).toBeTruthy();
    expect(within(right).getByText("Down 1 place")).toBeTruthy();
    expect(within(right).getByText("No change")).toBeTruthy();
    const followed = await within(right).findByRole("button", { name: /#4\s*Acme M21/ });
    expect(followed.getAttribute("aria-pressed")).toBe("true");
    expect(within(panel()).getByText("Up 17 places")).toBeTruthy();
    expect(within(panel()).getByText("#21")).toBeTruthy();
    expect(within(panel()).getByText(
      "The listing specifies a 3840 × 2160 resolution and 90 W charging over USB-C. "
        + "Its screen size is unconfirmed.",
    )).toBeTruthy();
  });

  it("puts the Retrieve and Rank switch in the title bar, with Rank as the current view", async () => {
    renderView();
    const views = await screen.findByRole("group", { name: "Playground saved examples" });
    const rank = within(views).getByRole("link", { name: "Rank" });
    expect(rank.getAttribute("aria-current")).toBe("page");
    const retrieve = within(views).getByRole("link", { name: "Retrieve" });
    expect(retrieve.getAttribute("aria-current")).toBeNull();
    expect(retrieve.getAttribute("href")).toMatch(/\?scene=recover-headphones$/);
  });

  it("links the 100W follow-up to Ask Mosaic with the question ready to send", async () => {
    renderView();
    expect(await screen.findByText("Saved search · Same 50 candidates in both orders")).toBeTruthy();
    const link = await screen.findByRole("link", { name: "Check the 100W follow-up" });
    expect(link.getAttribute("href")).toBe(askMosaicPromptHref(followUp.query));
  });

  it("names chart rows and the compare button briefly, and the panel by the listing", async () => {
    const listed = (combined: number, title: string) => ({
      ...summary(combined), source_dataset: "reviews-2023-v2", title,
    });
    vi.mocked(api.retrievalEventProducts).mockImplementation(async (id, ids) => ({
      search_event_id: id,
      products: ids.map((productId) => {
        const rank = [...Array(60).keys()].find((item) => idAt(item) === productId) as number;
        if (rank === 21) return listed(21, "ViewSonic VG2756-4K 27 Inch IPS 4K Docking Monitor");
        if (rank === 47) return listed(47, 'Acer CB273U bemipruzx 27" WQHD 2560 x 1440 IPS');
        return summary(rank);
      }),
    }));
    renderView();
    const right = await screen.findByRole("list", { name: "Reranked positions" });
    expect(await within(right).findByText("ViewSonic VG2756-4K")).toBeTruthy();
    expect(within(right).getByText("Acer CB273U")).toBeTruthy();
    expect(within(panel()).getByRole("heading", { name: "ViewSonic VG2756-4K" })).toBeTruthy();
    expect(within(panel()).getByRole("button", { name: "Compare ViewSonic and Acer" })).toBeTruthy();
  });

  it("collapses the combined ranks that did not reach the final window, one row per rank", async () => {
    renderView();
    const left = await screen.findByRole("list", { name: "Combined positions" });
    expect(within(left).getByText("#5–7")).toBeTruthy();
    const run = within(left).getByText("Three others").closest("li") as HTMLElement;
    expect(run.style.getPropertyValue("--rs-span")).toBe("3");
    expect(within(left).queryByText("#9–20")).toBeNull();
  });

  it("moves through a column with the arrow keys, following each row it reaches", async () => {
    renderView();
    const right = await screen.findByRole("list", { name: "Reranked positions" });
    const rows = await within(right).findAllByRole("button");
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    expect(rows[1].getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(rows[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[rows.length - 1]);
  });

  it("lights a row's line while the pointer rests on it", async () => {
    const { container } = renderView();
    const right = await screen.findByRole("list", { name: "Reranked positions" });
    const row = await within(right).findByRole("button", { name: /#8\s*Acme M47/ });
    fireEvent.pointerEnter(row);
    expect(container.querySelectorAll(".rs-line[data-hovered]")).toHaveLength(1);
    fireEvent.pointerLeave(row);
    expect(container.querySelectorAll(".rs-line[data-hovered]")).toHaveLength(0);
  });

  it("jumps from the chart to the selected product's details", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "View details" }));
    expect(document.activeElement).toBe(panel());
  });

  it("follows the product whose row is clicked, in either column", async () => {
    renderView();
    const right = await screen.findByRole("list", { name: "Reranked positions" });
    fireEvent.click(await within(right).findByRole("button", { name: /#8\s*Acme M47/ }));
    expect(within(panel()).getByText("Up 39 places")).toBeTruthy();
    expect(within(panel()).getByRole("heading", { name: "Acme M47" })).toBeTruthy();
    const left = screen.getByRole("list", { name: "Combined positions" });
    fireEvent.click(within(left).getByRole("button", { name: /#2\s*Acme M2/ }));
    expect(within(panel()).getByText("Down 1 place")).toBeTruthy();
  });

  it("shows the saved contributions, total and rerank score with the run's k and no equals sign", async () => {
    renderView();
    await screen.findByRole("list", { name: "Reranked positions" });
    const trigger = within(panel()).getByRole("button", { name: "See the calculation" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "How the positions combine" });
    expect(within(dialog).getByText(`1 / (${K} + 10)`)).toBeTruthy();
    expect(within(dialog).getAllByText("0.01429")).toHaveLength(2);
    expect(within(dialog).getByText(/relevance score for Acme M21 was 0\.857/)).toBeTruthy();
    expect(within(dialog).getByText(/ranked #21 in the combined list of 50/)).toBeTruthy();
    expect(dialog.textContent).not.toContain("=");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps Escape and the Tab trap after a click lands on the dialog's text", async () => {
    renderView();
    await screen.findByRole("list", { name: "Reranked positions" });
    const trigger = within(panel()).getByRole("button", { name: "See the calculation" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    // A click on plain text moves focus to the nearest focusable ancestor: the dialog itself.
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Close" }));
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("says the run does not record reranking instead of assuming it was off", async () => {
    renderView(response({ diagnostics: undefined }));
    expect(await screen.findByText(/does not record whether reranking ran/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Reranked positions" })).toBeNull();
    expect(screen.queryByText(/Reranking did not run/)).toBeNull();
  });

  it("says the names could not be read when the batch fails, keeping the true ranks", async () => {
    vi.mocked(api.retrievalEventProducts).mockRejectedValue(new Error("503"));
    renderView();
    expect(await screen.findByText(/product names could not be read/)).toBeTruthy();
    const right = screen.getByRole("list", { name: "Reranked positions" });
    expect(within(right).getByRole("button", { name: /#4\s*Product/ })).toBeTruthy();
  });

  it("says a missing saved value was not saved instead of computing one", async () => {
    candidates = candidates.map((row) =>
      row.product_id === TARGET ? { ...row, scores: {}, provenance: {} } : row,
    );
    renderView();
    await screen.findByRole("list", { name: "Reranked positions" });
    fireEvent.click(await within(panel()).findByRole("button", { name: "See the calculation" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/reranker's score for Acme M21 was not saved/)).toBeTruthy();
    expect(within(dialog).getAllByText(/not saved/).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("compares the followed product with the one that rose most, on the requirements the query states", async () => {
    renderView();
    await screen.findByRole("list", { name: "Reranked positions" });
    const open = await within(panel()).findByRole("button", {
      name: "Compare Acme M21 and Acme M47",
    });
    fireEvent.click(open);
    const dialog = screen.getByRole("dialog", { name: "Which one fits the request?" });
    expect(within(dialog).getAllByText("#21 → #4")).toHaveLength(1);
    expect(within(dialog).getByText("#47 → #8")).toBeTruthy();
    expect(within(dialog).getByText("3840 × 2160")).toBeTruthy();
    expect(within(dialog).getByText("2560 × 1440")).toBeTruthy();
    expect(within(dialog).getAllByText("Unconfirmed").length).toBeGreaterThan(0);
    expect(within(dialog).getByText(
      "Both monitors moved up. Check the listings against the request for a 27-inch 4K screen "
        + "and 90W charging.",
    )).toBeTruthy();
    expect(within(dialog).getByText(/The Acme M47 listing says 2560 × 1440/)).toBeTruthy();
    const whatIf = within(dialog).getByRole("link", { name: "What if Alex needs 100W?" });
    expect(whatIf.getAttribute("href")).toBe(askMosaicPromptHref(followUp.query));
  });

  it("takes the comparison's rows from the query, and offers none when it states no requirement", async () => {
    const { unmount } = renderView(response({ query: "monitor with 100W charging" }));
    await screen.findByRole("list", { name: "Reranked positions" });
    fireEvent.click(await within(panel()).findByRole("button", { name: /Compare/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/for 100W charging\./)).toBeTruthy();
    expect(within(dialog).queryByText("Resolution")).toBeNull();
    unmount();
    renderView(response({ query: "a good monitor" }));
    await screen.findByRole("list", { name: "Reranked positions" });
    expect(within(panel()).queryByRole("button", { name: /Compare/ })).toBeNull();
  });

  it("says the receipt is incomplete rather than draw from an inconsistent one", async () => {
    candidates[2].fused_rank = candidates[1].fused_rank;
    renderView();
    expect(
      await screen.findByText(/receipt is incomplete, so its order cannot be drawn/),
    ).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Reranked positions" })).toBeNull();
  });

  it("says the final order is the combined order when reranking did not run", async () => {
    candidates = pool([1, 2, 3, 4, 5, 6, 7, 8]);
    renderView(
      response({ diagnostics: { ...response().diagnostics!, rerank_status: "disabled" } }),
    );
    expect(
      await screen.findByText(
        "Reranking did not run for this search, so the final order is the combined order.",
      ),
    ).toBeTruthy();
    const right = screen.getByRole("list", { name: "Reranked positions" });
    // The mission's target sits at #21 in both orders, so it is pinned beneath the eight.
    expect(within(right).getAllByText("No change")).toHaveLength(9);
  });

  it("reads the receipt once and the names in one batch, with no other request", async () => {
    renderView();
    await screen.findByRole("button", { name: /Compare/ });
    fireEvent.click(
      within(screen.getByRole("list", { name: "Reranked positions" })).getByRole("button", {
        name: /#8/,
      }),
    );
    fireEvent.click(within(panel()).getByRole("button", { name: "See the calculation" }));
    await waitFor(() => expect(api.retrievalEvent).toHaveBeenCalledTimes(1));
    expect(api.retrievalEventProducts).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends a marker along the followed line on Replay and on a new selection", async () => {
    const { container } = renderView();
    await screen.findByRole("list", { name: "Reranked positions" });
    const tracer = () => container.querySelector(".rs-tracer");
    // The marker removes itself after its run, so each check follows its click at once.
    const beforeReplay = tracer();
    fireEvent.click(screen.getByRole("button", { name: "Replay the move" }));
    const replayed = tracer();
    expect(replayed).toBeTruthy();
    expect(replayed).not.toBe(beforeReplay);
    expect(container.querySelectorAll(".rs-lines path.rs-line")).toHaveLength(8);
    const right = screen.getByRole("list", { name: "Reranked positions" });
    fireEvent.click(within(right).getByRole("button", { name: /#8\s*Acme M47/ }));
    expect(tracer()).toBeTruthy();
    expect(tracer()).not.toBe(replayed);
  });
});
