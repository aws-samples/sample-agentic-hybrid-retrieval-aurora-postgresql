// @vitest-environment jsdom
import { pipelineRequests, shopSearchExamples } from "../labMissions";

import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type AgentStreamEvent } from "../api";
import { ASK_MOSAIC_EVENT, requestAskMosaic } from "../askMosaicEntry";
import { CommerceProvider } from "../commerce";
import { CommerceDrawer } from "../components/CommerceDrawer";
import { useCatalogSource } from "../catalogSource";
import { catalogData } from "../catalogData";

vi.mock("../catalogSource", async (importOriginal) => ({
  ...await importOriginal<typeof import("../catalogSource")>(),
  useCatalogSource: vi.fn(() => ({ dataset_id: null, real: false })),
}));

// Many assertions in this file await `findByText("Final recommendation")`, which
// Ask Mosaic renders only once the soft reveal has caught up with the stream.
// The reveal advances a few characters per requestAnimationFrame and then runs
// `TRAIL` characters past the end so the last words finish darkening, so those
// awaits wait on a real-time animation, not on a state update. A loaded CI
// runner has outrun findBy's 1000ms default before.
//
// The animation cannot simply be removed under test: defaulting `matchMedia` to
// reduced motion makes the reveal synchronous but fails tests that depend on
// motion, and "marks the answer as still being written" requires the reveal to
// be paced. A 5000ms budget costs nothing on success, because a passing
// assertion resolves the moment the label appears.
//
// Vitest isolates test files by default, so this stays scoped to this file.
configure({ asyncUtilTimeout: 5000 });
import { stageDwellMs } from "../components/ask-mosaic/useProgressiveStage";
import { mosaicLabManifest } from "../labMissions";
import { coreMosaicLabs, mosaicRetrievalExamples, shopMissionHref } from "../labMissions";
import { seedRun } from "../retrievalSeed";
import { fixtureCatalogPage } from "../testProducts";
import { starterPath } from "../starters";
import type {
  AgentResponse,
  CatalogPage as CatalogPageResponse,
  CatalogSuggestion,
  HealthResponse,
  ProductDetail,
  ProductSummary,
  ReadinessResponse,
  RetrievalDiagnostics,
  RetrievalExample,
  SearchResponse,
} from "../types";
import { CatalogPage } from "./CatalogPage";
import { HintsContext } from "../useHint";
import { gradeSetupRunCommand } from "../participantCommands";

// The label appears only after three timed stages have run in sequence: the
// progress phases hold for `stageDwellMs` each (three of them), the answer
// waits 180 ms to become visible, and then the soft reveal paces itself with
// each rAF frame earning at most 64 ms of progress. Under a busy full-suite run
// the frames stretch, so the reveal takes several times its nominal 3.6 s.
// The budget scales with the dwell and costs nothing on success.
// The progress status reaches its later phases after three dwells, on real timers too.
const STAGE_PHASES_TIMEOUT_MS = stageDwellMs * 3 + 8000;
const FINAL_RECOMMENDATION_TIMEOUT_MS = stageDwellMs * 4 + 8000;

function finalRecommendation(scope: Pick<typeof screen, "findByText">) {
  return scope.findByText("Final recommendation", {}, {
    timeout: FINAL_RECOMMENDATION_TIMEOUT_MS,
  });
}

vi.mock("../api", () => ({
  api: {
    labsState: vi.fn().mockResolvedValue({ labs: [] }),
    catalog: vi.fn(),
    suggestions: vi.fn(),
    search: vi.fn(),
    agentStream: vi.fn(),
    memoryStatus: vi.fn().mockResolvedValue({ memory_status: "not_configured", configuration: null }),
    examples: vi.fn(),
    health: vi.fn(),
    readiness: vi.fn(),
    product: vi.fn(),
    compareScopedProducts: vi.fn(),
    retrievalEvent: vi.fn().mockRejectedValue(new Error("No saved search in this test")),
  },
}));

/**
 * Shaped like `/api/retrieval/examples`, which serves `demo_queries.jsonl`
 * deduplicated in file order.
 *
 * Every row earns its place by making one rule in `starterPath` or
 * `starterExamples` falsifiable. Delete a row, or the rule it exists to prove,
 * and the expected order asserted below changes.
 *
 * - `D-001` (61 chars, `fts`+`vector`) is first in file order and longer than
 *   `D-005` (39 chars, same arm), which appears later. The `exact` pick has to
 *   take the shortest of its pool rather than the first, or `D-001` renders
 *   instead of `D-005`.
 * - `D-003` (41 chars) names both `fts` and `semantic`. `fts` must outrank
 *   `semantic` in `starterPath`, or `D-003` reclassifies into the `semantic`
 *   pool, where 41 beats `D-008`'s 44 and it becomes the "Semantic search" card
 *   instead.
 * - `D-004` (20 chars) names `pg_trgm`, `fts`, and `semantic`, shorter than
 *   every row in the `exact` pool. `pg_trgm` must outrank `fts` in
 *   `starterPath`, or `D-004` reclassifies as `exact` and wins that slot
 *   instead of `D-005`.
 * - `D-002` (53 chars, misspelled) is first among the misspelled rows and
 *   longer than `D-004` (20 chars), which appears later. The fuzzy matching box
 *   has to load the shortest of the lane rather than the first, or `D-002`
 *   loads instead of `D-004`.
 * - `D-007` (15 chars, `semantic` only) is shorter than every other row in the
 *   `semantic` pool, but its domain (`running_fitness`) is the one `D-005`
 *   already used for the `exact` pick. The `semantic` pick has to prefer an
 *   unused domain over the shortest query, or `D-007` wins instead of `D-008`.
 * - `D-006` (68 chars, `semantic`, unused domain `consumer_electronics`) is
 *   longer than `D-008`. Its presence proves the `semantic` pick is still the
 *   shortest of the *remaining* unused-domain rows once `D-007` is excluded,
 *   not merely the first one found.
 * - `D-008` (44 chars) names only `vector`, never the literal string
 *   `semantic`. It wins the `semantic` slot only if `starterPath` treats
 *   `vector` and `semantic` as the same arm, matching `TECHNIQUE_ARMS` in
 *   `starters.ts`.
 */
const examples: RetrievalExample[] = [
  {
    query_id: "D-001",
    domain: "consumer_electronics",
    query: "Find wireless noise-cancelling over-ear headphones under $200",
    expected_techniques: ["fts", "vector"],
    variant: 1,
  },
  {
    query_id: "D-002",
    domain: "running_fitness",
    query: "ergonmic ofice chair for ten long hour days at a desk",
    expected_techniques: ["pg_trgm", "semantic"],
    variant: 1,
  },
  {
    query_id: "D-003",
    domain: "home_office",
    query: "Quiet keyboard and mouse for shared desks",
    expected_techniques: ["fts", "semantic"],
    variant: 1,
  },
  {
    query_id: "D-004",
    domain: "consumer_electronics",
    query: "noice hedphones fast",
    expected_techniques: ["pg_trgm", "fts", "semantic"],
    variant: 1,
  },
  {
    query_id: "D-005",
    domain: "running_fitness",
    query: "Carbon-plated marathon shoes under $220",
    expected_techniques: ["fts", "vector"],
    variant: 1,
  },
  {
    query_id: "D-006",
    domain: "consumer_electronics",
    query: "A compact USB-C dock that can drive two monitors and charge a laptop",
    expected_techniques: ["semantic"],
    variant: 1,
  },
  {
    query_id: "D-007",
    domain: "running_fitness",
    query: "Trail shoes now",
    expected_techniques: ["semantic"],
    variant: 1,
  },
  {
    query_id: "D-008",
    domain: "home_office",
    query: "Quiet folding treadmill for small apartments",
    expected_techniques: ["vector"],
    variant: 1,
  },
];

const catalog = {
  ...fixtureCatalogPage({}, 0, 12),
  total: 200,
};
const suggestions: CatalogSuggestion[] = [
  {
    kind: "product",
    label: "Mosaic Auraluxe H9 Premium Wireless Headphones",
    query: "Mosaic Auraluxe H9 Premium Wireless Headphones",
    product_id: 1,
    domain: "consumer_electronics",
    brand: "Mosaic",
    category_key: "over-ear-headphones",
    category_path: "Audio > Over-Ear Headphones",
  },
  {
    kind: "brand",
    label: "Auraluxe",
    query: "Auraluxe",
    product_id: null,
    domain: null,
    brand: "Auraluxe",
    category_key: null,
    category_path: null,
  },
];

function rankedProduct(product: ProductSummary, finalRank: number): ProductSummary {
  return {
    ...product,
    signals: {
      fts: { rank: finalRank, raw_score: 0.7, rrf_contribution: 0.01 },
      fuzzy: { rank: null, raw_score: null, rrf_contribution: null },
      semantic: { rank: finalRank + 1, raw_score: 0.2, rrf_contribution: 0.01 },
      rrf_score: 0.02,
      pre_rerank_rank: finalRank + 1,
      pre_rerank_score: 0.02,
      rerank_score: 0.9 - finalRank / 10,
      final_rank: finalRank,
      score_semantics: "rank_fusion_then_bounded_rerank",
    },
  };
}

// The fixture question compares keyboards, so both picks are one kind of product:
// Ask Mosaic names a top pick only among alternatives of one kind.
const recommendations = catalog.products
  .slice(0, 2)
  .map((product, index) =>
    rankedProduct({ ...product, category_key: catalog.products[0].category_key }, index + 1));

/**
 * A real `search_event_id` shape, because the Shop hand-off now carries it: the
 * Playground rejects anything that is not shaped like a persisted event id, so a
 * placeholder here would prove the wrong thing.
 */
const SEARCH_EVENT_ID = "9614ed9b-4ceb-4aad-9276-4e69af2231b9";
/** The run a second search serves, so "the run on the URL changed" is checkable
 * rather than inferred from the absence of the first one. */
const SECOND_EVENT_ID = "3f0a9d1c-6b2e-4c7a-8d51-2e9f4a6b7c80";

/** A search that has been made and has not answered yet: the window in which the
 * URL used to carry the previous run. */
function deferredSearch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

const searchResponse: SearchResponse = {
  search_event_id: SEARCH_EVENT_ID,
  query: "quiet keyboard",
  normalized_query: "quiet keyboard",
  applied_filters: {},
  results: recommendations,
  diagnostics: {
    strategy: "hybrid_rrf_rerank",
    embedding_model_id: "cohere.embed-v4",
    embedding_dimensions: 1024,
    rerank_model_id: "cohere.rerank-v3-5",
    rerank_status: "applied",
    retrieval_profile: {} as RetrievalDiagnostics["retrieval_profile"],
    candidate_counts: { fused_pool: 18 },
    stage_timings_ms: {},
    total_latency_ms: 42,
  },
};

const labThreeRequest = mosaicRetrievalExamples.find((mission) => mission.id === "agentic-research")!;

const agentResponse: AgentResponse = {
  agent_run_id: "agent-1",
  question: "Compare quiet keyboards under $180",
  answer: "Choose the first product based on the cited switch evidence [1].",
  plan: [
    {
      query: "quiet mechanical keyboard for shared offices",
      filters: { max_price_cents: 18000, in_stock_only: true },
      purpose: "Retrieve products for: quiet mechanical keyboard for shared offices",
    },
  ],
  recommendations,
  citations: [
    {
      number: 1,
      evidence_id: 9001,
      evidence_type: "product_spec",
      product_id: recommendations[0].product_id,
      source_uri: "mosaic://evidence/9001",
      revision: "2026-08-01",
      title: "Acoustic switch specification",
      quote: "Measured for shared-office use.",
    },
    {
      number: 2,
      evidence_id: 9002,
      evidence_type: "product_spec",
      product_id: recommendations[1].product_id,
      source_uri: "mosaic://evidence/9002",
      revision: "2026-08-01",
      title: "Alternative keyboard specification",
      quote: "A lower-cost option with fewer mechanical controls.",
    },
  ],
  trace: [
    {
      sequence: 1,
      tool: "search_products",
      detail: "Retrieved a bounded hybrid candidate set.",
      retrieval_run_id: "search-1",
      result_count: 2,
      arguments: { max_price_cents: 18000 },
      outcome: "success",
      latency_ms: 412,
    },
    {
      sequence: 2,
      tool: "compare_products",
      detail: "Compared the returned shortlist.",
      retrieval_run_id: "search-1",
      result_count: 2,
      arguments: { product_ids: recommendations.map((product) => product.product_id) },
      outcome: "success",
      latency_ms: 8,
    },
    {
      sequence: 3,
      tool: "get_product_evidence",
      detail: "Resolved supporting product evidence.",
      retrieval_run_id: null,
      result_count: 2,
      arguments: { product_ids: recommendations.map((product) => product.product_id) },
      outcome: "success",
      latency_ms: 18,
    },
    {
      sequence: 4,
      tool: "synthesize_cited_answer",
      detail: "Synthesized the grounded recommendation.",
      retrieval_run_id: null,
      result_count: 2,
      arguments: { citation_count: 2 },
      outcome: "success",
      latency_ms: 220,
    },
  ],
};

const healthFixture: HealthResponse = {
  status: "ok",
  service: "catalog-hybrid-retrieval",
  models: {
    embedding: "cohere.embed-v4",
    rerank: "cohere.rerank-v3-5",
    agent: "anthropic.claude-sonnet-5",
    synthesis: "anthropic.claude-sonnet-5",
  },
  code_editor_url: "https://code.mosaic-workshop.example",
};

/**
 * Every retrieval index present and the corpus seeded: nothing about the
 * environment stands between the participant and Lab 1's own defect.
 */
const healthyReadiness: ReadinessResponse = {
  status: "ready",
  database_ready: true,
  model_space_ready: true,
  database: {
    database_name: "mosaic",
    server_version: "16.4",
    schema_ready: true,
    vector_version: "0.8.0",
    product_count: 500_000,
    embedded_product_count: 500_000,
    embedding_dimensions: 1024,
    embedding_model_ids: ["us.cohere.embed-v4:0"],
    premium_product_count: 120,
    evidence_product_count: 120,
    missing_retrieval_indexes: [],
    missing_retrieval_functions: [],
  },
  configured_models: {
    embedding: "us.cohere.embed-v4:0",
    rerank: "cohere.rerank-v3-5:0",
    agent: "anthropic.claude-sonnet-5",
    synthesis: "anthropic.claude-sonnet-5",
  },
  bedrock_credentials: { ready: true },
};

/** Lab 1's own mission, read from the manifest rather than restated here. */
const lab1 = coreMosaicLabs[0];

/**
 * One eligible result for Lab 1's request.
 *
 * The request has domain/category filters and no price or stock promise.
 * Its target comes from spelling similarity alone; the other methods must not
 * manufacture a second explanation for this repair.
 */
function lab1Result(
  productId: number,
  finalRank: number,
  fromFuzzy: boolean,
): ProductSummary {
  return {
    ...rankedProduct(catalog.products[0], finalRank),
    product_id: productId,
    title: productId === lab1.target_product_ids[0]
      ? "Logitech Zone 900"
      : `Alternative headphones ${productId}`,
    domain: "consumer_electronics",
    category_key: lab1.filters.category_key!,
    price_cents: null,
    availability: null,
    signals: {
      fts: { rank: null, raw_score: null, rrf_contribution: null },
      fuzzy: fromFuzzy
        ? { rank: 1, raw_score: 0.42, rrf_contribution: 0.016 }
        : { rank: null, raw_score: null, rrf_contribution: null },
      semantic: fromFuzzy
        ? { rank: null, raw_score: null, rrf_contribution: null }
        : { rank: finalRank, raw_score: 0.2, rrf_contribution: 0.016 },
      rrf_score: 0.016,
      pre_rerank_rank: finalRank,
      pre_rerank_score: 0.016,
      rerank_score: 0.9 - finalRank / 10,
      final_rank: finalRank,
      score_semantics: "rank_fusion_then_bounded_rerank",
    },
  };
}

