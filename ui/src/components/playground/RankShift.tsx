import { ArrowRight, ChevronRight, MoveRight, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Link } from "wouter";
import { askMosaicPromptHref } from "../../askMosaicEntry";
import type { MosaicLabMission } from "../../labMissions";
import { productImage } from "../../media";
import { labFollowUp } from "../../playgroundViews";
import {
  buildRankShift,
  calculation,
  categoryNoun,
  compareLabel,
  defaultFollow,
  insightSentence,
  partnerFor,
  SOURCE_KEYS,
  type RankShift as Shift,
  type ShiftRow,
} from "../../rankShift";
import { armLabel } from "../../retrievalLanguage";
import { useCandidateSummaryReader, useRetrievalEvent } from "../../retrievalEvents";
import type { SearchResponse, SearchResultEventRecord } from "../../types";
import { requirementsFrom } from "../ask-mosaic/comparison";
import { PlaygroundViewSwitch } from "./PlaygroundViewSwitch";
import { RACE_ROWS } from "./RankRace";
import { ChartCard, changeWords, nameOf, rowName, type Names } from "./RankShiftChart";
import { CalculationDialog, CompareDialog } from "./RankShiftDialogs";
import "../../rank-shift.css";

const RANK_FIELD = { fts: "fts_rank", fuzzy: "fuzzy_rank", semantic: "semantic_rank" } as const;

