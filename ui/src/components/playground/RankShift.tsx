import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { MosaicLabMission } from "../../labMissions";
import { productImage } from "../../media";
import { armLabel } from "../../retrievalLanguage";
import { useCandidateSummaryReader, useRetrievalEvent } from "../../retrievalEvents";
import {
  buildRankShift,
  calculation,
  categoryNoun,
  defaultFollow,
  movementSentence,
  partnerFor,
  shortName,
  SOURCE_KEYS,
  type LeftEntry,
  type RankShift as Shift,
  type ShiftRow,
} from "../../rankShift";
import type { ProductSummary, SearchResponse, SearchResultEventRecord } from "../../types";
import { pickName, requirementsFrom } from "../ask-mosaic/comparison";
import { RACE_ROWS } from "./RankRace";
import { CalculationDialog, CompareDialog } from "./RankShiftDialogs";
import "../../rank-shift.css";

const ROW_HEIGHT = 40;
const LINE_WIDTH = 96;
const RANK_FIELD = { fts: "fts_rank", fuzzy: "fuzzy_rank", semantic: "semantic_rank" } as const;

type Names = Map<number, ProductSummary>;

const rangeText = (from: number, to: number) => (from === to ? `#${from}` : `#${from}–${to}`);
const placesText = (change: number) =>
  `${Math.abs(change)} ${Math.abs(change) === 1 ? "place" : "places"}`;

function changeWords(row: ShiftRow): string {
  if (row.direction === "same") return "No change";
  return `${row.direction === "up" ? "Up" : "Down"} ${placesText(row.change)}`;
}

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

interface ColumnProps {
  shift: Shift;
  names: Names;
  followId: number | null;
  onFollow: (productId: number) => void;
}

const nameOf = (names: Names, id: number) =>
  names.has(id) ? pickName(names.get(id) as ProductSummary) : `Product ${id}`;
const rowName = (names: Names, id: number) =>
  names.has(id) ? shortName(names.get(id) as ProductSummary) : `Product ${id}`;

function Product({
  id,
  rank,
  names,
  followId,
  onFollow,
}: {
  id: number;
  rank: number;
  names: Names;
  followId: number | null;
  onFollow: (id: number) => void;
}) {
  const followed = id === followId;
  return (
    <button
      type="button"
      className="rs-row"
      aria-pressed={followed}
      data-followed={followed || undefined}
      onClick={() => onFollow(id)}
    >
      <span className="rs-rank">#{rank}</span>
      <span className="rs-name" title={nameOf(names, id)}>{rowName(names, id)}</span>
    </button>
  );
}

function LeftItem({
  entry,
  noun,
  ...rest
}: { entry: LeftEntry; noun: string } & Omit<ColumnProps, "shift">) {
  if (entry.kind === "product")
    return (
      <li>
        <Product id={entry.productId} rank={entry.rank} {...rest} />
      </li>
    );
  if (entry.kind === "other") {
    return (
      <li className="rs-plain">
        <span className="rs-rank">#{entry.rank}</span>
        <span className="rs-name rs-muted">Other {noun}</span>
      </li>
    );
  }
  if (entry.kind === "others") {
    return (
      <li className="rs-plain rs-collapsed">
        <span className="rs-rank">{rangeText(entry.from, entry.to)}</span>
        <span className="rs-name rs-muted">· {entry.count} others</span>
      </li>
    );
  }
  return (
    <li className="rs-plain rs-gap">
      <span className="rs-rank">{rangeText(entry.from, entry.to)}</span>
      <span className="rs-sr">not shown</span>
    </li>
  );
}

function RightItem({
  row,
  followed,
  names,
  onFollow,
}: {
  row: ShiftRow;
  followed: boolean;
  names: Names;
  onFollow: (id: number) => void;
}) {
  const arrow = row.direction === "up" ? "↑" : row.direction === "down" ? "↓" : "–";
  return (
    <li className="rs-right-item">
      <Product
        id={row.productId}
        rank={row.final}
        names={names}
        followId={followed ? row.productId : null}
        onFollow={onFollow}
      />
      <span className="rs-change" data-direction={row.direction}>
        <span aria-hidden="true">
          {arrow}
          {row.direction === "same" ? "" : Math.abs(row.change)}
        </span>
        <span className="rs-sr">{changeWords(row)}</span>
      </span>
    </li>
  );
}

function curve(from: number, to: number): string {
  const [x0, x1, mid] = [0, LINE_WIDTH, LINE_WIDTH / 2];
  return `M${x0} ${from} C${mid} ${from} ${mid} ${to} ${x1} ${to}`;
}

function Lines({
  shift,
  followId,
  replay,
}: {
  shift: Shift;
  followId: number | null;
  replay: number;
}) {
  const slots = Math.max(
    shift.left.length,
    shift.right.length + (shift.pinned ? (shift.pinned.gap ? 2 : 1) : 0),
  );
  const y = (slot: number) => slot * ROW_HEIGHT + ROW_HEIGHT / 2;
  const ordered = [...shift.lines].sort(
    (a, b) => Number(a.productId === followId) - Number(b.productId === followId),
  );
  return (
    <svg
      key={replay}
      className="rs-lines"
      aria-hidden="true"
      viewBox={`0 0 ${LINE_WIDTH} ${slots * ROW_HEIGHT}`}
      preserveAspectRatio="none"
      style={{ height: slots * ROW_HEIGHT }}
    >
      {ordered.map((line) => (
        <path
          key={line.productId}
          d={curve(y(line.leftSlot), y(line.rightSlot))}
          pathLength={1}
          className="rs-line"
          data-followed={line.productId === followId || undefined}
        />
      ))}
    </svg>
  );
}