/**
 * The run Lab 1's own chip produces: its query, under its own gates.
 *
 * `applied_filters` has to echo the mission's gates exactly, because the callout
 * refuses to grade a run that asked a different question. `fuzzy_in_pool` is
 * the diagnostic that distinguishes a disconnected arm from an arm that ran and
 * found nothing.
 */
function lab1Search(targetPresent: boolean): SearchResponse {
  return {
    search_event_id: SEARCH_EVENT_ID,
    query: lab1.query,
    normalized_query: lab1.query,
    applied_filters: { ...lab1.filters },
    results: targetPresent
      ? [lab1Result(lab1.target_product_ids[0], 1, true), lab1Result(3, 2, false)]
      : [lab1Result(3, 1, false), lab1Result(5, 2, false)],
    diagnostics: {
      ...searchResponse.diagnostics!,
      candidate_counts: {
        fused_pool: 18,
        fuzzy_in_pool: targetPresent ? 4 : 0,
      },
    },
  };
}

/**
 * What the service reports once Lab 1's repair is applied and searched: a Lab 1
 * record with the repaired file applied, and a search made after Lab 1 started on
 * the SQL Aurora runs. The lab gate verifies a good result only on all of it.
 */
function lab1Applied({ occurredAt = "2026-10-06T12:01:00Z", searchDigest = "a".repeat(64) } = {}) {
  vi.mocked(api.labsState).mockResolvedValue({
    labs: [{
      lab_id: 1, entry_state: null, started_at: "2026-10-06T12:00:00Z", source_state: "solved",
      database_state: "applied", detail: "", completed_at: null, next_step: null,
    }],
    applied_search_sql_sha256: "a".repeat(64),
  } as never);
  vi.mocked(api.retrievalEvent).mockResolvedValue({
    run: { search_event_id: SEARCH_EVENT_ID, occurred_at: occurredAt, diagnostics: { search_sql_sha256: searchDigest } },
    candidates: [],
  } as never);
}

const productDetail: ProductDetail = {
  ...recommendations[0],
  long_description: "A hushed board measured for shared desks.",
  canonical_group_id: "group-1",
  source_system: "mosaic_catalog",
  updated_at: "2026-08-01T00:00:00Z",
  media: [],
  reviews: [],
};

