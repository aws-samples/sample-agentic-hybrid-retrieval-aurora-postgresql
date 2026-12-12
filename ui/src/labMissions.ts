import missionManifest from "../../data/evals/mosaic_labs_missions.json";
import { playgroundQueryHref } from "./navigation";
import type { SearchFilters } from "./types";

export type MosaicLabStage = "retrieve" | "rank" | "reason" | "optimize";
export type MosaicLabCheckpoint = "baseline" | "repair" | "advanced";
export type MosaicLabPlacement = "lab-1" | "lab-2" | "lab-3" | "advanced-labs";

export interface MosaicParticipantEdit {
  file: string;
  approximate_lines: number;
  task: string;
  broken_state: string;
  fixed_state: string;
  observe_before: string[];
  observe_after: string[];
  checkpoint_question: string;
}

export interface MosaicCitationSupport {
  product_id: number;
  evidence_type: string;
  all_terms: string[];
}

export interface MosaicLabMission {
  id: string;
  stage: MosaicLabStage;
  core: boolean;
  placement?: MosaicLabPlacement;
  duration_minutes: number;
  title: string;
  /**
   * Compact participant-facing label used by the Playground scenario picker,
   * the rank table's empty-state hint, and the lab outcome copy.
   */
  discover_label: string;
  canonical_query_id?: string;
  query: string;
  filters: SearchFilters;
  target_product_ids: number[];
  target_display_name?: string;
  dataset_id?: string;
  expected_final_rank?: number;
  expected_final_top_k?: number;
  expected_target_signals?: Array<"fts" | "fuzzy" | "semantic">;
  absent_target_signals?: Array<"fts" | "fuzzy" | "semantic">;
  expected_techniques: string[];
  checkpoint: MosaicLabCheckpoint;
  participant_edit?: MosaicParticipantEdit;
  expected_outcome: string;
  assertions: string[];
  required_citation_support?: MosaicCitationSupport[];
  /** Lab 3's follow-up: the same setup with a new requirement, asked as its own run. */
  changed_requirement?: { query: string; requirement?: string };
  top_k: number;
}

interface MosaicLabManifest {
  version: number;
  name: string;
  session: {
    total_minutes: number;
    orientation_minutes: number;
    core_lab_minutes: number;
    scorecard_minutes: number;
    contingency_minutes: number;
  };
  corpus: {
    catalog_products: number;
    premium_visual_anchors: number;
    embedding_model_id: string;
    embedding_dimensions: number;
    candidate_generation: string[];
    fusion: string;
    reranker: string;
  };
  /** The three required labs, in run order. */
  missions: MosaicLabMission[];
  /** Required checkpoints and optional advanced checks backed by the same evaluator. */
  supporting_checks: MosaicLabMission[];
  /** Ungraded requests for inspecting an agent pipeline; labs remain above. */
  playground: {
    default_request: string;
    shop_examples: Array<{
      id: string;
      kind: "Keywords" | "Typo" | "Intent";
      label: string;
      reference_id: string;
    }>;
    guided_requests: Array<{
      id: string;
      label: string;
      notice: string;
    } & ({ mission_id: string } | { query: string; filters: SearchFilters })>;
    requests: Array<{
      id: string;
      label: string;
      shop_label: string;
      notice: string;
    } & ({ mission_id: string } | { query: string; filters: SearchFilters })>;
  };
}

export const mosaicLabManifest = missionManifest as MosaicLabManifest;
export const coreMosaicLabs = mosaicLabManifest.missions;
export const supportingMosaicChecks = mosaicLabManifest.supporting_checks;

/** The three items Alex's setup still needs, in lab order. */
export type SetupItem = "headphones" | "monitor" | "chair";

/**
 * The product behind each item in Alex's room: Lab 1's headphones, Lab 2's monitor and
 * the chair Lab 3's request adds to them. Read from the missions, so the room cannot
 * show a different product from the one the labs search for.
 */
