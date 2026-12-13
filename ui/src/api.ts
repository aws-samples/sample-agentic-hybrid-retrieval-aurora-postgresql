import type {
  AgentConversationContext,
  AgentPartial,
  AgentResponse,
  BenchmarkProjection,
  CatalogPage,
  CatalogSuggestionsResponse,
  CatalogSummary,
  EvidenceRecord,
  HealthResponse,
  HnswMeasured,
  HnswNeighborhood,
  HnswProbe,
  HnswProbeInput,
  HnswSubstrate,
  ProductComparisonResponse,
  ProductDetail,
  ProductSummary,
  LabSearchPair,
  LabStateResponse,
  ShortlistProductsResponse,
  ReadinessResponse,
  RetrievalExample,
  RetrievalPlanResponse,
  RetrievalRunResponse,
  RetrievalScorecardResponse,
  ReviewHighlight,
  SearchFilters,
  SearchResponse,
  SavedAnswersResponse,
  SavedSupportResponse,
  SessionMemoryResponse,
  MemoryConnectionStatus,
  MemoryRecord,
  MemoryEvent,
  ToolContract,
} from "./types";

export class ApiError extends Error {
  status: number;
  agentRunId?: string;
  /** The service's machine-readable failure code, such as `agent_setup`. */
  code?: string;

  constructor(status: number, message: string, agentRunId?: string, code?: string) {
    super(message);
    this.status = status;
    this.agentRunId = agentRunId;
    this.code = code;
  }
}

export type AgentStreamEvent =
  | {
    type: "stage";
    id: "understand" | "retrieve" | "rank" | "answer";
    path: "focused_follow_up" | "full_retrieval";
    title: string;
    detail: string;
  }
  | { type: "partial"; partial: AgentPartial }
  | { type: "answer_start"; response: AgentResponse }
  | { type: "answer_delta"; delta: string }
  | { type: "complete"; response: AgentResponse }
  /** Something the reader should know about this answer, such as which agent gave it. */
  | ({ type: "notice"; code: string } & AgentNotice);

/** What the service said about an agent answer before it began, in its own words. */
export type AgentNotice = { title: string; detail: string };

export type AgentStreamOptions = {
  signal?: AbortSignal;
  useMemory?: boolean;
  sessionId?: string;
};

/**
 * The service answers with a string `detail` for its own failures and with a list
 * of `{ msg }` records for request validation. Anything else falls back to the
 * bounded status message, so a structured body never prints as "[object Object]".
 */
function errorDetail(body: unknown, status: number): string {
  const fallback = `Request failed with HTTP ${status}`;
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") return detail || fallback;
  const records = Array.isArray(detail) ? detail : [detail];
  const messages = records
    .map((record) => {
      if (typeof record === "string") return record;
      const named = record as { msg?: unknown; message?: unknown } | null;
      return typeof named?.msg === "string" ? named.msg : named?.message;
    })
    .filter((text): text is string => typeof text === "string" && text.length > 0);
  return messages.length ? messages.join("; ") : fallback;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) throw await responseError(response);
  return response.status === 204 ? undefined as T : (await response.json()) as T;
}

// The lab gate says only Checking until these reads answer, so a read that never
// answers would hold the lab card without its retry; give up and say so instead.
const LAB_GATE_READ_TIMEOUT_MS = 20_000;

