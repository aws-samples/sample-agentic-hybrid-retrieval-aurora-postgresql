import { ArrowRight } from "lucide-react";
import { forwardRef } from "react";
import { Link } from "wouter";
import { labGateCopy, type LabGate } from "../labGate";
import type { MosaicLabMission } from "../labMissions";
import { wantedProduct, type LabOutcome } from "../labOutcome";
import type { SearchResponse } from "../types";
import type { LabStatesResult } from "../useLabStates";
import { useWantedName } from "../useWantedName";

/** Lab 2's card reads its own lab number; the Playground link carries the request. */
const LAB = 2;

/**
 * A good reference result is not a participant repair. The page's lab gate
 * decides, from the same state read that opens the results, whether this search
 * counts; the card only words that decision.
 *
 * The saved search is the first thing to inspect, so opening it in Playground is the
 * primary action whenever it can count; searching again only records a new one. When it
 * cannot count (it predates the lab, ran earlier SQL, or its time is unknown), searching
 * again leads.
 */
export const RankLabCard = forwardRef<HTMLElement, {
  mission: MosaicLabMission;
  response: SearchResponse;
  outcome: LabOutcome;
  /** The page's one lab-state read, for its retry. */
  labState: LabStatesResult;
  /** The page's decision about this search, shared with the results it gates. */
  gate: LabGate;
  playgroundHref: string;
  onSearchAgain: () => void;
}>(function RankLabCard({ mission, response, outcome, labState, gate, playgroundHref, onSearchAgain }, ref) {
  const eventId = response.search_event_id;
  const name = useWantedName(mission, response) ?? "wanted product";
  const wanted = wantedProduct(mission, response);
  const copy = labGateCopy(gate, LAB);

  let status = gate.open ? `Lab ${LAB} / ${gate.completed ? "Complete" : "Trace Alex’s monitor request"}` : copy.status;
  let { title, detail } = copy;
  let tone = "neutral";
  const stale = gate.historical || gate.status === "untimed";
  if (gate.verified) {
    status = `Lab ${LAB} / Verified in this search`;
    title = outcome.title;
    detail = outcome.detail;
    tone = "fixed";
  } else if (gate.status === "unrepaired" && outcome.tone === "unhealthy") {
    title = outcome.title;
    detail = outcome.detail;
    tone = "unhealthy";
  } else if (gate.status === "unrepaired") {
    title = `Where is the ${name}?`;
    const where = wanted?.tier === "missing"
      ? `The ${name} is not in these results.`
      : wanted?.finalRank != null
        ? `The ${name} is at final #${wanted.finalRank}.`
        : "";
    detail = `${where} Open Why this match on a result for each search’s position and contribution, then Compare positions for the order before and after reranking.`.trim();
  }

  return <section ref={ref} className={`shop-lab-callout shop-rank-card ${tone}`} aria-label="Lab 2 outcome">
    <span className="shop-lab-status">{status}</span>
    <h2>{title}</h2>
    <p>{detail}</p>
    <div className="shop-lab-callout-actions">
      {gate.status === "unavailable" ? <>
        <button type="button" className="shop-lab-callout-primary" onClick={labState.retry}>Retry state check</button>
        <Link className="shop-lab-callout-secondary" href={playgroundHref}>Inspect saved search</Link>
      </> : stale ? <>
        <button type="button" className="shop-lab-callout-primary" onClick={onSearchAgain}>Run search again</button>
        <Link className="shop-lab-callout-secondary" href={playgroundHref}>Inspect saved search</Link>
      </> : <>
        <Link className="shop-lab-callout-primary" href={playgroundHref}>
          Inspect saved search <ArrowRight size={15} aria-hidden="true" />
        </Link>
        <span className="shop-lab-saved-id">Saved search <code>{eventId.slice(0, 8)}</code></span>
        <button type="button" className="shop-lab-callout-secondary" onClick={onSearchAgain}>Run search again</button>
      </>}
    </div>
  </section>;
});
