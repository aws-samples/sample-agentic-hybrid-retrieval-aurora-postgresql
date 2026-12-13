import { Link } from "wouter";
import { playgroundQueryHref } from "../navigation";
import type { RetrievalArm } from "../retrievalLanguage";
import type { SearchResponse } from "../types";
import { StepChips, searchChips } from "./StepChips";
import "../pipeline-strip.css";

/**
 * One search as a left-to-right pipeline, drawn with the Playground's own chips: the
 * three searches, the combining in Aurora, the reranking, and how many products were
 * shown, then a link to watch the same saved search in the Playground.
 *
 * `faultArm` is set only by a caller that already holds a lab verdict for this run;
 * the strip never decides a fault.
 */
export function PipelineStrip({ response, faultArm = null }: {
  response: SearchResponse;
  faultArm?: RetrievalArm | null;
}) {
  return (
    <section className="pipeline-strip" aria-label="How this search ran">
      <StepChips chips={searchChips(response, faultArm)} label="Pipeline steps" />
      <Link className="pipeline-link" data-tour="shop-playground" href={playgroundQueryHref(response.query, response.applied_filters, response.search_event_id)}>
        Watch the ranking change in the Playground →
      </Link>
    </section>
  );
}