export function setupProducts(missions: MosaicLabMission[] = coreMosaicLabs): Record<SetupItem, number> {
  const target = (stage: MosaicLabStage) => {
    const id = missions.find((mission) => mission.stage === stage)?.target_product_ids[0];
    if (id === undefined) throw new Error(`The ${stage} mission names no target product.`);
    return id;
  };
  const headphones = target("retrieve");
  const monitor = target("rank");
  const chair = missions.find((mission) => mission.stage === "reason")?.target_product_ids
    .find((id) => id !== headphones && id !== monitor);
  if (chair === undefined) {
    throw new Error(
      `The reason mission names no product beyond ${headphones} and ${monitor}; `
      + "add the chair to its target_product_ids.",
    );
  }
  return { headphones, monitor, chair };
}

export function resolveShopExamples(manifest: MosaicLabManifest) {
  const requests = [...manifest.missions, ...manifest.supporting_checks, ...resolvePipelineRequests(manifest)];
  return manifest.playground.shop_examples.map((example) => {
    const request = requests.find((item) => item.id === example.reference_id);
    if (!request) throw new Error(`Unknown Shop example ${example.reference_id}; link an existing request.`);
    return { ...example, query: request.query, filters: request.filters };
  });
}

export const shopSearchExamples = resolveShopExamples(mosaicLabManifest);

/** Keep every pill's lab request tied to the mission that owns it. */
export function resolvePipelineRequests(manifest: MosaicLabManifest): Array<{ id: string; label: string; shop_label: string; notice: string; query: string; filters: SearchFilters; mission_id?: string }> {
  const missions = [...manifest.missions, ...manifest.supporting_checks];
  return [...manifest.playground.requests, ...manifest.playground.guided_requests].map((request) => {
    if (!("mission_id" in request)) return { ...request, shop_label: "shop_label" in request ? String(request.shop_label) : request.label };
    const mission = missions.find((item) => item.id === request.mission_id);
    if (!mission) throw new Error(`Unknown Playground mission ${request.mission_id}; use an id from missions or supporting_checks.`);
    return { ...request, shop_label: "shop_label" in request ? String(request.shop_label) : request.label, query: mission.query, filters: mission.filters };
  });
}

export const pipelineRequests = resolvePipelineRequests(mosaicLabManifest);


export function workspaceRequests(filters: SearchFilters, resolveFilters = (value: SearchFilters) => value) {
  return pipelineRequests.map((request) => ({
    ...request, filters: resolveFilters(request.filters),
  })).filter((request) =>
    // A request that names no domain or category, like Lab 3's setup request,
    // spans the catalog, so no Shop domain or category can exclude it.
    (!filters.domain || !request.filters.domain || request.filters.domain === filters.domain) &&
    (!filters.category_key || !request.filters.category_key
      || request.filters.category_key === filters.category_key)
  );
}

/**
 * Every validated retrieval example, with the required labs first. The
 * inspection surface can replay both lab anchors and their supporting checks.
 */
export const mosaicRetrievalExamples = [...coreMosaicLabs, ...supportingMosaicChecks];

/** Workshop reading order: Retrieve, then Rank, then Reason, then the extras. */
const STAGE_ORDER: MosaicLabStage[] = ["retrieve", "rank", "reason", "optimize"];

export const stageLabels: Record<MosaicLabStage, string> = {
  retrieve: "Retrieve",
  rank: "Rank and rerank",
  reason: "Reason",
  optimize: "Advanced",
};

/**
 * The scenarios grouped the way the session runs, for a picker.
 *
 * The flat list is manifest order: the three core labs, then the supporting
 * checks. That interleaves stages, so a picker built straight from it reads
 * retrieve, rank, reason, retrieve, retrieve, retrieve, rank, rank, reason,
 * optimize, and the canonical query ids jump 003, 008, 010, 001, 004, 013.
 * Grouping by stage and sorting by canonical id inside each group gives one
 * reading order without renaming anything: those ids are bound by
 * scripts/checks/mission_contract.py to a graded query in
 * data/evals/canonical_queries.jsonl, so they are not ours to renumber.
 */