function Chart({ shift, names, followId, onFollow, replay }: ColumnProps & { replay: number }) {
  return (
    <div className="rs-chart">
      <ol className="rs-col rs-left" aria-label="Combined positions">
        {shift.left.map((entry, index) => (
          <LeftItem
            key={index}
            entry={entry}
            noun={shift.noun}
            names={names}
            followId={followId}
            onFollow={onFollow}
          />
        ))}
      </ol>
      <Lines shift={shift} followId={followId} replay={replay} />
      <ol className="rs-col rs-right" aria-label="Reranked positions">
        {shift.right.map((row) => (
          <RightItem
            key={row.productId}
            row={row}
            followed={row.productId === followId}
            names={names}
            onFollow={onFollow}
          />
        ))}
        {shift.pinned?.gap ? (
          <li className="rs-plain rs-gap">
            <span className="rs-rank">{rangeText(shift.pinned.gap.from, shift.pinned.gap.to)}</span>
            <span className="rs-sr">not shown</span>
          </li>
        ) : null}
        {shift.pinned ? (
          <RightItem row={shift.pinned.row} followed names={names} onFollow={onFollow} />
        ) : null}
      </ol>
    </div>
  );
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
        See the calculation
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
        Compare {shortName(product)} and {shortName(partner)}
      </button>
      {open ? (
        <CompareDialog
          query={response.query}
          products={[product, partner]}
          returnFocusTo={trigger}
          positions={[
            `#${row.combined} → #${row.final}`,
            `#${partnerRow.combined} → #${partnerRow.final}`,
          ]}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function Panel(props: PanelProps) {
  const { shift, row, names, receipt } = props;
  const product = names.get(row.productId);
  return (
    <aside className="rs-panel" aria-label="Selected product">
      <div className="rs-panel-head">
        {product ? <img src={productImage(product)} alt="" /> : null}
        <div>
          <p className="rs-eyebrow">Selected {shift.noun}</p>
          <h3>{nameOf(names, row.productId)}</h3>
        </div>
      </div>
      <p className="rs-places">
        <span>#{row.combined}</span>
        <span aria-hidden="true"> → </span>
        <span className="rs-sr"> to </span>
        <b>#{row.final}</b>
        <span className="rs-places-words" data-direction={row.direction}>
          {changeWords(row)}
        </span>
      </p>
      <SourceRanks receipt={receipt} />
      <CalculationAction {...props} />
      <p className="rs-move">{movementSentence(row, receipt, shift.rerankApplied, shift.noun)}</p>
      <CompareAction {...props} />
    </aside>
  );
}

interface BodyProps {
  response: SearchResponse;
  mission: MosaicLabMission;
  candidates: SearchResultEventRecord[];
}

function ChartCard({ shift, names, followId, onFollow }: ColumnProps) {
  const [replay, setReplay] = useState(0);
  return (
    <div className="rs-chart-card">
      <div className="rs-chart-head">
        <h3>Combined</h3>
        <button
          type="button"
          className="rs-replay"
          aria-label="Replay the lines"
          onClick={() => setReplay((count) => count + 1)}
        >
          <RefreshCw size={14} aria-hidden="true" /> Replay
        </button>
        <h3>Reranked</h3>
        <span>Change</span>
      </div>
      <Chart shift={shift} names={names} followId={followId} onFollow={onFollow} replay={replay} />
      <p className="rs-hint">
        <b>Follow a {shift.noun}</b> Pick a name. Below #{shift.window}, we show only{" "}
        {shift.noun}s that reached the final {shift.window}.
      </p>
    </div>
  );
}

function RankShiftBody({ response, mission, candidates }: BodyProps) {
  const noun = categoryNoun(response.applied_filters?.category_key);
  const rerankApplied = response.diagnostics?.rerank_status === "applied";
  const [followId, setFollowId] = useState(() =>
    defaultFollow(candidates, mission.target_product_ids),
  );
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
        <ChartCard shift={shift} names={names} followId={followId} onFollow={setFollowId} />
        {shift.followed && receipt ? (
          <Panel
            response={response}
            shift={shift}
            row={shift.followed}
            names={names}
            receipt={receipt}
          />
        ) : null}
      </div>
      <footer className="rs-foot">
        Saved search · same {shift.poolSize} candidates in both orders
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
  return (
    <section className="rank-shift" aria-labelledby="rs-title">
      <p className="rs-eyebrow">Lab 2 · Rank</p>
      <h2 id="rs-title">How did the order change?</h2>
      <p className="rs-query">{response.query}</p>
      {read?.status === "ready" && response.diagnostics?.rerank_status == null ? (
        <p className="rs-unavailable" role="status">
          This search does not record whether reranking ran, so its combined and reranked orders
          cannot be told apart.
        </p>
      ) : null}
      {read?.status === "ready" && response.diagnostics?.rerank_status != null ? (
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
