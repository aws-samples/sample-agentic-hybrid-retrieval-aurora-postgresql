import shared from "../../../../data/cited_line_cases.json";
import type { AgentCitation, AgentResponse, ProductSummary } from "../../types";
import type { AskMosaicTurn } from "./types";

/** The recorded 100W follow-up, as the Lab 3 guide asks it in a new conversation. */
export const FOLLOW_UP_QUESTION =
  "My laptop needs 100W charging. Does the ViewSonic VG2756-4K monitor still meet that need? "
  + "Use its product records and explain what I would need to check.";

const records = shared.records as Record<string, { evidence_type: string; quote: string }>;
export const FOLLOW_UP_ANSWER = shared.cases[0].answer;

export const viewsonic = {
  product_id: 1551237,
  title: "ViewSonic VG2756-4K 27 Inch IPS 4K Docking Monitor",
  brand: "ViewSonic",
  model: "VG2756-4K",
  source_dataset: "reviews-2023-v2",
  category_key: "monitor",
  specs: {
    usb_c_power_w: {
      value: 90,
      source: "features[1]",
      quote: "DITCH THE DOCK: Ethernet RJ45 and USB-C connectivity for fast data, "
        + "audio and video transfer, 90W charging over one cable",
    },
  },
} as unknown as ProductSummary;

/** The same monitor as a listing whose text states no charging figure the server could type. */
export const unstatedMonitor = { ...viewsonic, specs: {} } as unknown as ProductSummary;

export const chair = {
  product_id: 4410,
  title: "Steelcase Gesture Office Chair",
  brand: "Steelcase",
  model: "Gesture",
  source_dataset: "reviews-2023-v2",
  category_key: "chairs",
  specs: {},
} as unknown as ProductSummary;

export function citation(
  number: number,
  record: string,
  overrides: Partial<AgentCitation> = {},
): AgentCitation {
  return {
    number,
    evidence_id: 1000 + number,
    evidence_type: records[record]?.evidence_type ?? "product_spec",
    product_id: viewsonic.product_id,
    source_uri: "mosaic://catalog/record",
    revision: "fdb89c37",
    title: "",
    quote: records[record]?.quote ?? "",
    rating: records[record]?.evidence_type === "customer_review" ? 5 : null,
    ...overrides,
  };
}

export function followUpResponse(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    agent_run_id: "run-follow-up",
    question: FOLLOW_UP_QUESTION,
    answer: FOLLOW_UP_ANSWER,
    plan: [],
    recommendations: [viewsonic],
    citations: [citation(1, "viewsonic_listing"), citation(2, "viewsonic_review")],
    trace: [],
    ...overrides,
  };
}

/** A turn that is already settled at mount, so nothing is paced across real frames. */
export function settledTurn(response: AgentResponse, id = 1): AskMosaicTurn {
  return {
    id,
    question: response.question,
    response,
    completed: true,
    partial: null,
    streamed: "",
    stage: "answer",
    stageStartedAt: Date.now(),
    executionPath: "full_retrieval",
    stageDetail: "",
    error: "",
    cancelled: false,
    loading: false,
    startedAt: Date.now(),
  };
}