export function retrievalExamplesByStage(): Array<{
  stage: MosaicLabStage;
  label: string;
  examples: MosaicLabMission[];
}> {
  return STAGE_ORDER.map((stage) => ({
    stage,
    label: stageLabels[stage],
    examples: mosaicRetrievalExamples
      .filter((example) => example.stage === stage)
      .sort((left, right) =>
        (left.canonical_query_id ?? "G-999").localeCompare(right.canonical_query_id ?? "G-999"),
      ),
  })).filter((group) => group.examples.length > 0);
}

/**
 * A lab's own request, addressed to Shop rather than to the Playground.
 *
 * The gates are encoded by `playgroundQueryHref` and the result is only
 * re-pointed at `/catalog`, so exactly one place in the UI decides which filters
 * may travel on a URL and how they are spelled. A second encoder would drift
 * from `forwardedSearchFilters`, and Shop would then retrieve a wider pool than
 * the lab asked for while still reporting the lab's own gates.
 *
 * `mission` is what makes the arrival a lab rather than a search: Shop reads it
 * to decide whether the Lab 1 callout applies, and to grade a reasoning lab's
 * answer against its own checkpoint.
 *
 * The reasoning lab also carries `ask=1`, because its request is a question for
 * the agent rather than a query for the product grid. Shop opens Ask Mosaic on
 * `ask` and `mode` only, so without it that lab would land on a page of ranked
 * products with the lab it names nowhere on screen.
 *
 * `view` can target the result list directly when launching an exercise.
 */
export function shopMissionHref(
  mission: MosaicLabMission,
  options: { view?: "results" } = {},
): string {
  const encoded = playgroundQueryHref(
    mission.query,
    mission.filters as Record<string, unknown>,
  );
  const params = new URLSearchParams(encoded.slice(encoded.indexOf("?") + 1));
  if (options.view) params.set("view", options.view);
  params.set("mission", mission.id);
  if (mission.stage === "reason") params.set("ask", "1");
  return `/catalog?${params}`;
}

export function retrievalExampleHref(example: MosaicLabMission) {
  // A reasoning lab's request is a question for the agent, and the agent lives
  // in Shop. Reuse the same encoder so its eligibility gates travel with it.
  if (example.stage === "reason") return shopMissionHref(example);
  return `/labs/retrieval?example=${encodeURIComponent(example.id)}`;
}

const CONTRACTIONS: Array<[string, string]> = [
  ["i'm", "i am"], ["i've", "i have"], ["it's", "it is"], ["that's", "that is"], ["don't", "do not"],
  ["doesn't", "does not"], ["can't", "cannot"], ["won't", "will not"], ["isn't", "is not"],
];

/** A request as `service.lab_checks.same_request` compares it: case, spacing, quotes and contractions aside. */
function normalizedRequest(text: string): string {
  let normalized = text.replace(/[‘’]/g, "'").replace(/[“”]/g, "\"").split(/\s+/).filter(Boolean).join(" ").toLowerCase();
  for (const [short, long] of CONTRACTIONS) {
    normalized = normalized.replace(new RegExp(`(?<![\\w'])${short.replace("'", "\\'")}(?![\\w'])`, "g"), long);
  }
  return normalized;
}

/**
 * Which of Lab 3's two required questions a request is, if either: Alex's setup request
 * or the 100W follow-up. Both are graded from saved runs, so a lost answer is checked
 * there before anyone spends another agent turn on it.
 */
export function labThreeRequiredQuestion(question: string): "setup" | "follow_up" | null {
  const reason = coreMosaicLabs.find((mission) => mission.stage === "reason");
  const asked = normalizedRequest(question);
  if (!reason || !asked) return null;
  if (asked === normalizedRequest(reason.query)) return "setup";
  const followUp = reason.changed_requirement?.query;
  return followUp && asked === normalizedRequest(followUp) ? "follow_up" : null;
}