describe("CatalogPage", () => {
  beforeEach(() => {
    catalogData.clear();
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("scrollTo", vi.fn());
    window.history.replaceState({}, "", "/catalog");
    vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: null, real: false });
    vi.mocked(api.labsState).mockReset().mockResolvedValue({ labs: [] });
    // A saved search's record is per test; an earlier test's must not answer for this one.
    vi.mocked(api.retrievalEvent).mockReset().mockRejectedValue(new Error("No saved search in this test"));
    vi.mocked(api.catalog).mockReset();
    vi.mocked(api.suggestions).mockReset();
    vi.mocked(api.search).mockReset();
    vi.mocked(api.agentStream).mockReset();
    vi.mocked(api.memoryStatus).mockReset().mockResolvedValue({ memory_status: "not_configured", configuration: null });
    vi.mocked(api.examples).mockReset();
    vi.mocked(api.health).mockReset();
    vi.mocked(api.readiness).mockReset();
    vi.mocked(api.product).mockReset();
    vi.mocked(api.compareScopedProducts).mockReset();
    vi.mocked(api.health).mockResolvedValue(healthFixture);
    vi.mocked(api.readiness).mockResolvedValue(healthyReadiness);
    vi.mocked(api.product).mockResolvedValue(productDetail);
    vi.mocked(api.catalog).mockResolvedValue(catalog);
    vi.mocked(api.suggestions).mockResolvedValue({
      query: "aura",
      suggestions,
    });
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    vi.mocked(api.examples).mockResolvedValue(examples);
    vi.mocked(api.agentStream).mockImplementation(async (_question, _filters, onEvent) => {
      onEvent({
        type: "stage",
        id: "retrieve",
        path: "full_retrieval",
        title: "Retrieve",
        detail: "Searching the hybrid index.",
      });
      onEvent({ type: "answer_start", response: agentResponse });
      onEvent({ type: "answer_delta", delta: agentResponse.answer });
      onEvent({ type: "complete", response: agentResponse });
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.removeItem("mosaic-ask-builder-view");
  });

  it("reports what the run has found so far while it is still working", async () => {
    // The progress is built from the stream, not from the finished response:
    // `partial` carries retrieval that has already returned, so each finished
    // phase can state a count of real rows while the run is still going.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(api.agentStream).mockImplementation(async (_question, _filters, onEvent) => {
      onEvent({
        type: "stage",
        id: "rank",
        path: "full_retrieval",
        title: "Rank",
        detail: "Comparing the shortlist.",
      });
      onEvent({
        type: "partial",
        partial: {
          plan: agentResponse.plan,
          candidates: agentResponse.recommendations,
          trace: agentResponse.trace,
        },
      });
      await held;
      onEvent({ type: "complete", response: agentResponse });
    });

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    const progress = within(dialog).getByLabelText("Progress");
    // The progress presents one phase per dwell, so the status reaches the
    // comparing phase after a few of them.
    await waitFor(
      () => expect(within(progress).getByRole("status").textContent).toBe("Comparing the picks"),
      { timeout: STAGE_PHASES_TIMEOUT_MS },
    );
    const chips = within(progress).getByRole("list", { name: "Tools the Retrieval agent called" });
    const chip = (name: string) => within(chips).getByText(name).closest("li")!;
    // A finished tool gets a done dot and the time it took; the phase in
    // progress is the status line's spinner, not a chip.
    expect(chip("Search").dataset.state).toBe("done");
    expect(within(chip("Search")).getByText("412 ms")).toBeTruthy();
    expect(chip("Compare").dataset.state).toBe("done");
    expect(within(chips).queryByText("Comparing the picks")).toBeNull();
    expect(progress.querySelector(".pulse-dot")).not.toBeNull();
    expect(within(dialog).queryByText("Final recommendation")).toBeNull();

    release();
    await finalRecommendation(within(dialog));
    expect(within(dialog).queryByLabelText("Progress")).toBeNull();
    expect(within(dialog).getByRole("button", { name: /How the tools work/ })).toBeTruthy();
  }, stageDwellMs * 8 + 10_000);

  it("changes one status line in place while it waits, and ticks nothing", async () => {
    // Grounded synthesis cannot show a word until the answer has been checked, which
    // measured fourteen seconds on the live cluster. The wait is one spinner line
    // whose label changes with each phase; a counter inside a polite live region was
    // read out every second.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(api.agentStream).mockImplementation(async (_q, _f, onEvent) => {
      onEvent({
        type: "stage",
        id: "answer",
        path: "focused_follow_up",
        title: "Compose cited answer",
        detail: "Preparing an answer with sources.",
      });
      await held;
      onEvent({ type: "complete", response: agentResponse });
    });

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    const progress = within(dialog).getByLabelText("Progress");
    expect(progress.querySelector(".pulse-dot")).not.toBeNull();
    expect(progress.querySelectorAll("[role=status]")).toHaveLength(1);
    expect(progress.querySelector(".ask-run-elapsed")).toBeNull();
    const status = within(progress).getByRole("status");
    // The same element changes its words as the phases are presented; no digits tick.
    await waitFor(() => expect(status.textContent).toBe("Checking the sources"), {
      timeout: STAGE_PHASES_TIMEOUT_MS,
    });
    expect(status.textContent).not.toMatch(/\d/);

    release();
    await finalRecommendation(within(dialog));
    // The spinner line goes once the answer starts; the finished tools stay.
    expect(within(dialog).queryByLabelText("Progress")).toBeNull();
    expect(within(dialog).getByLabelText("Tools used")).toBeTruthy();
  }, stageDwellMs * 4 + 10_000);

  it("clears the conversation without dismissing the panel", async () => {
    // Shop's "Clear picks" closes the panel because it is a Shop control. This
    // one has to leave the reader inside the conversation it emptied, back on the
    // entry state, or clearing a thread means losing the thing you were reading.
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    // Nothing to discard yet.
    expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();

    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(dialog));

    fireEvent.click(within(dialog).getByRole("button", { name: "New conversation" }));
    expect(
      screen.getByRole("complementary", { name: "Ask Mosaic" }),
    ).toBeTruthy();
    expect(screen.queryByText("Final recommendation")).toBeNull();
    expect(screen.queryByText(agentResponse.question)).toBeNull();
    expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
    // Back on the entry state, ready for the next question.
    expect(
      within(dialog).getByRole("list", { name: "Example questions" }),
    ).toBeTruthy();
  });

  describe("New conversation after Alex’s monitor search", () => {
    const monitor = shopSearchExamples.find((example) => example.id === "keyword-monitor")!;

    async function openMonitorSearch() {
      vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: "reviews-2023-v2", real: true });
      renderPage();
      const searches = await screen.findByRole("group", { name: "Suggested searches" });
      fireEvent.click(within(searches).getByRole("button", { name: monitor.label }));
      await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
      openAskMosaic();
      return screen.getByLabelText("Ask Mosaic request") as HTMLInputElement;
    }

    it("clears the seeded query and focuses the empty composer even in the modal", async () => {
      vi.mocked(window.matchMedia).mockReturnValue({
        ...window.matchMedia(""),
        matches: true,
      });
      const input = await openMonitorSearch();
      expect(input.value).toBe(monitor.query);
      const panel = screen.getByRole("dialog", { name: "Ask Mosaic" });
      const close = within(panel).getByRole("button", { name: "Close Ask Mosaic" });
      await waitFor(() => expect(document.activeElement).toBe(close));
      fireEvent.click(within(panel).getByRole("button", { name: "Send request" }));
      fireEvent.click(close);
      openAskMosaic();
      const reopened = screen.getByRole("dialog", { name: "Ask Mosaic" });
      expect((within(reopened).getByLabelText("Ask Mosaic request") as HTMLInputElement).value)
        .toBe(monitor.query);
      fireEvent.click(within(reopened).getByRole("button", { name: "New conversation" }));
      const empty = within(reopened).getByLabelText("Ask Mosaic request") as HTMLInputElement;
      expect(empty.value).toBe("");
      await waitFor(() => expect(document.activeElement).toBe(empty));
      expect(within(reopened).queryByText("Search filters")).toBeNull();
    });

    it("sends a typed question without Shop filters across reopening until Shop changes", async () => {
      await openMonitorSearch();
      const firstQuestion = "Which monitor would you compare with the ViewSonic?";
      fireEvent.change(screen.getByLabelText("Ask Mosaic request"), { target: { value: firstQuestion } });
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      expect(vi.mocked(api.agentStream).mock.calls[0]?.slice(0, 2)).toEqual([
        firstQuestion, expect.objectContaining(monitor.filters),
      ]);
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      const panel = screen.getByRole("complementary", { name: "Ask Mosaic" });
      fireEvent.click(within(panel).getByRole("button", { name: "Close Ask Mosaic" }));
      openAskMosaic();
      const question = "Which headphones would you compare?";
      const input = screen.getByLabelText("Ask Mosaic request") as HTMLInputElement;
      expect.soft(input.value).toBe("");
      fireEvent.change(input, { target: { value: question } });
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      expect(vi.mocked(api.agentStream).mock.calls[1]?.slice(0, 2)).toEqual([question, {}]);
      expect(screen.queryByText("Search filters")).toBeNull();
      expect(new URLSearchParams(window.location.search).get("category_key")).toBe("monitor");
      expect(api.search).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Ask Mosaic picks")).toBeNull();

      const headphones = shopSearchExamples.find((example) => example.id === "keyword-headphones")!;
      fireEvent.click(screen.getByRole("button", { name: headphones.label }));
      await waitFor(() =>
        expect((screen.getByLabelText("Ask Mosaic request") as HTMLInputElement).value).toBe(headphones.query)
      );
      expect(screen.getByText("Search filters")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      expect(vi.mocked(api.agentStream).mock.calls[2]?.slice(0, 2)).toEqual([
        headphones.query, expect.objectContaining(headphones.filters),
      ]);
    });

    it("lets the shopper discard the seed before sending any question", async () => {
      const input = await openMonitorSearch();
      expect(input.value).toBe(monitor.query);
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      expect((screen.getByLabelText("Ask Mosaic request") as HTMLInputElement).value).toBe("");
      expect(screen.queryByText("Search filters")).toBeNull();
      expect(api.agentStream).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "keeps the composer empty after the setup starter, with a prior reset: %s",
      async (resetFirst) => {
        vi.mocked(window.matchMedia).mockReturnValue({ ...window.matchMedia(""), matches: true });
        await openMonitorSearch();
        if (resetFirst) {
          fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
        }
        fireEvent.click(screen.getByRole("button", { name: "Complete my setup" }));
        const send = await screen.findByRole("button", { name: "Send request" });
        const input = screen.getByLabelText("Ask Mosaic request") as HTMLInputElement;
        expect(input.value).toBe("");
        await waitFor(() => expect(document.activeElement).toBe(input));
        expect(new URLSearchParams(window.location.search).get("q")).toBe(monitor.query);
        expect(screen.queryByText("Search filters")).toBeNull();

        const followUp = "Can the ViewSonic charge my laptop at 100W?";
        fireEvent.change(input, { target: { value: input.value + followUp } });
        fireEvent.click(send);
        const [, followUpCall] = vi.mocked(api.agentStream).mock.calls;
        expect(followUpCall.slice(0, 2)).toEqual([followUp, {}]);
        expect(followUpCall[3]?.previous_agent_run_id).toBe(agentResponse.agent_run_id);
      },
    );
  });

  it("aborts an in-flight request when the conversation is cleared", async () => {
    let requestSignal: AbortSignal | undefined;
    vi.mocked(api.agentStream).mockImplementation(
      async (_question, _filters, _onEvent, _context, options) => {
        requestSignal = options?.signal;
        await new Promise<void>((_resolve, reject) => {
          requestSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await waitFor(() => expect(requestSignal).toBeDefined());

    fireEvent.click(within(dialog).getByRole("button", { name: "New conversation" }));

    expect(requestSignal?.aborted).toBe(true);
    expect(within(dialog).queryByText(agentResponse.question)).toBeNull();
    expect(
      within(dialog).getByRole("list", { name: "Example questions" }),
    ).toBeTruthy();
  });

  it("ends the answer in the store, with the cited products buyable", async () => {
    // The answer used to finish as prose. These are the same products the prose
    // names - `recommendations` is the cited set - and the bag button is the
    // cart the rest of the store uses, not a decorative one.
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(dialog));
    const top = within(dialog).getByLabelText(/Top pick/);
    const others = await within(dialog).findByLabelText("Other picks");
    expect(within(others).getAllByRole("listitem")).toHaveLength(recommendations.slice(0, 3).length - 1);

    fireEvent.click(within(top).getByRole("button", { name: /Add to bag/ }));
    expect(within(top).getByRole("button", { name: /In bag \(1\)/ })).toBeTruthy();
    expect(within(others).queryByRole("button", { name: /In bag/ })).toBeNull();
  }, stageDwellMs * 4 + 10_000);

  it("opens a chosen pick as a drawer beside the conversation, not a navigation", async () => {
    // Going deeper on a pick used to route to /products/:id, which tore the
    // shopper out of the conversation. The full catalog row now arrives as a
    // slide-over on the same page.
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(dialog));
    const top = within(dialog).getByLabelText(/Top pick/);
    fireEvent.click(within(top).getByRole("button", { name: /^Open / }));

    // Still on Shop, with the row fetched into a dialog above it.
    expect(window.location.pathname).toBe("/catalog");
    const drawer = await screen.findByRole("dialog", { name: "Product details" });
    expect(api.product).toHaveBeenCalledWith(recommendations[0].product_id);
    await within(drawer).findByText(productDetail.long_description);
    expect(
      within(drawer).getByRole("heading", { name: productDetail.title }),
    ).toBeTruthy();
    expect(
      within(drawer).getByRole("link", { name: /Full product page/ }),
    ).toBeTruthy();

    fireEvent.click(
      within(drawer).getByRole("button", { name: "Close product details" }),
    );
    // The drawer glides off, so its removal ends an exit animation rather
    // than landing on the same frame as the click.
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Product details" })).toBeNull());
    expect(
      screen.getByRole("complementary", { name: "Ask Mosaic" }),
    ).toBeTruthy();
  });

  function renderPage() {
    return render(
      <CommerceProvider>
        <CatalogPage />
      </CommerceProvider>,
    );
  }

  /** The header's Ask Mosaic pill, which is not part of this page, asks by event. */
  function openAskMosaic() {
    act(() => requestAskMosaic());
  }

  it("says which words the catalog does not carry, on the surface that searched", async () => {
    // Coverage was measured, served on every search response, and rendered only
    // by /search -- a route nothing linked to -- so no participant ever saw it.
    // It moved here with the page's deletion rather than dying with it.
    window.history.replaceState({}, "", "/catalog?q=quiet+keyboard+with+haptic+pedals");
    vi.mocked(api.search).mockResolvedValue({
      ...searchResponse,
      coverage: {
        confidence: "unanchored",
        unmatched_terms: ["haptic", "pedals"],
        terms: [],
        note: "Two request words are absent from the catalog vocabulary.",
      },
    });
    renderPage();

    const notice = await screen.findByTestId("coverage-notice");
    expect(within(notice).getByText("haptic")).toBeTruthy();
    expect(within(notice).getByText("pedals")).toBeTruthy();
  });

  it("runs a suggested search on its own terms, not inside the browsed category", async () => {
    const request = pipelineRequests.find((item) => item.id === "more-screen-space")!;
    // Reproduced against the running app: Running & fitness selected, then the
    // keyboard suggestion taken, returned twelve rowing machines. The retrieval
    // was right -- `domain` is an eligibility gate applied before ranking and it
    // was still on -- so the fix belongs to what the pill sends, not to ranking.
    window.history.replaceState({}, "", "/catalog?domain=running_fitness");
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    renderPage();
    await screen.findByText(catalog.products[0].model);

    const suggestion = screen.getByRole("button", {
      name: request.shop_label,
    });
    fireEvent.click(suggestion);

    await waitFor(() => expect(api.search).toHaveBeenCalled());
    const params = new URLSearchParams(window.location.search);
    expect(params.get("q")).toBe(request.query);
    // The gate the shopper was browsing under is gone, and so is the run that
    // was retrieved under it.
    expect(params.get("domain")).toBe("consumer_electronics");
    expect(params.get("event")).toBeNull();
    expect(vi.mocked(api.search).mock.calls.at(-1)?.[1]).toMatchObject(
      request.filters,
    );
  });

  it("keeps the browsed category for a query the shopper typed", async () => {
    // The other half of the rule, and the reason this is not a blanket clear: a
    // typed query refines the view in front of the shopper, and the gates it
    // forwards are what a lab verdict compares a run against.
    window.history.replaceState({}, "", "/catalog?domain=running_fitness");
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    renderPage();
    await screen.findByText(catalog.products[0].model);

    const field = screen.getByRole("combobox", { name: "Product search" });
    fireEvent.change(field, { target: { value: "carbon plate racing shoe" } });
    fireEvent.submit(field.closest("form")!);

    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("q")).toBe(
        "carbon plate racing shoe",
      ),
    );
    expect(new URLSearchParams(window.location.search).get("domain")).toBe(
      "running_fitness",
    );
  });

  it("offers no comparison while browsing, because nothing has granted anything", async () => {
    // The affordance and the authority arrive together. Browsing the catalog
    // issues no retrieval, so there is no search event, no grant, and nothing a
    // comparison could be authorised against.
    renderPage();
    await screen.findByText(catalog.products[0].model);

    expect(screen.queryByLabelText(/^Compare /)).toBeNull();
    expect(api.compareScopedProducts).not.toHaveBeenCalled();
  });

  it("compares ticked results through the retrieval that granted them", async () => {
    window.history.replaceState({}, "", "/catalog?q=quiet+keyboard");
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    vi.mocked(api.compareScopedProducts).mockResolvedValue({
      retrieval_scope_id: SEARCH_EVENT_ID,
      products: recommendations,
    });
    renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());

    const boxes = await screen.findAllByLabelText(/^Compare /);
    fireEvent.click(boxes[0]);
    // One tick is a selection, not a comparison. The server takes two.
    expect(api.compareScopedProducts).not.toHaveBeenCalled();
    fireEvent.click(boxes[1]);

    await waitFor(() =>
      expect(api.compareScopedProducts).toHaveBeenCalledWith(SEARCH_EVENT_ID, [
        recommendations[0].product_id,
        recommendations[1].product_id,
      ]),
    );

    // The rows that justify asking the server at all: a client filtering its own
    // result array could print the price, and could not print any of these.
    const panel = await screen.findByRole("region", {
      name: "Comparing selected products",
    });
    expect(within(panel).getByText("Found by")).toBeTruthy();
    expect(within(panel).getByText("Rank before reranking")).toBeTruthy();
    expect(within(panel).getByText("Rank shown to you")).toBeTruthy();
    // recommendations[0] carries fts rank 1 and semantic rank 2, no fuzzy.
    expect(within(panel).getAllByText("full-text search, semantic search").length).toBeGreaterThan(0);
  });

  it("reports a refused comparison instead of showing an empty table", async () => {
    // The scope refusal names no product, so it cannot be used to probe the
    // catalog. Swallowing it would leave the participant staring at a panel that
    // never fills in.
    window.history.replaceState({}, "", "/catalog?q=quiet+keyboard");
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    vi.mocked(api.compareScopedProducts).mockRejectedValue(
      new Error("That product is not granted by the supplied retrieval scope."),
    );
    renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());

    const boxes = await screen.findAllByLabelText(/^Compare /);
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);

    expect(
      await screen.findByText(/not granted by the supplied retrieval scope/),
    ).toBeTruthy();
  });

  it("distinguishes curated browsing from full-catalog retrieval", async () => {
    renderPage();

    expect(
      screen.getByText(
        "Search for a product, compare the details, or ask Mosaic to help you choose.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/photographed in one light/i)).toBeNull();
    const search = screen.getByRole("region", { name: "Mosaic product search" });
    expect(within(search).getAllByRole("button")).toHaveLength(1);
    const searchSubmit = within(search).getByRole("button", { name: "Search" });
    expect(searchSubmit.textContent).toBe("");
    expect(searchSubmit.querySelector("svg")).toBeTruthy();
    expect(document.querySelectorAll(".shop-suggested > button")).toHaveLength(pipelineRequests.length);
    expect(
      screen.getByRole("complementary", { name: "What Ask Mosaic does" })
        .contains(screen.getByRole("button", { name: "Ask Mosaic" })),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "Ask Mosaic" }).classList
        .contains("mosaic-ask-button"),
    ).toBe(true);
  });

  it("steps the illustrated journey aside while a query is on the URL", async () => {
    // With a query, the page's job is the result list. On a 1366x768 laptop the
    // imagery plus the full-height headline pushed the first result below the
    // fold, and on the surface whose whole point is watching a query break,
    // that put the break out of sight. The journey is not rendered at all: a
    // hidden <img> still downloads.
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    const { container, unmount } = renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());

    expect(container.querySelector(".shop-hero")?.className).toBe("shop-hero is-searching");
    expect(container.querySelector(".shop-journey")).toBeNull();
    // Search results retain the page's one h1 while the illustrated journey steps aside.
    // "Results for ..." is the display line, so the headline is for assistive
    // technology only.
    const searchingHeading = screen.getByRole("heading", { level: 1 });
    expect(searchingHeading.textContent).toBe("Find what fits your world.");
    expect(searchingHeading.closest(".sr-only")).not.toBeNull();
    unmount();

    window.history.replaceState({}, "", "/catalog");
    const opened = renderPage();
    const landingHeading = await screen.findByRole("heading", { level: 1, name: "Find what fits your world." });
    expect(landingHeading.closest(".sr-only")).toBeNull();
    expect(opened.container.querySelector(".shop-hero")?.className).toBe("shop-hero has-room");
    expect(opened.container.querySelector(".shop-hero #alex-workspace-image")).not.toBeNull();
    expect(opened.container.querySelector(".shop-journey img")).not.toBeNull();
    const shelf = await screen.findByRole("region", { name: "Workspace products" });
    expect(within(shelf).getByText(catalog.products[0].model)).toBeTruthy();
    const story = screen.getByRole("heading", { name: "Alex’s home office." });
    expect(story.compareDocumentPosition(shelf) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Browse all products" }));
    expect(await screen.findByRole("button", { name: /^All filters/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Alex’s home office." })).toBeNull();
  });

  it("runs named keyword and typo examples with their complete filters", async () => {
    vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: "reviews-2023-v2", real: true });
    window.history.replaceState({}, "", "/catalog?offset=36&brand=Unrelated&category_key=chair");
    renderPage();
    const examples = await screen.findByRole("group", { name: "Suggested searches" });
    // Two labelled rows: the lab searches, in lab order, then the rest to explore.
    expect(screen.queryByRole("group", { name: /Keywords|Typo|Intent/ })).toBeNull();
    const labs = within(examples).getByRole("group", { name: "Lab searches" });
    expect(within(labs).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Lab 1: a mistyped listing ID", "Lab 2: Alex’s monitor request"]);
    const explore = within(examples).getByRole("group", { name: "Explore" });
    expect(within(explore).queryByRole("button", { name: /^Lab / })).toBeNull();
    expect(within(explore).getAllByRole("button").length).toBe(
      within(examples).getAllByRole("button").length - 2,
    );
    fireEvent.click(within(examples).getByRole("button", { name: "Lab 1: a mistyped listing ID" }));
    await waitFor(() => expect(api.search).toHaveBeenCalledWith("B0C2WWFCQB",
      { domain: "consumer_electronics", category_key: "headphones" }, expect.any(Object)));
    const params = new URLSearchParams(window.location.search);
    expect(params.get("offset")).toBeNull();
    expect(params.get("brand")).toBeNull();
    // The ways to ask stay on screen after the search, with the active one marked.
    await screen.findByRole("region", { name: "How this search ran" });
    const row = screen.getByRole("group", { name: "Suggested searches" });
    const active = within(row).getByRole("button", { name: "Lab 1: a mistyped listing ID" });
    expect(active.getAttribute("aria-pressed")).toBe("true");
    expect(within(row).getAllByRole("button").filter((button) => button.getAttribute("aria-pressed") === "true")).toHaveLength(1);
  });

  it("searches again when the selected suggestion is already the current search", async () => {
    // The Lab 2 guide has participants select this chip after their repair: the
    // earlier, unrepaired result must not be kept just because the request matches.
    vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: "reviews-2023-v2", real: true });
    renderPage();
    const examples = await screen.findByRole("group", { name: "Suggested searches" });
    const chip = within(examples).getByRole("button", { name: "Lab 1: a mistyped listing ID" });
    fireEvent.click(chip);
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
    await screen.findByRole("region", { name: "How this search ran" });

    fireEvent.click(within(screen.getByRole("group", { name: "Suggested searches" }))
      .getByRole("button", { name: "Lab 1: a mistyped listing ID" }));

    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.search).mock.calls[1].slice(0, 2)).toEqual(vi.mocked(api.search).mock.calls[0].slice(0, 2));
  });

  it("inspects and reorders the same saved products without another search", async () => {
    const shifted = { ...searchResponse, results: recommendations.map((product, index) => ({
      ...product, signals: { ...product.signals!, pre_rerank_rank: index === 0 ? 24 : 2, final_rank: index + 1 },
    })) };
    vi.mocked(api.search).mockResolvedValue(shifted);
    window.history.replaceState({}, "", "/catalog?q=monitor");
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Compare positions" }));
    const panel = screen.getByRole("complementary", { name: "Search details for these products" });
    expect(within(panel).getByText("▲ 23")).toBeTruthy();
    expect(within(panel).getByText("2 products shown, from the shortlist of 18. Positions, not scores; — means that search did not return it.")).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Watch the ranking change in the Playground" }).getAttribute("href")).toContain(SEARCH_EVENT_ID);
    const titles = () => within(panel).getAllByRole("row").slice(1).map(row => within(row).getByRole("button").textContent);
    expect(titles()[0]).toBe(recommendations[0].title);
    fireEvent.click(within(panel).getByRole("button", { name: "Combined (RRF) order" }));
    expect(titles()[0]).toBe(recommendations[1].title);
    fireEvent.click(within(screen.getByRole("group", { name: "Results view" })).getByRole("button", { name: /^Shop$/ }));
    expect(screen.queryByRole("complementary", { name: "Search details for these products" })).toBeNull();
    expect(api.search).toHaveBeenCalledTimes(1);
  });

  it("does not invent positions or model activity when ranking signals are missing", async () => {
    vi.mocked(api.search).mockResolvedValue({ ...searchResponse,
      results: [{ ...recommendations[0], signals: null }],
      diagnostics: { ...searchResponse.diagnostics!, rerank_status: "disabled" },
    });
    window.history.replaceState({}, "", "/catalog?q=monitor");
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Compare positions" }));
    const panel = screen.getByRole("complementary", { name: "Search details for these products" });
    expect(within(panel).queryByText("Held")).toBeNull();
    // Three searches, then combined, reranked and change: no signals, no positions.
    expect(within(panel).getAllByText("—")).toHaveLength(6);
    expect(within(panel).getByText(/This request was not reranked/)).toBeTruthy();
    expect(within(panel).getByText(/^1 product shown, from the shortlist of \d+\./)).toBeTruthy();
  });

  it("runs hybrid retrieval from the Shop query and renders real rank signals", async () => {
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    renderPage();

    await waitFor(() => {
      expect(api.search).toHaveBeenCalledWith(
        "quiet keyboard",
        {},
        { limit: undefined, rerank: true, signal: expect.any(AbortSignal) },
      );
    });

    expect(await screen.findByText("Results for")).toBeTruthy();
    expect(screen.queryByText(/fused candidates/)).toBeNull();
    // The strip carries where the matches came from; the board below lists each search's top five, open.
    const strip = screen.getByRole("region", { name: "How this search ran" });
    expect(strip.textContent).not.toMatch(/Three searches ran/);
    const board = screen.getByRole("region", { name: "Each search's top five" });
    expect(within(board).getByRole("heading", { name: "Each search’s top five" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Results view" })).toBeTruthy();
    expect(board.closest("details")).toBeNull();
    // Board first, then grid: strip, then the board, then the products they feed.
    expect(strip.compareDocumentPosition(board) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      board.compareDocumentPosition(document.querySelector(".shop-products")!)
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(board.closest(".shop-board-slot")).toBeTruthy();
    // The count is a heading, so the outline runs h1, h2, h3 and skips nothing.
    expect(document.querySelector(".shop-results-heading > h2")).toBeTruthy();
    // "Why this match", not "Why ranked #3": a shopper choosing between two chairs
    // is asking what Mosaic noticed, and the position is inside.
    const productReceipt = screen
      .getAllByText("Why this match")[0]
      .closest("details");
    expect(productReceipt?.open).toBe(false);
    fireEvent.click(within(productReceipt!).getByText("Why this match"));
    // An arm that never returned this row says so without a position: a rank
    // there would be one Mosaic invented.
    expect(within(productReceipt!).getByText("Full-text search")).toBeTruthy();
    const missedArm = within(productReceipt!).getByText("Fuzzy matching").closest("li")!;
    expect(missedArm.textContent).toBe("Fuzzy matchingno match");
    expect(within(productReceipt!).getByText("Combined")).toBeTruthy();
    expect(within(productReceipt!).getByText("Final position")).toBeTruthy();
    expect(within(productReceipt!).getAllByText("#1").length).toBeGreaterThan(0);
    // No mechanism names on a product card, in any form.
    expect(productReceipt!.textContent).not.toMatch(/FTS|TRGM|pg_trgm|HNSW|RRF/);
    expect(screen.queryByText("RRF #2")).toBeNull();
    expect(api.catalog).not.toHaveBeenCalled();
  });

  it("hands the Playground the run it served, not just the words that produced it", async () => {
    // The link used to carry the query and the gates only, so following it made
    // the Playground re-run the request and mint a second event. The run behind
    // the results the shopper is looking at was then unreachable, and nothing
    // downstream could compare against it.
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    renderPage();

    const link = await screen.findByRole("link", {
      name: /Watch the ranking change in the Playground/,
    });
    const params = new URLSearchParams(link.getAttribute("href")!.split("?")[1]);

    expect(params.get("q")).toBe("quiet keyboard");
    expect(params.get("event")).toBe(SEARCH_EVENT_ID);
  });

  it("points at the way into the Playground once the first search has been on screen", async () => {
    window.localStorage.removeItem("mosaic-hint-shop-playground");
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    render(<HintsContext.Provider value><CommerceProvider><CatalogPage /></CommerceProvider></HintsContext.Provider>);
    const link = await screen.findByRole("link", { name: /Watch the ranking change in the Playground/ });
    const rect = { top: 100, left: 40, width: 200, height: 40, x: 40, y: 100, right: 240, bottom: 140, toJSON: () => ({}) } as DOMRect;
    link.getBoundingClientRect = () => rect;
    link.getClientRects = () => [rect] as unknown as DOMRectList;
    const tip = await screen.findByRole("dialog", { name: "Go deeper in the Playground" }, { timeout: 4000 });
    expect(tip.textContent).toContain("Tip");
  });

  it("records the served run on its own URL, so the header hand-off carries it too", async () => {
    // The header's Playground entry is built from the Shop URL alone, so a run
    // recorded only in component state would reach one hand-off path and not the
    // other.
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    renderPage();

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("event"))
        .toBe(SEARCH_EVENT_ID);
    });
    expect(new URLSearchParams(window.location.search).get("q")).toBe("quiet keyboard");
  });

  it("retires the recorded run the moment a second search replaces it", async () => {
    // The URL said `?q=<new query>&event=<run that answered the old one>` for as
    // long as the second search was in flight, and the Playground took delivery
    // of that link: it read the old run back and announced it as the exact run
    // behind results the shopper had never seen.
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard");
    renderPage();
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("event"))
        .toBe(SEARCH_EVENT_ID);
    });

    const secondRun = { ...searchResponse, search_event_id: SECOND_EVENT_ID };
    const inFlight = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValueOnce(inFlight.promise);
    const input = screen.getByRole("combobox", { name: "Product search" });
    fireEvent.change(input, { target: { value: "silent switches" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("q"))
        .toBe("silent switches");
    });
    expect(new URLSearchParams(window.location.search).get("event")).toBeNull();

    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);
    expect(document.querySelector(".shop-ranking-receipt")).toBeNull();

    await act(async () => {
      inFlight.resolve(secondRun);
    });

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("event"))
        .toBe(SECOND_EVENT_ID);
    });
  });

  it("does not re-stamp the pre-filter run onto the URL when filters are cleared", async () => {
    // Clearing the gates builds a fresh URL without the run on it, and the
    // recording effect used to put it straight back: same query, a pool that no
    // longer exists.
    window.history.replaceState({}, "", "/catalog?q=quiet%20keyboard&brand=Sonorra");
    renderPage();
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("event"))
        .toBe(SEARCH_EVENT_ID);
    });

    const inFlight = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValueOnce(inFlight.promise);
    fireEvent.click(screen.getAllByRole("button", { name: "Clear all" })[0]);

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("brand")).toBeNull();
    });
    expect(new URLSearchParams(window.location.search).get("q")).toBe("quiet keyboard");
    expect(new URLSearchParams(window.location.search).get("event")).toBeNull();
    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);
    expect(document.querySelector(".shop-ranking-receipt")).toBeNull();

    await act(async () => {
      inFlight.resolve({ ...searchResponse, search_event_id: SECOND_EVENT_ID });
    });

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("event"))
        .toBe(SECOND_EVENT_ID);
    });
  });

  it("scrolls a story handoff to results and leaves Ask Mosaic to the header's pill", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    window.history.replaceState(
      {},
      "",
      "/catalog?q=quiet%20keyboard&view=results",
    );

    renderPage();

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "start",
      });
    });
    // One entry point: no edge tab, no docked bar and no second invitation here.
    expect(screen.queryByRole("button", { name: /Try Ask Mosaic/ })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "What Ask Mosaic does" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Ask Mosaic" })).toBeNull();

    window.dispatchEvent(new Event(ASK_MOSAIC_EVENT));

    expect(await screen.findByRole("complementary", { name: "Ask Mosaic" })).toBeTruthy();
  });

  it("offers keyboard-selectable catalog matches before hybrid retrieval", async () => {
    renderPage();
    const input = screen.getByRole("combobox", { name: "Product search" });

    fireEvent.change(input, { target: { value: "a" } });
    await new Promise((resolve) => window.setTimeout(resolve, 220));
    expect(api.suggestions).not.toHaveBeenCalled();
    expect(
      screen.getByText("Keep typing: use at least 2 characters."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Search" }).hasAttribute("disabled"))
      .toBe(true);
    fireEvent.submit(input.closest("form")!);
    expect(api.search).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "aura" } });
    expect(
      screen.queryByText("Keep typing: use at least 2 characters."),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Search" }).hasAttribute("disabled"))
      .toBe(false);
    const listbox = await screen.findByRole("listbox");
    await waitFor(() => {
      expect(api.suggestions).toHaveBeenCalledWith(
        "aura",
        expect.any(AbortSignal),
      );
    });
    expect(
      within(listbox).getByRole("option", {
        name: /Mosaic Auraluxe H9 Premium Wireless Headphones/,
      }),
    ).toBeTruthy();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(api.search).toHaveBeenCalledWith(
        suggestions[0].query,
        {},
        { limit: undefined, rerank: true, signal: expect.any(AbortSignal) },
      );
    });
  });

  it("does not duplicate the visible suggested searches inside an empty field", () => {
    renderPage();
    const input = screen.getByRole("combobox", { name: "Product search" });

    expect(document.querySelector(".catalog-idle-suggestion")).toBeNull();
    fireEvent.submit(input.closest("form")!);
    expect(api.search).not.toHaveBeenCalled();
  });

  it("shows a catalog failure instead of substituting showcase products", async () => {
    vi.mocked(api.catalog).mockRejectedValue(new Error("Aurora catalog is unavailable"));
    renderPage();

    expect(
      await screen.findByText("Aurora catalog is unavailable"),
    ).toBeTruthy();
    expect(document.querySelectorAll("[data-product-id]")).toHaveLength(0);
    expect(screen.queryByText("Loading catalog")).toBeNull();
  });

  it("ends the loading message when a search fails and lets the same request retry", async () => {
    window.history.replaceState({}, "", "/catalog?q=quiet+keyboard");
    vi.mocked(api.search).mockRejectedValueOnce(new Error("Catalog connection timed out."));
    renderPage();

    await screen.findByText("Search unavailable");
    expect(screen.queryByText("Loading catalog")).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading products" })).toBeNull();
    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);

    vi.mocked(api.search).mockResolvedValueOnce(searchResponse);
    fireEvent.submit(screen.getByRole("combobox", { name: "Product search" }).closest("form")!);
    await waitFor(() => expect(document.querySelectorAll(".shop-product-grid [data-product-id]").length).toBeGreaterThan(0));
    expect(screen.queryByText("Search unavailable")).toBeNull();
  });

  it("keeps the newest catalog page when an older request resolves last", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    const pending: Array<(value: CatalogPageResponse) => void> = [];
    vi.mocked(api.catalog).mockImplementation(
      () => new Promise<CatalogPageResponse>((resolve) => pending.push(resolve)),
    );
    const latestProduct = {
      ...catalog.products[0],
      product_id: 987_654,
      model: "Newest filter result",
      title: "Newest filter result",
    };

    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Electronics" }));
    await waitFor(() => expect(api.catalog).toHaveBeenCalledTimes(2));

    await act(async () => pending[1]({
      ...catalog,
      products: [latestProduct],
      offset: 0,
      total: 1,
    }));
    expect(await screen.findByText("Newest filter result")).toBeTruthy();

    await act(async () => pending[0](catalog));
    expect(screen.getByText("Newest filter result")).toBeTruthy();
    expect(screen.queryByText(catalog.products[0].model)).toBeNull();
  });

  it("replaces browse products and headphones with loading until the chair search answers", async () => {
    const calls = pipelineRequests.find((request) => request.id === "focus-at-home")!;
    const comfort = pipelineRequests.find((request) => request.id === "comfortable-days")!;
    const headphones = { ...recommendations[0], product_id: 2, model: "WH-C720" };
    const chair = { ...recommendations[0], product_id: 370002, model: "Pro Mesh" };
    const first = deferredSearch<SearchResponse>();
    const second = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderPage();
    await screen.findByText(catalog.products[0].model);

    fireEvent.click(screen.getByRole("button", { name: calls.label }));
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);
    expect(screen.getByRole("status", { name: "Loading products" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Product pages" })).toBeNull();

    await act(async () => first.resolve({
      ...searchResponse, query: calls.query, applied_filters: { ...calls.filters }, results: [headphones],
    }));
    expect(document.querySelector('.shop-product-grid [data-product-id="2"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: comfort.label }));
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(2));
    expect(api.search).toHaveBeenLastCalledWith(
      comfort.query,
      comfort.filters,
      { limit: undefined, rerank: true, signal: expect.any(AbortSignal) },
    );
    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);
    expect(document.querySelector(".shop-ranking-receipt")).toBeNull();
    expect(document.querySelector(".shop-results-heading")?.textContent).toContain("Searching products");
    expect(screen.getByRole("status", { name: "Loading products" })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("event")).toBeNull();

    await act(async () => second.resolve({
      ...searchResponse, search_event_id: SECOND_EVENT_ID, query: comfort.query,
      applied_filters: { ...comfort.filters }, results: [chair],
    }));
    expect([...document.querySelectorAll(".shop-product-grid [data-product-id]")]
      .map((card) => card.getAttribute("data-product-id"))).toEqual(["370002"]);
    expect(screen.queryByRole("status", { name: "Loading products" })).toBeNull();
    expect(new URLSearchParams(window.location.search).get("event")).toBe(SECOND_EVENT_ID);
  });

  it("keeps chair results when an abandoned headphones search finishes later", async () => {
    const calls = pipelineRequests.find((request) => request.id === "focus-at-home")!;
    const comfort = pipelineRequests.find((request) => request.id === "comfortable-days")!;
    const first = deferredSearch<SearchResponse>();
    const second = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: calls.label }));
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
    const firstSignal = vi.mocked(api.search).mock.calls[0][2]?.signal;
    expect(firstSignal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: comfort.label }));
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(2));

    // The abandoned request is not only ignored, its own fetch is stopped: a
    // superseded filter change must not keep spending an Aurora query for a
    // result nothing will show.
    expect(firstSignal?.aborted).toBe(true);

    await act(async () => second.resolve({
      ...searchResponse, search_event_id: SECOND_EVENT_ID, query: comfort.query,
      results: [{ ...recommendations[0], product_id: 370002, model: "Pro Mesh" }],
    }));
    expect(await screen.findByText("Pro Mesh")).toBeTruthy();
    await act(async () => first.resolve({
      ...searchResponse, query: calls.query,
      results: [{ ...recommendations[0], product_id: 2, model: "WH-C720" }],
    }));
    expect([...document.querySelectorAll(".shop-product-grid [data-product-id]")]
      .map((card) => card.getAttribute("data-product-id"))).toEqual(["370002"]);
    expect(new URLSearchParams(window.location.search).get("event")).toBe(SECOND_EVENT_ID);
    expect(document.querySelector(".shop-query-state")?.textContent).toContain(comfort.query);
  });

  it("keeps the Ask Mosaic conversation without mixing its old picks into a new search", async () => {
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(screen.getByRole("textbox", { name: "Ask Mosaic request" }), {
      target: { value: agentResponse.question },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText("Ask Mosaic picks");
    const comfort = pipelineRequests.find((request) => request.id === "comfortable-days")!;
    const next = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: comfort.label }));
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
    expect(document.querySelectorAll(".shop-product-grid [data-product-id]")).toHaveLength(0);
    expect(screen.queryByText("Ask Mosaic picks")).toBeNull();
    expect(within(screen.getByRole("complementary", { name: "Ask Mosaic" }))
      .getByText(agentResponse.question)).toBeTruthy();

    await act(async () => next.resolve({
      ...searchResponse, search_event_id: SECOND_EVENT_ID, query: comfort.query,
      results: [{ ...recommendations[0], product_id: 370002, model: "Pro Mesh" }],
    }));
    expect([...document.querySelectorAll(".shop-product-grid [data-product-id]")]
      .map((card) => card.getAttribute("data-product-id"))).toEqual(["370002"]);
  });

  it("renders zero-result catalog arithmetic without an impossible range", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    vi.mocked(api.catalog).mockResolvedValue({
      ...catalog,
      products: [],
      total: 0,
    });
    renderPage();

    await waitFor(() => expect(
      document.querySelector(".shop-results-heading")?.textContent,
    ).toContain("0 products"));
    expect(document.querySelector(".shop-results-heading")?.textContent)
      .not.toContain("1-0");
  });

  it("reserves the product grid while the initial catalog request is pending", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    let releaseCatalog: (value: CatalogPageResponse) => void = () => {};
    vi.mocked(api.catalog).mockImplementation(
      () =>
        new Promise<CatalogPageResponse>((resolve) => {
          releaseCatalog = resolve;
        }),
    );

    renderPage();

    const loading = screen.getByRole("status", { name: "Loading products" });
    expect(loading.querySelectorAll(".catalog-skeleton-card")).toHaveLength(8);
    expect(loading.querySelector(".spin")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show more product domains" }),
    ).toBeTruthy();

    await act(async () => releaseCatalog(catalog));
  });

  it("synchronizes the domain control after a manual horizontal scroll", () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();

    const domains = screen.getByRole("navigation", { name: "Product domains" });
    Object.defineProperties(domains, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 500 },
      scrollLeft: { configurable: true, writable: true, value: 300 },
    });
    fireEvent.scroll(domains);

    expect(
      screen.getByRole("button", { name: "Show earlier product domains" }),
    ).toBeTruthy();
  });

  it("names the home-office domain Office, so Workspace means only Alex's picks", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all&domain=home_office");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    const domains = screen.getByRole("navigation", { name: "Product domains" });
    expect(within(domains).getByRole("button", { name: "Office" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(domains).queryByRole("button", { name: "Workspace" })).toBeNull();
    expect(within(screen.getByLabelText("Active filters")).getByRole("button", { name: /^Office/ })).toBeTruthy();
  });

  it("moves one shared indicator between product domains", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();
    await screen.findByText(catalog.products[0].model);

    const allProducts = screen.getByRole("button", { name: "All products" });
    const running = screen.getByRole("button", { name: "Running & fitness" });
    expect(allProducts.getAttribute("aria-pressed")).toBe("true");
    expect(running.getAttribute("aria-pressed")).toBe("false");
    expect(allProducts.querySelector(".shop-domain-indicator")).toBeTruthy();
    expect(document.querySelectorAll(".shop-domain-indicator")).toHaveLength(1);

    fireEvent.click(running);

    await waitFor(() => {
      expect(window.location.search).toContain("domain=running_fitness");
      expect(running.querySelector(".shop-domain-indicator")).toBeTruthy();
    });
    expect(allProducts.getAttribute("aria-pressed")).toBe("false");
    expect(running.getAttribute("aria-pressed")).toBe("true");
    expect(allProducts.querySelector(".shop-domain-indicator")).toBeNull();
    expect(document.querySelectorAll(".shop-domain-indicator")).toHaveLength(1);
  });

  it("shows the inspectable hybrid pipeline while Shop retrieval is pending", async () => {
    let releaseSearch: (value: SearchResponse) => void = () => {};
    vi.mocked(api.search).mockImplementation(
      () =>
        new Promise<SearchResponse>((resolve) => {
          releaseSearch = resolve;
        }),
    );
    window.history.replaceState({}, "", "/catalog?q=ergonomic%20mesh%20chair");
    renderPage();

    // One line, not a panel: it names what the single request does and claims no
    // stage-by-stage progress it cannot see.
    const searching = await screen.findByText("Searching Aurora…");
    expect(searching.closest("[role=status]")).toBeTruthy();
    expect(screen.queryByLabelText("What this search is doing")).toBeNull();
    expect(document.querySelectorAll(".shop-searching li")).toHaveLength(0);
    expect(
      screen.getByRole("status", { name: "Loading products" })
        .querySelectorAll(".catalog-skeleton-card"),
    ).toHaveLength(8);

    await act(async () => releaseSearch(searchResponse));
  });

  it("renders the Lab 3 experiment outcome on the Shop route it actually opens", async () => {
    window.history.replaceState(
      {},
      "",
      "/catalog?ask=1&mission=agentic-research&q=Compare%20quiet%20keyboards",
    );
    renderPage();

    await screen.findByRole("complementary", { name: "Ask Mosaic" });
    expect(document.querySelector(".lab-outcome")).toBeNull();

    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: labThreeRequest.query } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    expect(await screen.findByText("Looks grounded")).toBeTruthy();
    expect(vi.mocked(api.agentStream).mock.calls.at(-1)?.[4]?.useMemory).toBe(false);
    expect(screen.getByText("Check this run with the command below.")).toBeTruthy();
  });

  it("withholds memory from the Lab 3 request only, not from later questions on the page", async () => {
    window.history.replaceState(
      {},
      "",
      "/catalog?ask=1&mission=agentic-research&q=Compare%20quiet%20keyboards",
    );
    vi.mocked(api.memoryStatus).mockResolvedValue({
      memory_status: "connected",
      configuration: {
        memory_id: "memory-1",
        status: "ACTIVE",
        event_expiry_days: 30,
        strategies: [],
      },
    });
    renderPage();

    await screen.findByRole("complementary", { name: "Ask Mosaic" });
    const toggle = await screen.findByRole("checkbox", { name: "Use saved memories" });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);

    const box = screen.getByRole("textbox", { name: "Ask Mosaic request" });
    fireEvent.change(box, { target: { value: labThreeRequest.query } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.agentStream).mock.calls[0][4]?.useMemory).toBe(false);

    await screen.findByText("Looks grounded");
    fireEvent.change(box, { target: { value: "Which chair suits long days?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.agentStream).mock.calls[1][4]?.useMemory).toBe(true);
  });

  it("gives the finished Lab 3 run the guide's terminal command, with its run ID", async () => {
    // The guide grades Lab 3 from the saved run, so the command carries this
    // run's ID and the exercise is never run, and paid for, a second time.
    window.history.replaceState(
      {},
      "",
      "/catalog?ask=1&mission=agentic-research&q=Compare%20quiet%20keyboards",
    );
    renderPage();

    await screen.findByRole("complementary", { name: "Ask Mosaic" });
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: labThreeRequest.query } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    expect(await screen.findByText(gradeSetupRunCommand(agentResponse.agent_run_id))).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Prove this run/ })).toBeNull();
  });

  it("grades only the Lab 3 request, not a follow-up asked after it", async () => {
    window.history.replaceState(
      {},
      "",
      "/catalog?ask=1&mission=agentic-research&q=Compare%20quiet%20keyboards",
    );
    const declinedFollowUp: AgentResponse = {
      ...agentResponse,
      agent_run_id: "agent-follow-up",
      outcome: "declined",
      decline_reason: "insufficient_evidence",
      recommendations: [],
      citations: [],
    };
    let call = 0;
    vi.mocked(api.agentStream).mockImplementation(async (_q, _f, onEvent) => {
      call += 1;
      onEvent({ type: "complete", response: call === 1 ? agentResponse : declinedFollowUp });
    });
    renderPage();

    await screen.findByRole("complementary", { name: "Ask Mosaic" });
    const box = screen.getByRole("textbox", { name: "Ask Mosaic request" });
    fireEvent.change(box, { target: { value: labThreeRequest.query } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Looks grounded")).toBeTruthy();

    fireEvent.change(box, { target: { value: "My laptop needs 100W charging. Does this monitor still meet that need?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(2));

    expect(screen.queryByText("Answer declined")).toBeNull();
    expect(screen.getByText("Looks grounded")).toBeTruthy();
    expect(screen.getByText(gradeSetupRunCommand("agent-1"))).toBeTruthy();
  });

  it("keeps the Lab 3 banner and its command when Ask Mosaic is closed", async () => {
    window.history.replaceState(
      {},
      "",
      "/catalog?ask=1&mission=agentic-research&q=Compare%20quiet%20keyboards",
    );
    renderPage();

    await screen.findByRole("complementary", { name: "Ask Mosaic" });
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: labThreeRequest.query } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText(gradeSetupRunCommand(agentResponse.agent_run_id));

    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Ask Mosaic" }))
        .getByRole("button", { name: "Close Ask Mosaic" }),
    );

    const params = new URLSearchParams(window.location.search);
    expect(params.get("mission")).toBe("agentic-research");
    expect(params.has("ask")).toBe(false);
    expect(await screen.findByText(gradeSetupRunCommand(agentResponse.agent_run_id))).toBeTruthy();
  });

  it("opens Ask Mosaic, renders grounded receipts, and cross-highlights products", async () => {
    window.localStorage.setItem("mosaic-ask-builder-view", "off");
    renderPage();
    await screen.findByText(catalog.products[0].model);

    openAskMosaic();

    // One ask surface, and it is the panel. This used to also morph the Shop
    // header into a second composer, so asking meant typing into one field and
    // then watching a different field slide in beside the answer.
    const panel = screen.getByRole("complementary", { name: "Ask Mosaic" });
    expect(panel.hasAttribute("aria-modal")).toBe(false);
    expect(document.querySelector(".shop-main")?.hasAttribute("inert")).toBe(false);
    expect(
      screen.getAllByRole("textbox", { name: "Ask Mosaic request" }),
    ).toHaveLength(1);
    expect(within(panel).queryByText("Shop context")).toBeNull();
    expect(
      within(panel).queryByLabelText("Current search filters, passed to Ask Mosaic"),
    ).toBeNull();

    const starters = await within(panel).findByRole("list", { name: "Example questions" });
    const labThreeFirst = [
      ...pipelineRequests.filter((request) => request.id === "plan-workspace"),
      ...pipelineRequests.filter((request) => request.id !== "plan-workspace"),
    ];
    expect(within(starters).getAllByRole("button").map((button) => button.querySelector(".ask-start-label")?.textContent))
      .toEqual(labThreeFirst.map((request) => request.shop_label));
    expect(within(panel).queryByRole("list", { name: "Tools available to the agent" })).toBeNull();
    expect(within(panel).queryByText("Search with typos in it")).toBeNull();

    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    // The settled state: the progress has given way to the answer and a fold.
    await finalRecommendation(within(dialog));
    expect(within(dialog).queryByLabelText("Progress")).toBeNull();
    const fold = within(dialog).getByRole("button", { name: /How the tools work/ });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toMatch(/4 steps · 1 search · 2 sources/);
    fireEvent.click(fold);
    expect(await within(dialog).findByText(/Planned 1 search/)).toBeTruthy();

    // Sources: every cited record, numbered as the prose cites it.
    const sources = within(dialog).getByRole("region", { name: "Sources" });
    expect(within(sources).getByText("Measured for shared-office use.", { exact: false })).toBeTruthy();
    expect(within(dialog).queryByText("Still unknown")).toBeNull();
    expect(screen.getByText("Ask Mosaic picks")).toBeTruthy();
    expect(document.querySelector(".shop-results-heading h2")?.textContent)
      .toMatch(/^2 linked recommendations ·/);

    // Builder view, on unless the viewer turned it off, puts the recorded steps
    // and ranks on the page.
    expect(within(dialog).queryByRole("region", { name: "Builder view" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("switch", { name: "Show tool calls" }));
    const builder = within(dialog).getByRole("region", { name: "Builder view" });
    expect(within(builder).getAllByText("search_products").length).toBeGreaterThan(0);
    expect(within(builder).getByText(/max_price_cents|query=/)).toBeTruthy();
    expect(within(sources).getByText(/evidence 9001/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("switch", { name: "Show tool calls" }));

    // Pointing at a pick lights its card in Shop, and the other way round.
    const top = within(dialog).getByLabelText(/Top pick/);
    fireEvent.mouseEnter(top);
    expect(
      document.querySelector(".shop-product-card.assist-highlighted"),
    ).not.toBeNull();
    fireEvent.mouseLeave(top);
    expect(
      document.querySelector(".shop-product-card.assist-highlighted"),
    ).toBeNull();

    const linkedCatalogCard = document.querySelector(
      `[data-product-id="${recommendations[0].product_id}"]`,
    );
    expect(linkedCatalogCard).not.toBeNull();
    fireEvent.mouseEnter(linkedCatalogCard!);
    expect(top.hasAttribute("data-highlighted")).toBe(true);
    fireEvent.mouseLeave(linkedCatalogCard!);

    // The composer empties, so the next thing typed is a follow-up rather than
    // an edit of the question already answered above it.
    expect(
      within(dialog).getByRole<HTMLInputElement>("textbox", {
        name: "Ask Mosaic request",
      }).value,
    ).toBe("");

    fireEvent.click(within(dialog).getByRole("button", { name: "Compare top two" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(2));
    expect(api.agentStream).toHaveBeenNthCalledWith(
      2,
      `Compare ${recommendations[0].model} with ${recommendations[1].model}`
        + " and explain the decisive trade-offs.",
      {},
      expect.any(Function),
      {
        previous_agent_run_id: agentResponse.agent_run_id,
        previous_question: agentResponse.question,
        recommendations: recommendations.map((product) => ({
          product_id: product.product_id,
          title: product.title,
          model: product.model,
        })),
      },
      { signal: expect.any(AbortSignal), useMemory: false, sessionId: undefined },
    );

    // The follow-up appends to the conversation. It used to overwrite the single
    // stored response, so pressing "Compare top two" destroyed the answer that
    // named the two products being compared. It now waits under "Previous messages".
    expect(within(dialog).getAllByText("You asked")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: /Previous messages/ }));
    expect(within(dialog).getAllByText("You asked")).toHaveLength(2);
    expect(within(dialog).getByText(agentResponse.question)).toBeTruthy();
    expect(
      within(dialog).getByText(
        `Compare ${recommendations[0].model} with ${recommendations[1].model}`
        + " and explain the decisive trade-offs.",
      ),
    ).toBeTruthy();
  });

  it("shows a compact evidence path for a closed-world follow-up", async () => {
    window.localStorage.setItem("mosaic-ask-builder-view", "off");
    let invocation = 0;
    vi.mocked(api.agentStream).mockImplementation(
      async (_question, _filters, onEvent) => {
        invocation += 1;
        if (invocation === 1) {
          onEvent({
            type: "stage",
            id: "retrieve",
            path: "full_retrieval",
            title: "Retrieve",
            detail: "Searching the hybrid index.",
          });
        } else {
          onEvent({
            type: "stage",
            id: "rank",
            path: "focused_follow_up",
            title: "Inspect prior shortlist",
            detail: "Reading only the records needed for this follow-up.",
          });
        }
        onEvent({ type: "complete", response: agentResponse });
      },
    );

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(dialog));

    fireEvent.click(within(dialog).getByRole("button", { name: "Compare top two" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(2));

    await within(dialog).findByRole("button", { name: /Previous messages/ });
    fireEvent.click(within(dialog).getByRole("button", { name: /Previous messages/ }));
    await waitFor(
      () => expect(within(dialog).getAllByRole("button", { name: /How the tools work/ })).toHaveLength(2),
      { timeout: FINAL_RECOMMENDATION_TIMEOUT_MS },
    );
    const folds = within(dialog).getAllByRole("button", { name: /How the tools work/ });
    expect(folds[0].textContent).toContain("4 steps");
    expect(folds[1].textContent).toContain("3 steps");
    fireEvent.click(folds[1]);
    expect(within(dialog).getByText(/Read the follow-up\./)).toBeTruthy();
    expect(within(dialog).queryByText(/Searched the catalog\./)).toBeNull();
  });

  it("returns a new-candidate follow-up to the full retrieval path", async () => {
    let invocation = 0;
    vi.mocked(api.agentStream).mockImplementation(
      async (_question, _filters, onEvent) => {
        invocation += 1;
        onEvent({
          type: "stage",
          id: "retrieve",
          path: "full_retrieval",
          title: "Retrieve",
          detail: "Searching the hybrid index.",
        });
        onEvent({ type: "complete", response: agentResponse });
      },
    );

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(dialog));

    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: "Show me cheaper alternatives." } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalledTimes(2));

    await within(dialog).findByRole("button", { name: /Previous messages/ });
    fireEvent.click(within(dialog).getByRole("button", { name: /Previous messages/ }));
    await waitFor(
      () => expect(within(dialog).getAllByRole("button", { name: /How the tools work/ })).toHaveLength(2),
      { timeout: FINAL_RECOMMENDATION_TIMEOUT_MS },
    );
    const folds = within(dialog).getAllByRole("button", { name: /How the tools work/ });
    expect(folds[1].textContent).toContain("4 steps");
    expect(invocation).toBe(2);
  });

  it("marks the answer as still being written while deltas arrive", async () => {
    let release = () => {};
    vi.mocked(api.agentStream).mockImplementation(async (_question, _filters, onEvent) => {
      onEvent({
        type: "stage",
        id: "retrieve",
        path: "full_retrieval",
        title: "Retrieve",
        detail: "Searching the hybrid index.",
      });
      onEvent({ type: "answer_start", response: { ...agentResponse, answer: "" } });
      onEvent({ type: "answer_delta", delta: "Choose the first product" });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      onEvent({ type: "complete", response: agentResponse });
    });

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    // The newest characters are drawn one by one, so read the prose as a whole.
    await waitFor(() =>
      expect(dialog.querySelector(".ask-prose")?.textContent).toContain("Choose the first product"));
    // Still being written: the prose is arriving but nothing is final yet.
    expect(within(dialog).queryByText("Final recommendation")).toBeNull();
    expect(within(dialog).queryByRole("region", { name: "Sources" })).toBeNull();
    // Nothing to follow up on until the answer it would follow up on exists.
    expect(
      within(dialog).queryByRole("button", { name: "Compare top two" }),
    ).toBeNull();

    await act(async () => release());
    await finalRecommendation(within(dialog));
    expect(await within(dialog).findByRole("region", { name: "Sources" })).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Compare top two" }),
    ).toBeTruthy();
  });

  it("does not promote an interrupted answer stream to a final recommendation", async () => {
    vi.mocked(api.agentStream).mockImplementation(
      async (_question, _filters, onEvent) => {
        onEvent({
          type: "stage",
          id: "answer",
          path: "full_retrieval",
          title: "Compose cited answer",
          detail: "Preparing an answer with sources.",
        });
        onEvent({
          type: "answer_start",
          response: { ...agentResponse, answer: "" },
        });
        onEvent({ type: "answer_delta", delta: "Choose the first product" });
        throw new Error("Connection dropped before completion");
      },
    );

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    expect(
      await within(dialog).findByText("Connection dropped before completion"),
    ).toBeTruthy();
    expect(within(dialog).getByText("Request interrupted")).toBeTruthy();
    expect(within(dialog).queryByText("Final recommendation")).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Compare top two" }),
    ).toBeNull();
  });

  it("stops auto-following when the reader scrolls back through evidence", async () => {
    let emit: ((event: AgentStreamEvent) => void) | undefined;
    let release = () => {};
    vi.mocked(api.agentStream).mockImplementation(
      async (_question, _filters, onEvent) => {
        emit = onEvent;
        onEvent({
          type: "stage",
          id: "retrieve",
          path: "full_retrieval",
          title: "Retrieve",
          detail: "Searching the hybrid index.",
        });
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    );

    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    const thread = dialog.querySelector<HTMLElement>(".ask-mosaic-body")!;
    Object.defineProperties(thread, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 1200 },
      scrollTop: { configurable: true, writable: true, value: 1200 },
    });
    thread.scrollTop = 120;
    fireEvent.scroll(thread);
    act(() => {
      emit?.({
        type: "stage",
        id: "rank",
        path: "full_retrieval",
        title: "Rank",
        detail: "Comparing the shortlist.",
      });
    });

    await waitFor(
      () => expect(
        within(within(dialog).getByLabelText("Progress")).getByRole("status").textContent,
      ).toContain("Comparing the picks"),
      { timeout: STAGE_PHASES_TIMEOUT_MS },
    );
    expect(thread.scrollTop).toBe(120);
    release();
  });

  it("announces stage boundaries and final completion without announcing deltas", async () => {
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const dialog = screen.getByRole("complementary", { name: "Ask Mosaic" });
    expect(
      await within(dialog).findByText("The Retrieval agent finished its recommendation."),
    ).toBeTruthy();
    expect(
      within(dialog).getAllByRole("status")
        .filter((status) => status.textContent?.includes("finished its recommendation")),
    ).toHaveLength(1);
  });

  it("asks a starter question verbatim", async () => {
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();

    const focus = within(await screen.findByRole("list", { name: "Example questions" })).getAllByRole("button")
      .find((button) => button.textContent?.includes(pipelineRequests[0].shop_label));
    fireEvent.click(focus!);

    await waitFor(() =>
      expect(api.agentStream).toHaveBeenCalledWith(
        pipelineRequests[0].query,
        expect.objectContaining(pipelineRequests[0].filters),
        expect.any(Function),
        undefined,
        { signal: expect.any(AbortSignal), useMemory: false, sessionId: undefined },
      ),
    );
  });

  it("keeps Ask Mosaic starters within the selected domain", async () => {
    window.history.replaceState({}, "", "/catalog?domain=running_fitness");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    // Only the Lab 3 starter: it names no domain, so no domain can exclude it.
    const starters = screen.getByRole("list", { name: "Example questions" });
    expect(within(starters).getAllByRole("button").map((button) => button.textContent))
      .toEqual([expect.stringContaining("Complete my setup")]);
    expect(screen.getByRole("textbox", { name: "Ask Mosaic request" })).toBeTruthy();
  });

  it("runs Complete my setup with its own filters, not the Shop filters", async () => {
    window.history.replaceState(
      {},
      "",
      "/catalog?domain=consumer_electronics&category_key=headphones&brand=Logitech&q=quiet+headphones",
    );
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();

    const starters = await screen.findByRole("list", { name: "Example questions" });
    expect(within(starters).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(starters).getByRole("button", { name: /Complete my setup/ }));

    await waitFor(() => expect(api.agentStream).toHaveBeenCalled());
    const sent = vi.mocked(api.agentStream).mock.calls.at(-1)!;
    expect(sent[0]).toBe(pipelineRequests.find((request) => request.id === "plan-workspace")!.query);
    expect(sent[1]).not.toHaveProperty("brand");
    expect(sent[1]).not.toHaveProperty("domain");
    expect(sent[1]).not.toHaveProperty("category_key");
    const params = new URLSearchParams(window.location.search);
    expect(params.has("brand")).toBe(false);
    expect(params.has("domain")).toBe(false);
    expect(params.has("category_key")).toBe(false);
    expect(params.get("q")).toBe("quiet headphones");
  });

  it("does not suggest unrelated agent examples inside a category", async () => {
    window.history.replaceState({}, "", "/catalog?category_key=quiet-keyboards");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    const panel = screen.getByRole("complementary", { name: "Ask Mosaic" });
    const starters = within(panel).getByRole("list", { name: "Example questions" });
    expect(within(starters).getAllByRole("button")).toHaveLength(1);
    expect(within(starters).queryByRole("button", { name: /Focus at home/ })).toBeNull();
    expect(within(panel).getByText("Search filters")).toBeTruthy();
  });

  it("keeps the typo mission reachable from its guide with canonical filters", async () => {
    const mission = coreMosaicLabs.find((item) => item.stage === "retrieve")!;
    window.history.replaceState({}, "", shopMissionHref(mission, { view: "results" }));
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());
    expect(vi.mocked(api.search).mock.calls.at(-1)?.[1]).toMatchObject(mission.filters);
    expect(new URLSearchParams(window.location.search).get("mission")).toBe(mission.id);
  });

  it("runs the ranking lab with every guide constraint, including its category", async () => {
    const mission = coreMosaicLabs.find((item) => item.stage === "rank")!;
    window.history.replaceState({}, "", shopMissionHref(mission));
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());
    expect(vi.mocked(api.search).mock.calls.at(-1)?.[1]).toMatchObject(mission.filters);
    expect(vi.mocked(api.search).mock.calls.at(-1)?.[2]?.limit).toBe(mission.top_k);
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("event")).toBe(SEARCH_EVENT_ID));
    expect(new URLSearchParams(window.location.search).get("category_key")).toBe("monitor");
  });

  it("does not claim a fusion repair while the exercise state is unknown", async () => {
    const mission = coreMosaicLabs.find((item) => item.stage === "rank")!;
    const fusionK = seedRun.diagnostics!.retrieval_profile.rrf_k;
    const run = (fixed: boolean): SearchResponse => ({
      ...searchResponse,
      query: mission.query,
      applied_filters: { ...mission.filters },
      diagnostics: {
        ...searchResponse.diagnostics!,
        retrieval_profile: seedRun.diagnostics!.retrieval_profile,
      },
      results: [mission.target_product_ids[0], 1208825].map((id, index) => {
        const rank = index + 1;
        const contribution = 1 / (fusionK + (fixed ? rank : 1));
        return {
          ...catalog.products[0],
          product_id: id,
          domain: mission.filters.domain!,
          category_key: mission.filters.category_key!,
          brand: id === mission.target_product_ids[0] ? "PostureWorks" : "Mosaic",
          model: id === mission.target_product_ids[0] ? "Pro Mesh" : "Forma Ergonomic",
          availability: "in_stock",
          attributes: mission.filters.attributes ?? {},
          signals: {
            fts: { rank, raw_score: 1, rrf_contribution: contribution },
            fuzzy: { rank, raw_score: 1, rrf_contribution: contribution },
            semantic: { rank, raw_score: 1, rrf_contribution: contribution },
            rrf_score: 3 * contribution,
            pre_rerank_score: 3 * contribution,
            pre_rerank_rank: fixed ? rank : 3 - rank,
            final_rank: rank,
            rerank_score: 1 / rank,
            score_semantics: "rank_fusion_then_bounded_rerank",
          },
        };
      }),
    });
    window.history.replaceState({}, "", shopMissionHref(mission));
    vi.mocked(api.search).mockResolvedValueOnce(run(false)).mockResolvedValue(run(true));
    renderPage();
    const callout = await screen.findByRole("region", { name: "Lab 2 outcome" });
    expect(callout.textContent).not.toContain("Fusion now respects source rank");
    const link = within(callout).getByRole("link", { name: /Inspect saved search/ });
    expect(link.getAttribute("href")).toContain(`example=${mission.id}`);

  });

  it("holds Lab 2's results until the lab state is read, so they never flash and vanish", async () => {
    const mission = coreMosaicLabs.find((item) => item.stage === "rank")!;
    let answer!: (value: Awaited<ReturnType<typeof api.labsState>>) => void;
    vi.mocked(api.labsState).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    vi.mocked(api.search).mockResolvedValue({
      ...searchResponse, query: mission.query, applied_filters: { ...mission.filters },
    });
    window.history.replaceState({}, "", shopMissionHref(mission));
    renderPage();
    // Not even placeholder cards while the search runs: they too would appear and vanish.
    expect(screen.queryByRole("status", { name: "Loading products" })).toBeNull();
    await screen.findByText("Checking whether Lab 2 has started.");
    expect(screen.queryByText("Results for")).toBeNull();
    answer({ labs: [{
      lab_id: 2, entry_state: "started", started_at: "2026-10-06T12:00:00Z", source_state: "unsolved",
      database_state: "applied", detail: "", completed_at: null, next_step: null,
    }] } as never);
    await screen.findByText("Results for");
  });

  describe("Lab 2 results and the retry card share one lab-state read", () => {
    const startedLab = {
      lab_id: 2, entry_state: "started", started_at: "2026-10-06T12:00:00Z", source_state: "unsolved",
      database_state: "applied", detail: "", completed_at: null, next_step: null,
    };
    function openRankRequest() {
      const mission = coreMosaicLabs.find((item) => item.stage === "rank")!;
      vi.mocked(api.search).mockResolvedValue({
        ...searchResponse, query: mission.query, applied_filters: { ...mission.filters },
      });
      window.history.replaceState({}, "", shopMissionHref(mission));
      renderPage();
    }

    it("keeps the prepared results and Compare positions hidden when the state read fails", async () => {
      vi.mocked(api.labsState).mockRejectedValue(new Error("offline"));
      openRankRequest();
      await screen.findByText("Exercise state unavailable");
      expect(screen.queryByText("Results for")).toBeNull();
      expect(screen.queryByRole("button", { name: "Compare positions" })).toBeNull();
    });

    it("reveals the same saved search after a successful retry, without searching again", async () => {
      vi.mocked(api.labsState).mockRejectedValue(new Error("offline"));
      openRankRequest();
      const retry = await screen.findByRole("button", { name: "Retry state check" });
      expect(screen.queryByText("Results for")).toBeNull();
      vi.mocked(api.labsState).mockResolvedValue({ labs: [startedLab] } as never);
      fireEvent.click(retry);
      await screen.findByText("Results for");
      expect(screen.queryByText("Exercise state unavailable")).toBeNull();
      expect(api.search).toHaveBeenCalledTimes(1);
    });

    it("does not read the lab state a second time for the card", async () => {
      vi.mocked(api.labsState).mockResolvedValue({ labs: [startedLab] } as never);
      openRankRequest();
      await screen.findByText("Results for");
      await screen.findByRole("region", { name: "Lab 2 outcome" });
      // The page reads once before its search settles and once for the search's event id;
      // the card used to add a third read of its own.
      expect(api.labsState).toHaveBeenCalledTimes(2);
    });

    it("keeps results hidden when Lab 2 is not started", async () => {
      vi.mocked(api.labsState).mockResolvedValue({
        labs: [{ ...startedLab, entry_state: "not_started", started_at: null }],
      } as never);
      openRankRequest();
      await screen.findByText("Lab 2 / Not started");
      expect(screen.queryByText("Results for")).toBeNull();
      expect(screen.queryByRole("button", { name: "Compare positions" })).toBeNull();
    });
  });

  it("offers the compatible workspace request inside a monitor category", async () => {
    window.history.replaceState({}, "", "/catalog?domain=consumer_electronics&category_key=monitor");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    const starters = await screen.findByRole("list", { name: "Example questions" });
    const requests = within(starters).getAllByRole("button");
    expect(requests).toHaveLength(2);
    expect(requests[0].textContent).toContain("Complete my setup");
    expect(requests[1].textContent).toContain(pipelineRequests.find((request) => request.id === "more-screen-space")!.shop_label);
    fireEvent.click(requests[1]);
    await waitFor(() => expect(api.agentStream).toHaveBeenCalled());
    expect(vi.mocked(api.agentStream).mock.calls.at(-1)?.[1]).toMatchObject({
      domain: "consumer_electronics", category_key: "monitor",
    });
    const followUp = "Which monitor supports 90W charging?";
    fireEvent.change(screen.getByLabelText("Ask Mosaic request"), { target: { value: followUp } });
    fireEvent.click(await screen.findByRole("button", { name: "Send request" }));
    expect(vi.mocked(api.agentStream).mock.calls[1]?.slice(0, 2)).toEqual([
      followUp, expect.objectContaining({ domain: "consumer_electronics", category_key: "monitor" }),
    ]);
  });

  describe("Shop filters and Ask Mosaic starters", () => {
    const SHOP_FILTERS = "min_rating=4&in_stock_only=true&availability=in_stock";
    const CLEARED_NOTICE = "Shop filters were cleared for this lab request.";

    async function openStarters() {
      window.history.replaceState(
        {},
        "",
        `/catalog?domain=consumer_electronics&category_key=headphones&${SHOP_FILTERS}`,
      );
      renderPage();
      await screen.findByText(catalog.products[0].model);
      openAskMosaic();
      return screen.findByRole("list", { name: "Example questions" });
    }

    it("keeps Shop's rating, stock and availability for a starter that is not a lab", async () => {
      const starters = await openStarters();
      fireEvent.click(within(starters).getByRole("button", { name: /Focus at home/ }));
      await waitFor(() => expect(api.agentStream).toHaveBeenCalled());

      expect(vi.mocked(api.agentStream).mock.calls.at(-1)?.[1]).toMatchObject({
        min_rating: 4,
        in_stock_only: true,
        availability: "in_stock",
      });
      const params = new URLSearchParams(window.location.search);
      expect(params.get("min_rating")).toBe("4");
      expect(params.get("in_stock_only")).toBe("true");
      expect(params.get("availability")).toBe("in_stock");
      expect(screen.queryByText(CLEARED_NOTICE)).toBeNull();
    });

    it("drops them for a lab starter, in the request and in the URL", async () => {
      const starters = await openStarters();
      fireEvent.click(within(starters).getByRole("button", { name: /Complete my setup/ }));
      await waitFor(() => expect(api.agentStream).toHaveBeenCalled());

      const sent = vi.mocked(api.agentStream).mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(sent.min_rating).toBeUndefined();
      expect(sent.in_stock_only).toBeUndefined();
      expect(sent.availability).toBeUndefined();
      const params = new URLSearchParams(window.location.search);
      expect(params.has("min_rating")).toBe(false);
      expect(params.has("in_stock_only")).toBe(false);
      expect(params.has("availability")).toBe(false);
      expect(screen.getByText(CLEARED_NOTICE)).toBeTruthy();
    });

    it("says nothing when a lab starter had no Shop filters to clear", async () => {
      window.history.replaceState({}, "", "/catalog");
      renderPage();
      await screen.findByText(catalog.products[0].model);
      openAskMosaic();
      const starters = await screen.findByRole("list", { name: "Example questions" });
      fireEvent.click(within(starters).getByRole("button", { name: /Complete my setup/ }));
      await waitFor(() => expect(api.agentStream).toHaveBeenCalled());

      expect(screen.queryByText(CLEARED_NOTICE)).toBeNull();
    });
  });

  it("uses real categories for saved links and resets pagination for an Ask Mosaic starter", async () => {
    vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: "reviews-2023-v2", real: true });
    window.history.replaceState({}, "", "/catalog?offset=36&domain=consumer_electronics&category_key=over-ear-headphones");
    renderPage();
    await waitFor(() => expect(api.catalog).toHaveBeenCalledWith(
      expect.objectContaining({ category_key: "headphones", domain: "consumer_electronics" }),
      36, undefined, "featured", "all",
    ));
    openAskMosaic();
    const starters = await screen.findByRole("list", { name: "Example questions" });
    fireEvent.click(within(starters).getByRole("button", { name: /Focus at home/ }));
    await waitFor(() => expect(api.agentStream).toHaveBeenCalled());
    expect(vi.mocked(api.agentStream).mock.calls.at(-1)?.[1]).toMatchObject({
      domain: "consumer_electronics", category_key: "headphones",
    });
    expect(new URLSearchParams(window.location.search).has("offset")).toBe(false);
    expect(new URLSearchParams(window.location.search).get("category_key")).toBe("headphones");
  });

  it("throws rather than silently mislabeling a row that names no known retrieval arm", () => {
    // `starterPath` used to fall through to a catch-all "plain" label for
    // anything it could not classify. Every real `demo_queries.jsonl` row
    // names at least one of pg_trgm/fts/semantic/vector, so a row naming none
    // of them is a fixture-contract violation, not a case the panel should
    // silently render a label for.
    expect(() =>
      starterPath({
        query_id: "D-999",
        domain: "consumer_electronics",
        query: "malformed row with no retrieval arm",
        expected_techniques: ["rerank", "filters"],
        variant: 1,
      }),
    ).toThrow(/no known search/);
  });

  it("opens contextual filters and keeps active constraints visible", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();
    await screen.findByText(catalog.products[0].model);

    fireEvent.click(screen.getByRole("button", { name: "All filters" }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });
    expect(dialog).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Category" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      within(dialog).getByRole("button", { name: "Availability" })
        .getAttribute("aria-expanded"),
    ).toBe("false");

    fireEvent.click(within(dialog).getByRole("button", { name: "Availability" }));
    fireEvent.click(within(dialog).getByRole("radio", { name: "In stock" }));
    expect(window.location.search).toContain("availability=in_stock");
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(await screen.findByRole("button", { name: /In stock/ })).toBeTruthy();

    openAskMosaic();
    const assist = screen.getByRole("complementary", { name: "Ask Mosaic" });
    const context = within(assist).getByLabelText(
      "Current search filters, passed to Ask Mosaic",
    );
    expect(within(context).getByText("Search filters")).toBeTruthy();
    expect(within(context).getByText("In stock")).toBeTruthy();
  });

  it("lists every category in the filter sheet during a search", async () => {
    // A search loads no browse page, and the menus used to read the browse
    // page's facets, so after a search Category offered only "All products".
    window.history.replaceState({}, "", "/catalog?q=Logitec+Zone+900&category_key=headphones");
    vi.mocked(api.catalog).mockResolvedValue({
      ...catalog,
      facets: {
        ...catalog.facets,
        category_key: [
          { value: "headphones", count: 900 },
          { value: "monitor", count: 400 },
        ],
      },
    });
    renderPage();
    await waitFor(() => expect(api.search).toHaveBeenCalled());
    expect(api.catalog).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^All filters/ }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });

    expect(await within(dialog).findByRole("radio", { name: /Monitor/ })).toBeTruthy();
    // The category menu is counted without its own choice, so the others stay.
    const [filters, offset, limit, , collection] = vi.mocked(api.catalog).mock.calls[0];
    expect(filters.category_key).toBeUndefined();
    expect([offset, limit, collection]).toEqual([0, 1, "all"]);
    fireEvent.click(within(dialog).getByRole("radio", { name: /Monitor/ }));
    expect(window.location.search).toContain("category_key=monitor");
    expect(window.location.search).toContain("q=Logitec");
  });

  it("keeps the other categories on offer once one is chosen", async () => {
    window.history.replaceState({}, "", "/catalog?category_key=headphones");
    vi.mocked(api.catalog).mockImplementation(async (filters) => ({
      ...catalog,
      facets: {
        ...catalog.facets,
        category_key: filters.category_key
          ? [{ value: "headphones", count: 900 }]
          : [
            { value: "headphones", count: 900 },
            { value: "monitor", count: 400 },
          ],
      },
    }));
    renderPage();
    await screen.findByText(catalog.products[0].model);

    fireEvent.click(screen.getByRole("button", { name: /^All filters/ }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });

    expect(await within(dialog).findByRole("radio", { name: /Monitor/ })).toBeTruthy();
  });

  it("contains filter focus, makes the background inert, and restores its trigger", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    const opener = screen.getByRole("button", { name: "Brand" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "Filters" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelector(".shop-canvas")?.hasAttribute("inert")).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
    expect(
      within(dialog).getByRole("button", { name: "Category" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(dialog).getByRole("button", { name: "Brand" })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    const close = within(dialog).getByRole("button", { name: "Close filters" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    close.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(focusable.at(-1));

    fireEvent.click(close);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull()
    );
    expect(document.querySelector(".shop-canvas")?.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(opener);
  });

  it("debounces the price slider instead of committing every drag tick", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    fireEvent.click(screen.getByRole("button", { name: "Price" }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });
    const minInput = within(dialog).getByRole("slider", { name: "Minimum price" }) as HTMLInputElement;

    // Entered only around the drag itself, and left before the test ends:
    // the initial render above needs real timers for its own async data load,
    // and faking `requestAnimationFrame` as well would stall Motion's
    // animation loop until `vi.useRealTimers()` restores it, leaking a queued
    // animation frame into whichever test runs next.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(minInput, { target: { value: "100" } });
      fireEvent.change(minInput, { target: { value: "200" } });
      fireEvent.change(minInput, { target: { value: "300" } });

      // The handle tracks the drag immediately...
      expect(minInput.value).toBe("300");
      // ...but three drag ticks must not become three committed filters, each
      // replacing browser history and starting its own catalog search.
      expect(window.location.search).not.toContain("min_price_cents");
      expect(api.search).not.toHaveBeenCalled();

      act(() => vi.advanceTimersByTime(300));

      expect(window.location.search).toContain("min_price_cents=30000");
      expect(minInput.value).toBe("300");
    } finally {
      // Unmount while fake timers are still active: `CatalogSearchComposer`'s
      // own idle-suggestion timer was scheduled against the faked
      // `setTimeout`, and its effect cleanup calls `clearTimeout` on
      // unmount. Switching to the real implementation first would hand that
      // call a fake id instead, which can collide with an unrelated real
      // timer's id in a later test.
      cleanup();
      vi.useRealTimers();
    }
  });

  it("flushes the price draft immediately once the handle is released", async () => {
    window.history.replaceState({}, "", "/catalog?collection=all");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    fireEvent.click(screen.getByRole("button", { name: "Price" }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });
    const minInput = within(dialog).getByRole("slider", { name: "Minimum price" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(minInput, { target: { value: "150" } });
      expect(window.location.search).not.toContain("min_price_cents");

      fireEvent.pointerUp(minInput);
      expect(window.location.search).toContain("min_price_cents=15000");
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("closes the sidecar and can restore the underlying Shop results", async () => {
    renderPage();
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    expect(screen.getByRole("complementary", { name: "Ask Mosaic" })).toBeTruthy();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText("Ask Mosaic picks");

    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Ask Mosaic" }))
        .getByRole("button", { name: "Close Ask Mosaic" }),
    );
    expect(screen.queryByRole("complementary", { name: "Ask Mosaic" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear picks" }));
    expect(screen.queryByText("Ask Mosaic picks")).toBeNull();
    expect(screen.getByRole("region", { name: "Workspace products" })).toBeTruthy();
  });

  it("reopens a settled answer without replaying its presentation queue", async () => {
    window.localStorage.setItem("mosaic-ask-builder-view", "off");
    renderPage();
    await screen.findByText(catalog.products[0].model);
    const opener = screen.getByRole("button", { name: "Ask Mosaic" });
    fireEvent.click(opener);
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await finalRecommendation(screen);

    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Ask Mosaic" }))
        .getByRole("button", { name: "Close Ask Mosaic" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reopen Ask Mosaic" }));

    const reopened = screen.getByRole("complementary", { name: "Ask Mosaic" });
    expect(within(reopened).getByText("Final recommendation")).toBeTruthy();
    expect(within(reopened).queryByLabelText("Progress")).toBeNull();
    expect(
      within(reopened).getByRole("button", { name: /How the tools work/ }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("closes only the top cart drawer when Ask Mosaic is still open", async () => {
    render(
      <CommerceProvider>
        <CatalogPage />
        <CommerceDrawer />
      </CommerceProvider>,
    );
    await screen.findByText(catalog.products[0].model);
    openAskMosaic();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Ask Mosaic request" }),
      { target: { value: agentResponse.question } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const assist = screen.getByRole("complementary", { name: "Ask Mosaic" });
    await finalRecommendation(within(assist));
    fireEvent.click(
      within(assist).getAllByRole("button", { name: /Add to bag/ })[0],
    );
    expect(await screen.findByRole("dialog", { name: /Your bag/ })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /Your bag/ })).toBeNull());
    expect(
      screen.getByRole("complementary", { name: "Ask Mosaic" }),
    ).toBeTruthy();
  });

  it("uses modal semantics, inert background, focus trap, and focus restoration on overlays", async () => {
    const nativeFocus = HTMLElement.prototype.focus;
    // JSDOM does not enforce the browser's inert focus boundary.
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(
      function (this: HTMLElement, options?: FocusOptions) {
        if (!this.closest("[inert]")) nativeFocus.call(this, options);
      },
    );
    try {
      vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      renderPage();
      await screen.findByText(catalog.products[0].model);
      const opener = screen.getByRole("button", { name: "Ask Mosaic" });
      opener.focus();
      fireEvent.click(opener);

      const dialog = screen.getByRole("dialog", { name: "Ask Mosaic" });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(document.querySelector(".shop-main")?.hasAttribute("inert")).toBe(true);
      const close = within(dialog).getByRole("button", { name: "Close Ask Mosaic" });
      await waitFor(() => expect(document.activeElement).toBe(close));

      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      // Shift+Tab from the first control wraps to the last, whichever control leads.
      focusable[0].focus();
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(focusable.at(-1));

      fireEvent.click(close);
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Ask Mosaic" })).toBeNull()
      );
      expect(document.querySelector(".shop-main")?.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Ask Mosaic" }),
      );
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("names the reproduced Lab 1 fault when the target never comes back", async () => {
    // The break-first journey turns on this moment. A participant arrives from
    // the guide's exercise link, sees a page of plausible headphones, and has no way to know
    // the one product the query is about is absent. The callout is what makes
    // the fault legible before the diagnosis is asked for.
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones"
        + "&view=results&mission=typo-recovery",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    // The card says only Checking until the lab state is read.
    expect(
      await within(callout).findByRole("heading", {
        name: "The Logitech Zone 900 is missing from these results",
      }),
    ).toBeTruthy();
    expect(callout.textContent).toContain("Inspect the search details to see why");
    expect(within(callout).getByText("The products below are other matches. None is the listing Alex requested.")).toBeTruthy();
    await waitFor(() => expect(vi.mocked(api.product)).toHaveBeenCalledWith(lab1.target_product_ids[0]));
    expect(callout.querySelector("img")).toBeNull();
    expect(screen.getByText("Other products returned for")).toBeTruthy();
    expect(document.querySelector(".shop-results-heading")?.textContent).toContain("other products");
    fireEvent.click(within(callout).getByText("Lab 1: request and evidence"));
    expect(callout.textContent).not.toContain("channels");
    expect(callout.textContent).not.toContain("pg_trgm");
    expect(callout.textContent).not.toContain(lab1.participant_edit!.task);
    expect(within(callout).queryByRole("list", { name: "Next steps" })).toBeNull();
    const baselineLink = within(callout).getByRole("link", {
      name: "Inspect this run in the Playground",
    });
    const baselineUrl = new URL(baselineLink.getAttribute("href")!, window.location.origin);
    expect(baselineUrl.searchParams.get("example")).toBe(lab1.id);
    expect(baselineUrl.searchParams.get("event")).toBe(lab1Search(false).search_event_id);
    expect(baselineUrl.searchParams.get("q")).toBe(lab1.query);
    expect(baselineUrl.searchParams.get("category_key")).toBe("headphones");

    expect(within(callout).getByRole("button", { name: "Search again" })).toBeTruthy();

    // A callout, not a modal: the results are still on the page behind it.
    expect(screen.queryByRole("dialog", { name: /Lab 1/ })).toBeNull();
    expect(callout.compareDocumentPosition(
      document.querySelector(".shop-products")!,
    ) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("marks Lab 1's fuzzy matching as the fault in the pipeline strip, and the wanted product when it returns", async () => {
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones&view=results",
    );
    renderPage();
    const strip = await screen.findByRole("region", { name: "How this search ran" });
    const fuzzyChip = () => [...strip.querySelectorAll<HTMLElement>("li.step-chip")]
      .find((chip) => chip.textContent?.startsWith("Fuzzy matching"))!;
    // No verdict marks the strip until the lab state is read.
    await waitFor(() => expect(fuzzyChip().dataset.state).toBe("fault"));
    expect(document.querySelector("[data-wanted]")).toBeNull();

    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    fireEvent.click(await screen.findByRole("button", { name: "Search again" }));
    await waitFor(() => expect(document.querySelector("[data-wanted='target']")).toBeTruthy());
    const marked = document.querySelector("[data-wanted='target']")!;
    expect(marked.getAttribute("data-product-id")).toBe(String(lab1.target_product_ids[0]));
    expect(within(marked as HTMLElement).getByText("Wanted · final #1")).toBeTruthy();
    const repaired = screen.getByRole("region", { name: "How this search ran" });
    expect(repaired.querySelector("[data-state='fault']")).toBeNull();
  });

  it("keeps the layout while Search again runs", async () => {
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();
    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    const again = await within(callout).findByRole("button", { name: "Search again" });
    const second = deferredSearch<SearchResponse>();
    vi.mocked(api.search).mockReturnValue(second.promise);
    fireEvent.click(again);
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(2));
    // The switch, the strip and the results stay; one line says it is searching.
    expect(screen.getByRole("group", { name: "Results view" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "How this search ran" })).toBeTruthy();
    expect(document.querySelectorAll(".shop-product-card").length).toBeGreaterThan(0);
    expect(screen.getByRole("status").textContent).toContain("Searching Aurora");
    expect(document.querySelector(".shop-results-heading")?.textContent).toContain("Searching…");
    await act(async () => second.resolve(lab1Search(true)));
    expect(screen.queryByText(/Searching Aurora/)).toBeNull();
  });

  it("pages a long result list eight at a time and moves focus to the new page", async () => {
    const many = Array.from({ length: 9 }, (_, index) => rankedProduct(
      { ...catalog.products[0], product_id: 900 + index }, index + 1));
    vi.mocked(api.search).mockResolvedValue({ ...searchResponse, results: many });
    window.history.replaceState({}, "", "/catalog?q=monitor");
    renderPage();
    const pager = await screen.findByRole("navigation", { name: "Result pages" });
    expect(document.querySelectorAll(".shop-product-card")).toHaveLength(8);
    expect(within(pager).getByText("Page 1 of 2")).toBeTruthy();
    expect((within(pager).getByRole("button", { name: /Previous/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(pager).getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(document.querySelectorAll(".shop-product-card")).toHaveLength(1));
    expect(within(pager).getByText("Page 2 of 2")).toBeTruthy();
    expect(document.activeElement).toBe(document.querySelector(".shop-product-card h3 a"));
    // Paging is display only: no second search, and the request's limit is untouched.
    expect(api.search).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.search).mock.calls[0][2]).toMatchObject({ limit: undefined });
  });

  it("shows no pager when every result fits on one page", async () => {
    vi.mocked(api.search).mockResolvedValue(searchResponse);
    window.history.replaceState({}, "", "/catalog?q=monitor");
    renderPage();
    await screen.findByRole("region", { name: "How this search ran" });
    expect(screen.queryByRole("navigation", { name: "Result pages" })).toBeNull();
  });

  it("shows no catalog controls until the runtime says which catalog this is", async () => {
    vi.mocked(useCatalogSource).mockReturnValue({ dataset_id: null, real: false, loaded: false });
    window.history.replaceState({}, "", "/catalog?q=monitor");
    renderPage();
    await screen.findByRole("region", { name: "How this search ran" });
    expect(screen.queryByRole("group", { name: "Suggested searches" })).toBeNull();
    expect(screen.queryByText("Explore")).toBeNull();
    expect(document.querySelector(".shop-controls")?.hasAttribute("hidden")).toBe(true);
    expect(document.querySelector(".shop-filter-toolbar")?.hasAttribute("hidden")).toBe(true);
  });

  it("opens Ask Mosaic with a handed-over prompt and runs no Shop search for it", async () => {
    const prompt = "Compare listing B0C2WWCFQB with similar headphones options.";
    window.history.replaceState({}, "", `/catalog?ask=1&prompt=${encodeURIComponent(prompt)}`);
    renderPage();
    const composer = await screen.findByRole("textbox", { name: "Ask Mosaic request" });
    expect((composer as HTMLTextAreaElement).value).toBe(prompt);
    expect(api.search).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).has("q")).toBe(false);
  });

  it("blames the environment, not the participant, when the trigram index is gone", async () => {
    // A missing pg_trgm index and an unrepaired CTE produce the same evidence:
    // the target is absent and no candidate carries a fuzzy rank. Shop used to
    // grade without reading readiness at all, so it told a participant whose
    // cluster was missing the index that they were looking at Lab 1's own fault
    // and pointed them at the file. That is a lost lab, not a hint.
    vi.mocked(api.readiness).mockResolvedValue({
      ...healthyReadiness,
      status: "blocked",
      database: {
        ...healthyReadiness.database,
        missing_retrieval_indexes: ["product_search_trigram_idx"],
      },
    });
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones"
        + "&view=results&mission=typo-recovery",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    await waitFor(() =>
      expect(
        within(callout).getByRole("heading", {
          name: "This is an environment problem, not the lab's fault",
        }),
      ).toBeTruthy()
    );
    expect(callout.textContent).toContain("product_search_trigram_idx");
    // Not the lab's fault, and not the lab's file either.
    expect(callout.textContent).not.toContain("deliberate");
    expect(callout.textContent).not.toContain(lab1.participant_edit!.file);
    expect(callout.textContent).not.toContain(lab1.participant_edit!.task);
    expect(callout.className).toContain("unhealthy");
    const evidenceLink = screen.getByRole("link", {
      name: /Watch the ranking change in the Playground/,
    });
    const evidenceUrl = new URL(evidenceLink.getAttribute("href")!, window.location.origin);
    expect(evidenceUrl.searchParams.get("event")).toBe(lab1Search(false).search_event_id);
    // Re-applying the schema happens in another window, exactly as a repair
    // does, so the way back to a live answer stays on the callout.
    expect(within(callout).getByRole("button", { name: "Search again" })).toBeTruthy();
  });

  it("keeps naming the lab's own fault when readiness reports a healthy cluster", async () => {
    // The falsifier for the test above: with every index present, the same
    // response is the defect the participant was sent to find.
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    await waitFor(() => expect(vi.mocked(api.readiness)).toHaveBeenCalled());
    expect(callout.textContent).toContain("Inspect the search details to see why");
    expect(callout.textContent).not.toContain("environment problem");
  });

  it("lands a lab arrival on the callout, not one line under it", async () => {
    // `?view=results` scrolls the results header to the top of the window, which
    // put the callout just above the fold: the participant arrived at a page of
    // plausible headphones with the sentence explaining them off screen.
    const scrolled: Element[] = [];
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function scrollIntoView(this: Element) {
        scrolled.push(this);
      },
    });
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones"
        + "&view=results&mission=typo-recovery",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    await waitFor(() => expect(scrolled).toContain(callout));
  });

  it("re-runs the same request when the participant searches again", async () => {
    lab1Applied();
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    expect(vi.mocked(api.search)).toHaveBeenCalledTimes(1);

    // The repair happens in another window, so the button has to re-ask Aurora
    // rather than re-render what the browser is already holding.
    const again = await within(callout).findByRole("button", { name: "Search again" });
    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    fireEvent.click(again);

    await waitFor(() => expect(vi.mocked(api.search)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.search).mock.calls[1][0]).toBe(lab1.query);
    expect(vi.mocked(api.search).mock.calls[1][1]).toMatchObject(lab1.filters);
    await screen.findByRole("heading", { name: "Repair verified" });
  });

  it.each([
    ["the lab state cannot be read", () => vi.mocked(api.labsState).mockRejectedValue(new Error("offline")), "Exercise state unavailable"],
    ["the search predates Lab 1's latest start", () => lab1Applied({ occurredAt: "2026-10-06T11:59:00Z" }), "This search predates Lab 1"],
    ["the search ran SQL replaced since", () => lab1Applied({ searchDigest: "b".repeat(64) }), "This search ran earlier SQL"],
  ])("keeps Lab 1's results but does not call a good result verified when %s", async (_name, arrange, heading) => {
    arrange();
    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    await waitFor(() => expect(within(callout).getByRole("heading", { name: heading })).toBeTruthy());
    expect(within(callout).queryByRole("heading", { name: "Repair verified" })).toBeNull();
    expect(screen.getByText("Results for")).toBeTruthy();
  });

  it("offers a retry on Lab 1's card when the state read fails, and verifies once it succeeds", async () => {
    lab1Applied();
    const applied = await api.labsState();
    vi.mocked(api.labsState).mockRejectedValue(new Error("offline"));
    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    const retry = await within(callout).findByRole("button", { name: "Retry state check" });
    vi.mocked(api.labsState).mockResolvedValue(applied);
    fireEvent.click(retry);
    expect(await within(callout).findByRole("heading", { name: "Repair verified" })).toBeTruthy();
    expect(vi.mocked(api.search)).toHaveBeenCalledTimes(1);
  });

  // Measured on dev Aurora: the card read "missing" for five seconds, then "Lab 1 is
  // complete" once the lab state arrived.
  it("says only Checking on Lab 1's card until the lab state is read", async () => {
    let answer: (value: never) => void = () => {};
    vi.mocked(api.labsState).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    expect(within(callout).getByRole("heading", { name: "Checking the exercise state" })).toBeTruthy();
    expect(callout.textContent).not.toContain("is missing from these results");
    expect(within(callout).queryByRole("button", { name: "Search again" })).toBeNull();
    lab1Applied();
    await act(async () => answer(await api.labsState() as never));
    expect(await within(callout).findByRole("heading", { name: /is missing from these results/ })).toBeTruthy();
    expect(within(callout).getByRole("button", { name: "Search again" })).toBeTruthy();
  });

  it("says Lab 1 is complete, not missing, when Lab 2's fault hides the repaired result", async () => {
    lab1Applied();
    const applied = await api.labsState();
    const [first] = applied.labs;
    vi.mocked(api.labsState).mockResolvedValue({
      ...applied,
      labs: [
        { ...first, completed_at: "2026-12-12T10:09:28Z" },
        { ...first, lab_id: 2, entry_state: "started", source_state: "broken", database_state: "stale" },
      ],
    });
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    expect(await within(callout).findByRole("heading", { name: "Lab 1 is complete" })).toBeTruthy();
    expect(callout.textContent).toContain("Lab 2’s ranking fault can hide a correct Lab 1 repair");
    expect(within(callout).queryByRole("button", { name: "Search again" })).toBeNull();
    expect(callout.textContent).not.toContain("is missing from these results");
    // Lab 1 repaired fuzzy matching; the strip must not blame it for Lab 2's fault.
    const strip = screen.getByRole("region", { name: "How this search ran" });
    const fuzzy = [...strip.querySelectorAll<HTMLElement>("li.step-chip")]
      .find((chip) => chip.textContent?.startsWith("Fuzzy matching"))!;
    expect(fuzzy.dataset.state).not.toBe("fault");
  });

  it("recovers a failed read of the search's record with the same retry", async () => {
    lab1Applied();
    const applied = await api.labsState();
    vi.mocked(api.labsState).mockRejectedValue(new Error("offline"));
    vi.mocked(api.retrievalEvent).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    const retry = await within(callout).findByRole("button", { name: "Retry state check" });
    vi.mocked(api.labsState).mockResolvedValue(applied);
    fireEvent.click(retry);
    expect(await within(callout).findByRole("heading", { name: "Repair verified" })).toBeTruthy();
    // The failed read and one that succeeded; nothing re-reads a record already read.
    expect(vi.mocked(api.retrievalEvent)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.search)).toHaveBeenCalledTimes(1);
  });

  it("promotes the Playground link out of the disclosure once the repair holds", async () => {
    lab1Applied();
    vi.mocked(api.search).mockResolvedValue(lab1Search(true));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    // Verified only once the lab state and the search's record have been read.
    expect(
      await within(callout).findByRole("heading", { name: "Repair verified" }),
    ).toBeTruthy();
    expect(within(callout).queryByRole("button", { name: "Search again" })).toBeNull();
    // Shop is for shoppers: no index names, no fusion jargon, on the repaired card.
    expect(callout.textContent).not.toMatch(/pg_trgm|trigram|RRF|contribution|Keyword|Spelling|Meaning match|Exact terms|Close spelling/i);

    fireEvent.click(within(callout).getByText("Lab 1: request and evidence"));
    // The record belongs to this outcome, even after another search repairs it.
    const playground = screen.getAllByRole("link", {
      name: /See how this was retrieved in the Playground/,
    });
    expect(playground).toHaveLength(1);
    expect(callout.contains(playground[0])).toBe(true);
    expect(playground[0].getAttribute("href")).toContain("/labs/retrieval?");
    expect(playground[0].getAttribute("href")).toContain("example=typo-recovery");
  });

  it("stays silent for a run the lab does not describe", async () => {
    // Same words, wider gates: a different pool, and a verdict about Lab 1 would
    // be a verdict on a request Lab 1 never made.
    vi.mocked(api.search).mockResolvedValue({
      ...lab1Search(false),
      applied_filters: { domain: "consumer_electronics" },
    });
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}&domain=consumer_electronics`,
    );
    renderPage();

    // The run landed: the receipt disclosure only renders once a response is
    // held. What is absent is any verdict about Lab 1 over the top of it.
    await screen.findByRole("region", { name: "How this search ran" });
    expect(screen.queryByRole("region", { name: "Lab 1 outcome" })).toBeNull();
  });

  it("offers no Code Editor button when the service publishes no URL", async () => {
    vi.mocked(api.health).mockResolvedValue({
      ...healthFixture,
      code_editor_url: null,
    });
    vi.mocked(api.search).mockResolvedValue(lab1Search(false));
    window.history.replaceState(
      {},
      "",
      `/catalog?q=${encodeURIComponent(lab1.query)}`
        + "&domain=consumer_electronics&category_key=headphones",
    );
    renderPage();

    const callout = await screen.findByRole("region", { name: "Lab 1 outcome" });
    expect(within(callout).queryByRole("link", { name: "Code Editor" })).toBeNull();
    // The rest of the callout still stands: the fault and the file to edit are
    // what the participant needs, and the Code Editor is one way to reach it.
    expect(callout.textContent).not.toContain(lab1.participant_edit!.file);
  });

  it("keeps a skipped view transition out of the console when opening Ask Mosaic", async () => {
    // Chrome rejects ready and finished with InvalidStateError when the document
    // is hidden or another transition interrupts; the panel has already opened.
    const skipped = () => Promise.reject(new DOMException("Transition was aborted because of invalid state", "InvalidStateError"));
    const startViewTransition = vi.fn((update: () => void) => {
      update();
      return { ready: skipped(), finished: skipped(), updateCallbackDone: Promise.resolve(), skipTransition: vi.fn() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: startViewTransition });
    try {
      renderPage();
      await screen.findByText(catalog.products[0].model);
      openAskMosaic();
      expect(screen.getByRole("complementary", { name: "Ask Mosaic" })).toBeTruthy();
      expect(startViewTransition).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      delete (document as { startViewTransition?: unknown }).startViewTransition;
    }
  });

});
