import { Fragment } from "react";
import { armLabel, armPoolKey, type RetrievalArm } from "../retrievalLanguage";
import { toolName } from "./ask-mosaic/toolChips";
import type { SearchResponse, ToolTraceStep } from "../types";
import type { PipelinePhase } from "../usePipelineRun";
import "../step-chips.css";

/** `fault` is a lab verdict the caller already holds; the chips never decide one. */
type ChipState = "running" | "done" | "failed" | "refused" | "quiet" | "fault";

interface Chip {
  key: string;
  label: string;
  value?: string;
  state: ChipState;
  /** Draw an arrow before this chip: the next stage of the pipeline. */
  then?: boolean;
  title?: string;
}

const duration = (value: number | null | undefined) =>
  value == null ? undefined : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;

/**
 * A search as the pipeline ran it, the same in Shop and the Playground: what each
 * search put on the shortlist, the shortlist Aurora combined, then reranking and
 * what was shown. Counts and timings are the search's own record; the three searches
 * and the combination run as one Aurora query, so only that query has a time.
 * `faultArm` is set only by a caller that already holds a lab verdict for this run.
 */
export function searchChips(response: SearchResponse, faultArm: RetrievalArm | null = null): Chip[] {
  const diagnostics = response.diagnostics;
  const counts = diagnostics?.candidate_counts ?? {};
  const timings = diagnostics?.stage_timings_ms ?? {};
  const pool = counts.fused_pool;
  const arms = (["fts", "fuzzy", "semantic"] as const).map((arm): Chip => {
    const count = counts[armPoolKey[arm]];
    return {
      key: arm,
      label: armLabel[arm],
      value: count == null ? undefined : String(count),
      state: faultArm === arm ? "fault" : count ? "done" : "quiet",
      title: count == null ? undefined : `${count} of this search’s matches are on the shortlist`,
    };
  });
  const reranked = diagnostics?.rerank_status === "applied";
  const reranker = /cohere/i.test(diagnostics?.rerank_model_id ?? "") ? "Cohere Rerank" : "The reranker";
  return [
    ...arms,
    {
      key: "combined",
      label: "Combined (RRF)",
      value: [pool == null ? null : String(pool), duration(timings.postgresql_retrieval)].filter(Boolean).join(" · ") || undefined,
      state: "done",
      then: true,
      title: "All three searches and reciprocal rank fusion ran in one Aurora PostgreSQL query, "
        + `search_hybrid_rrf, which returns ${pool == null ? "the shortlist" : `a shortlist of ${pool}`}`,
    },
    {
      key: "rerank",
      label: reranked ? "Reranked" : "Not reranked",
      value: reranked ? duration(timings.rerank) : undefined,
      state: reranked ? "done" : "quiet",
      then: true,
      title: reranked ? `${reranker} reordered ${pool == null ? "the shortlist" : `the shortlist of ${pool}`}` : undefined,
    },
    { key: "shown", label: "Shown", value: String(response.results.length), state: "done", then: true },
  ];
}

const RUNNING: Record<PipelinePhase, string> = { retrieve: "Searching", rank: "Comparing", reason: "Writing the answer" };

/** The Retrieval agent's tool calls as they finish, then the one still running. */
export function agentChips(trace: ToolTraceStep[], phase: PipelinePhase | null, running: boolean): Chip[] {
  const chips = trace.map((step): Chip => {
    const label = toolName(step);
    return {
      key: `step-${step.sequence}`,
      label,
      value: duration(step.latency_ms),
      state: step.outcome === "success" ? "done" : step.outcome === "error" ? (step.refused ? "refused" : "failed") : "quiet",
      title: step.detail,
    };
  });
  return running ? [...chips, { key: "running", label: RUNNING[phase ?? "retrieve"], state: "running" }] : chips;
}

/** One row of step chips, Shop's and the Playground's alike: a state dot, the step, its value. */
export function StepChips({ chips, label }: { chips: Chip[]; label: string }) {
  if (!chips.length) return null;
  return <ol className="step-chips" aria-label={label}>
    {chips.map((chip) => <Fragment key={chip.key}>
      {chip.then ? <li className="step-chip-then" aria-hidden="true">→</li> : null}
      <li className="step-chip" data-state={chip.state} title={chip.title}>
        {chip.label}{chip.value ? <span>{chip.value}</span> : null}
      </li>
    </Fragment>)}
  </ol>;
}

/** The one chip a search shows before its record arrives. */
export function searchingChips(): Chip[] {
  return [{ key: "running", label: "Searching Aurora", state: "running" }];
}