/** Reads, in one batch, the names the page's own results lack; `failed` when it cannot. */
function useProductNames(response: SearchResponse, ids: number[]) {
  const readSummaries = useCandidateSummaryReader();
  const [loaded, setLoaded] = useState<Names>(new Map());
  const [failed, setFailed] = useState(false);
  const key = ids.join(",");
  const searchEventId = response.search_event_id;
  const shown = useMemo(
    () => new Map(response.results.map((item) => [item.product_id, item])),
    [response.results],
  );
  useEffect(() => {
    const missing = ids.filter((id) => !shown.has(id));
    if (!missing.length) return undefined;
    let active = true;
    readSummaries(searchEventId, missing).then(
      (products) => {
        if (active) setLoaded(new Map(products.map((item) => [item.product_id, item])));
      },
      (cause: unknown) => {
        if (active) setFailed(true);
        console.warn(`Order change: could not read the names for search ${searchEventId}.`, cause);
      },
    );
    return () => {
      active = false;
    };
    // `key` stands for `ids`, whose array identity changes on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchEventId, key, shown, readSummaries]);
  const names = useMemo(() => new Map([...loaded, ...shown]), [loaded, shown]);
  return { names, failed };
}

interface PanelProps {
  response: SearchResponse;
  shift: Shift;
  row: ShiftRow;
  names: Names;
  receipt: SearchResultEventRecord;
}

function SourceRanks({ receipt }: { receipt: SearchResultEventRecord }) {
  return (
    <dl className="rs-sources">
      {SOURCE_KEYS.map((source) => {
        const rank = receipt[RANK_FIELD[source]];
        return (
          <div key={source}>
            <dt>{armLabel[source]}</dt>
            <dd>{rank == null ? "No match" : `#${rank}`}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function CalculationAction({ response, shift, row, names, receipt }: PanelProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const k = response.diagnostics?.retrieval_profile?.rrf_k ?? null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="rs-link"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        See the calculation <ChevronRight size={16} aria-hidden="true" />
      </button>
      {open ? (
        <CalculationDialog
          name={nameOf(names, row.productId)}
          combined={row.combined}
          pool={response.diagnostics?.candidate_counts?.fused_pool ?? shift.poolSize}
          k={k}
          returnFocusTo={trigger}
          calc={calculation(receipt, { k, rerankApplied: shift.rerankApplied })}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** The followed product and the one that rose most, when both are named and the request
 * states a requirement to compare them on. */
function comparePair(response: SearchResponse, shift: Shift, row: ShiftRow, names: Names) {
  if (!requirementsFrom(response.query).length) return null;
  const partnerId = partnerFor(shift, row.productId);
  const partnerRow = shift.right.find((item) => item.productId === partnerId);
  const product = names.get(row.productId);
  const partner = partnerRow && names.get(partnerRow.productId);
  return product && partner && partnerRow ? { product, partner, partnerRow } : null;
}

function CompareAction({ response, shift, row, names }: Omit<PanelProps, "receipt">) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pair = comparePair(response, shift, row, names);
  if (!pair) return null;
  const { product, partner, partnerRow } = pair;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="rs-cta"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {compareLabel(product, partner)} <ArrowRight size={17} aria-hidden="true" />
      </button>
      {open ? (
        <CompareDialog
          query={response.query}
          noun={shift.noun}
          products={[product, partner]}
          moves={[row.change, partnerRow.change]}
          positions={[
            `#${row.combined} → #${row.final}`,
            `#${partnerRow.combined} → #${partnerRow.final}`,
          ]}
          followUp={labFollowUp()}
          returnFocusTo={trigger}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function Panel(props: PanelProps & { panelRef: RefObject<HTMLElement | null> }) {
  const { response, shift, row, names, receipt, panelRef } = props;
  const product = names.get(row.productId);
  return (
    <aside ref={panelRef} tabIndex={-1} className="rs-panel" aria-label="Selected product">
      <div className="rs-panel-head">
        {product ? <img src={productImage(product)} alt="" /> : null}
        <div>
          <p className="rs-eyebrow">Selected {shift.noun}</p>
          <h3 title={nameOf(names, row.productId)}>{rowName(names, row.productId)}</h3>
        </div>
      </div>
      <p className="rs-places">
        <span>#{row.combined}</span>
        <MoveRight className="rs-places-arrow" size={30} aria-hidden="true" />
        <span className="rs-sr"> to </span>
        <b>#{row.final}</b>
        <span className="rs-places-words" data-direction={row.direction}>
          {changeWords(row)}
        </span>
      </p>
      <SourceRanks receipt={receipt} />
      <CalculationAction {...props} />
      <p className="rs-move">
        {insightSentence({
          row,
          product,
          query: response.query,
          found: receipt,
          rerankApplied: shift.rerankApplied,
          noun: shift.noun,
        })}
      </p>
      <CompareAction {...props} />
    </aside>
  );
}

function FollowUpLink() {
  const followUp = labFollowUp();
  if (!followUp) return null;
  const figure = followUp.requirement.split(" ")[0];
  return (
    <Link className="rs-next" href={askMosaicPromptHref(followUp.query)}>
      Check the {figure} follow-up <ArrowRight size={15} aria-hidden="true" />
    </Link>
  );
}

interface BodyProps {
  response: SearchResponse;
  mission: MosaicLabMission;
  candidates: SearchResultEventRecord[];
}

function RankShiftBody({ response, mission, candidates }: BodyProps) {
  const noun = categoryNoun(response.applied_filters?.category_key);
  const rerankApplied = response.diagnostics?.rerank_status === "applied";
  const [followId, setFollowId] = useState(() =>
    defaultFollow(candidates, mission.target_product_ids),
  );
  const panelRef = useRef<HTMLElement>(null);
  // Names are read once for the final window and the starting follow, so a click never asks again.
  const first = useRef(followId).current;
  const options = useMemo(
    () => ({ windowRows: RACE_ROWS, rerankApplied, noun }),
    [rerankApplied, noun],
  );
  const initial = useMemo(
    () => buildRankShift(candidates, { ...options, followId: first }),
    [candidates, options, first],
  );
  const { names, failed } = useProductNames(
    response,
    initial.status === "ready" ? initial.namedIds : [],
  );
  const shift = useMemo(
    () => buildRankShift(candidates, { ...options, followId }),
    [candidates, options, followId],
  );
  if (shift.status === "unavailable") {
    return (
      <p className="rs-unavailable" role="status">
        This search’s receipt is incomplete, so its order cannot be drawn. {shift.reason}
      </p>
    );
  }
  const receipt = candidates.find((item) => item.product_id === shift.followed?.productId);
  const jump = () => {
    panelRef.current?.scrollIntoView?.({ block: "start" });
    panelRef.current?.focus({ preventScroll: true });
  };
  return (
    <>
      {rerankApplied ? null : (
        <p className="rs-off" role="status">
          Reranking did not run for this search, so the final order is the combined order.
        </p>
      )}
      {failed ? (
        <p className="rs-off" role="status">
          The product names could not be read, so rows show product IDs. The positions are saved.
        </p>
      ) : null}
      <div className="rs-layout">
        <ChartCard
          shift={shift}
          names={names}
          followId={followId}
          onFollow={setFollowId}
          onJump={jump}
        />
        {shift.followed && receipt ? (
          <Panel
            response={response}
            shift={shift}
            row={shift.followed}
            names={names}
            receipt={receipt}
            panelRef={panelRef}
          />
        ) : null}
      </div>
      <footer className="rs-foot">
        <span>Saved search · Same {shift.poolSize} candidates in both orders</span>
        <FollowUpLink />
      </footer>
    </>
  );
}

interface Props {
  response: SearchResponse;
  mission: MosaicLabMission;
}

/**
 * Lab 2's "How did the order change?": the combined order beside the reranked one, every
 * rank read from the search's saved receipt, with the fusion arithmetic and a two-product
 * comparison one click away.
 */
export function RankShift({ response, mission }: Props) {
  const read = useRetrievalEvent(response.search_event_id);
  const recorded = response.diagnostics?.rerank_status != null;
  return (
    <section className="rank-shift" aria-labelledby="rs-title">
      <header className="rs-head">
        <div>
          <p className="rs-eyebrow">Lab 2 · Rank</p>
          <h2 id="rs-title">How did the order change?</h2>
          <p className="rs-query">
            <Search size={18} aria-hidden="true" />
            {response.query}
          </p>
        </div>
        <PlaygroundViewSwitch current="rank" />
      </header>
      {read?.status === "ready" && !recorded ? (
        <p className="rs-unavailable" role="status">
          This search does not record whether reranking ran, so its combined and reranked orders
          cannot be told apart.
        </p>
      ) : null}
      {read?.status === "ready" && recorded ? (
        <RankShiftBody response={response} mission={mission} candidates={read.record.candidates} />
      ) : null}
      {read?.status === "error" ? (
        <p className="rs-unavailable" role="status">
          The saved search could not be read, so its order cannot be drawn.
        </p>
      ) : null}
      {!read || read.status === "loading" ? (
        <p className="rs-unavailable" role="status">
          Reading the saved search…
        </p>
      ) : null}
    </section>
  );
}