async function boundedRequest<T>(path: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LAB_GATE_READ_TIMEOUT_MS);
  try {
    return await request<T>(path, { signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw new ApiError(0, `No answer within ${LAB_GATE_READ_TIMEOUT_MS / 1000} seconds; try again.`);
  } finally {
    clearTimeout(timer);
  }
}

/** A refusal's message and, as on a stream's `error` event, its machine-readable code. */
async function responseError(response: Response): Promise<ApiError> {
  let message = `Request failed with HTTP ${response.status}`;
  let code: string | undefined;
  try {
    const body: unknown = await response.json();
    message = errorDetail(body, response.status);
    const named = (body as { code?: unknown } | null)?.code;
    code = typeof named === "string" ? named : undefined;
  } catch {
    // Keep the bounded status message when the response body is not JSON.
  }
  return new ApiError(response.status, message, undefined, code);
}

function parseSseFrame(frame: string): { event: string; data: string } | null {
  const lines = frame.split("\n");
  const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
  const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
  return event && data ? { event, data } : null;
}

export const api = {
  sessionMemory: () => request<SessionMemoryResponse>("/api/session-memory"),
  memoryStatus: () => request<MemoryConnectionStatus>("/api/session-memory/status"),
  memoryEvents: (sessionId: string) => request<{ events: MemoryEvent[]; has_more: boolean }>(`/api/session-memory/events?session_id=${encodeURIComponent(sessionId)}`),
  addMemoryEvent: (text: string, sessionId?: string) => request<{ session_id: string; event_id: string }>("/api/session-memory/events", {
    method: "POST", body: JSON.stringify({ text, session_id: sessionId ?? null, request_id: crypto.randomUUID() }),
  }),
  memoryRecords: (strategyId: string, sessionId?: string) => request<{ records: MemoryRecord[]; has_more: boolean; namespaces: string[] }>(`/api/session-memory/records?strategy_id=${encodeURIComponent(strategyId)}${sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : ""}`),
  recallMemory: (query: string, sessionId?: string | null) => request<{ records: MemoryRecord[] }>("/api/session-memory/recall", { method: "POST", body: JSON.stringify({ query, session_id: sessionId ?? null }) }),
  newSession: () => request<void>("/api/session-memory/new-session", { method: "POST" }),
  resetAlex: () => request<void>("/api/session-memory/reset", { method: "POST" }),
  summary: () => request<CatalogSummary>("/api/catalog/summary"),

  catalogCounts: (filters: SearchFilters[]) =>
    request<number[]>("/api/catalog/counts", {
      method: "POST",
      body: JSON.stringify(filters),
    }),

  suggestions: (query: string, signal?: AbortSignal) =>
    request<CatalogSuggestionsResponse>(
      `/api/catalog/suggestions?q=${encodeURIComponent(query)}`,
      { signal },
    ),

  catalog: (filters: SearchFilters, offset = 0, limit?: number, sort = "featured", collection: "all" | "workspace" = "all") => {
    const params = new URLSearchParams({
      offset: String(offset),
      sort,
      collection,
    });
    if (limit !== undefined) params.set("limit", String(limit));
    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      if (key === "attributes") {
        params.set(key, JSON.stringify(value));
      } else if (key === "brands" && Array.isArray(value)) {
        value.forEach((brand) => params.append(key, String(brand)));
      } else {
        params.set(key, String(value));
      }
    });
    return request<CatalogPage>(`/api/catalog/products?${params}`);
  },

  similarProducts: (productId: number) =>
    request<ProductSummary[]>(`/api/products/${productId}/similar`),

  product: (productId: number) =>
    request<ProductDetail>(`/api/products/${productId}`),

  reviewHighlights: async () => {
    const body = await request<{ highlights: ReviewHighlight[] }>(
      "/api/catalog/reviews/highlights",
    );
    return body.highlights;
  },

  search: (
    query: string,
    filters: SearchFilters,
    options: { limit?: number; rerank?: boolean; signal?: AbortSignal } = {},
  ) =>
    request<SearchResponse>("/api/search", {
      method: "POST",
      signal: options.signal,
      body: JSON.stringify({
        query,
        filters,
        limit: options.limit,
        include_diagnostics: true,
        rerank: options.rerank ?? true,
      }),
    }),

  agent: (
    question: string,
    filters: SearchFilters,
    context?: AgentConversationContext,
  ) =>
    request<AgentResponse>("/api/agent/answer", {
      method: "POST",
      body: JSON.stringify({
        question,
        filters,
        context,
      }),
    }),

  agentStream: async (
    question: string,
    filters: SearchFilters,
    onEvent: (event: AgentStreamEvent) => void,
    context?: AgentConversationContext,
    options: AgentStreamOptions = {},
  ) => {
    // The server continues a session only for the browser that owns it, so the
    // first turn must already carry this browser's identity, memory or not.
    await request("/api/session-memory/identity", { signal: options.signal });
    const response = await fetch("/api/agent/answer/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: options.signal,
      body: JSON.stringify({
        question,
        filters,
        context,
        use_memory: options.useMemory ?? false,
        session_id: options.sessionId,
      }),
    });
    if (!response.ok) throw await responseError(response);
    if (!response.body) throw new ApiError(503, "Retrieval agent stream was unavailable");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        buffer = buffer.replace(/\r\n/g, "\n");

        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseFrame(frame);
          if (parsed) {
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(parsed.data) as Record<string, unknown>;
            } catch {
              throw new ApiError(503, "Retrieval agent stream sent an unreadable event");
            }
            if (parsed.event === "error") {
              throw new ApiError(
                typeof payload.status === "number" ? payload.status : 503,
                String(payload.detail ?? "Retrieval agent stream failed"),
                typeof payload.agent_run_id === "string" ? payload.agent_run_id : undefined,
                typeof payload.code === "string" ? payload.code : undefined,
              );
            }
            if (parsed.event === "notice") {
              const title = String(payload.title ?? "");
              const detail = String(payload.detail ?? "");
              if (title || detail) {
                onEvent({ type: "notice", code: String(payload.code ?? ""), title, detail });
              }
            } else if (parsed.event === "stage") {
              onEvent({ type: "stage", ...payload } as AgentStreamEvent);
            } else if (parsed.event === "partial") {
              onEvent({
                type: "partial",
                partial: payload.partial as AgentPartial,
              });
            } else if (parsed.event === "answer_start") {
              onEvent({
                type: "answer_start",
                response: payload.response as AgentResponse,
              });
            } else if (parsed.event === "answer_delta") {
              onEvent({ type: "answer_delta", delta: String(payload.delta ?? "") });
            } else if (parsed.event === "complete") {
              onEvent({
                type: "complete",
                response: payload.response as AgentResponse,
              });
              await reader.cancel();
              return;
            }
          }
          boundary = buffer.indexOf("\n\n");
        }

        if (done) {
          throw new ApiError(
            503,
            "Retrieval agent stream ended before the completion event was received",
          );
        }
      }
    } finally {
      // The throw paths leave the body open until the server closes it.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  },

  examples: async () => {
    const body = await request<{ examples: RetrievalExample[] }>(
      "/api/retrieval/examples",
    );
    return body.examples;
  },

  /**
   * The persisted receipt for one search, read back out of Postgres.
   *
   * Behind the Playground's "View retrieval event" disclosure. Every number in it
   * came from `mosaic.search_event` and `mosaic.search_result_event`, not from the
   * response the browser is already holding, which is what makes it evidence.
   */
  retrievalEvent: (searchEventId: string) =>
    boundedRequest<RetrievalRunResponse>(
      `/api/retrieval/events/${encodeURIComponent(searchEventId)}`,
    ),

  /**
   * One persisted run, served in the shape `POST /api/search` returns.
   *
   * The sibling call above answers "what did the receipt record". This one
   * answers "what did the participant see", which is what lets a run carried
   * out of Shop fill the Playground's stages with the rows Shop served rather
   * than the rows a second search would produce for the same words. Nothing is
   * re-executed: no embedding, no fusion, no reranking.
   *
   * `coverage` is always absent and `diagnostics.embedding_dimensions` is
   * always null, because neither is persisted. 404 when the event is unknown.
   */
  retrievalEventResponse: (searchEventId: string) =>
    request<SearchResponse>(
      `/api/retrieval/events/${encodeURIComponent(searchEventId)}/response`,
    ),

  /**
   * Catalog summaries of products one search recorded in its candidate pool, in one read.
   *
   * What the boards need for leaders ranked below the returned page: summaries only,
   * with no detail page and no evidence registration, and only for products the search
   * recorded. 404 names no product when one is outside that pool.
   */
  retrievalEventProducts: (searchEventId: string, productIds: number[]) =>
    request<ShortlistProductsResponse>(
      `/api/retrieval/events/${encodeURIComponent(searchEventId)}/products`,
      { method: "POST", body: JSON.stringify({ product_ids: productIds }) },
    ),

  /**
   * Compare two to five products one retrieval already granted.
   *
   * Deterministic and unbilled: the service reads the persisted receipt and
   * hydrates catalog rows, issuing no fusion, no rerank and no candidate
   * generation, so it cannot widen the set it was handed. A product outside the
   * scope's granted window comes back 404 with a detail that names no product,
   * which is what stops the endpoint being used to probe the catalog.
   */
  compareScopedProducts: (searchEventId: string, productIds: number[]) =>
    request<ProductComparisonResponse>(
      `/api/retrieval/events/${encodeURIComponent(searchEventId)}/compare`,
      { method: "POST", body: JSON.stringify({ product_ids: productIds }) },
    ),

  /** EXPLAIN ANALYZE over the run's own SQL path. A write: it persists the plan. */
  retrievalPlan: (searchEventId: string) =>
    request<RetrievalPlanResponse>(
      `/api/retrieval/events/${encodeURIComponent(searchEventId)}/plan`,
      { method: "POST" },
    ),

  evidence: (evidenceId: number) =>
    request<EvidenceRecord>(`/api/evidence/${evidenceId}`),

  /** Read-only: the answer check's saved supporting quotes for one run, never a model call. */
  savedSupport: (agentRunId: string) =>
    request<SavedSupportResponse>(
      `/api/agent-turns/${encodeURIComponent(agentRunId)}/saved-support`,
    ),

  /**
   * Read-only: this browser's newest saved Ask Mosaic answer for each Lab 3 product. The
   * server issues no cookie and creates no profile, and no model is asked.
   */
  savedAnswers: () => request<SavedAnswersResponse>("/api/labs/saved-answers"),

  toolContracts: async (surface: "agent" | "mcp" | "skill" = "agent") => {
    const body = await request<{ surface: string; tools: ToolContract[] }>(
      `/api/tools?surface=${surface}`,
    );
    return body.tools;
  },

  projection: () =>
    request<BenchmarkProjection>("/api/benchmarks/projection"),

  readiness: () =>
    request<ReadinessResponse>("/api/readiness"),

  /**
   * The service's own liveness answer, and the only place the Code Editor URL
   * is published.
   *
   * Deliberately not `readiness()`: that call queries Aurora, and the header
   * needs a Code Editor button on a workshop machine whose database is still
   * seeding. Health answers from process configuration alone.
   */
  health: () => request<HealthResponse>("/api/health"),

  /**
   * Where each lab stands, in the two places a lab can be broken.
   *
   * Side-effect free and cheap: it reads the marker blocks the participant edits
   * and asks Aurora what two functions currently contain. It runs no retrieval,
   * so reading it costs nothing a participant is paying for.
   */
  labsState: () => boundedRequest<LabStateResponse>("/api/labs/state"),

  /**
   * The Retrieve view's Before and After for a SQL lab: the two saved searches of
   * the current attempt, by ID only. It never runs a search.
   */
  labSearches: (labId: 1 | 2) => request<LabSearchPair>(`/api/labs/${labId}/searches`),

  hnswSubstrate: () => request<HnswSubstrate>("/api/hnsw/substrate"),

  hnswMeasured: () => request<HnswMeasured>("/api/hnsw/measured"),

  hnswAnchors: async () => {
    const body = await request<{ anchors: HnswProbe["anchor"][] }>(
      "/api/hnsw/anchors",
    );
    return body.anchors;
  },

  hnswNeighborhood: (anchorProductId: number, preset = "none", k = 10) => {
    const params = new URLSearchParams({ preset, k: String(k) });
    return request<HnswNeighborhood>(
      `/api/hnsw/neighborhood/${anchorProductId}?${params}`,
    );
  },

  hnswProbe: (input: HnswProbeInput, signal?: AbortSignal) =>
    request<HnswProbe>("/api/hnsw/probe", {
      method: "POST",
      signal,
      body: JSON.stringify(input),
    }),

  /**
   * The Prove step: the committed canonical evaluation artifact, read-only.
   *
   * `provenance.attributed` is the field the Retrieval Scorecard renders on;
   * the numbers travel regardless, so a caller can always show sections B,
   * C, and D even while section A is withheld pending a final-HEAD run.
   */
  scorecard: () => request<RetrievalScorecardResponse>("/api/scorecard"),
};
