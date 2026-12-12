import { ArrowRight, ChevronRight } from "lucide-react";
import {
  Fragment, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject,
} from "react";
import { Link } from "wouter";
import { api } from "../../api";
import type { MosaicLabMission } from "../../labMissions";
import { playgroundQueryHref } from "../../navigation";
import { playgroundSceneHref } from "../../playgroundViews";
import { calculation } from "../../rankShift";
import { armLabel } from "../../retrievalLanguage";
import { useRetrievalEvent } from "../../retrievalEvents";
import {
  compareIds, contributionText, matchSentence, placeSentence, SOURCE_MATCHES, SOURCE_NAMES,
  targetPlace, type IdCell, type SourceRanks, type TargetPlace,
} from "../../retrieveCompare";
import type {
  LabSavedSearch, LabSearchPair, ProductDetail, RetrievalRunResponse,
} from "../../types";
import { PlaygroundViewSwitch } from "./PlaygroundViewSwitch";
import { Modal } from "./RankShiftDialogs";
import "../../retrieve-compare.css";

type Side = "before" | "after";
type PairRead =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pair: LabSearchPair };

const SIDE_NAMES: Record<Side, string> = {
  before: "Before the repair",
  after: "After the repair",
};

function usePair(labId: 1 | 2) {
  const [read, setRead] = useState<PairRead>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    api.labSearches(labId).then(
      (pair) => { if (active) setRead({ status: "ready", pair }); },
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : "The saved searches cannot be read.";
        if (active) setRead({ status: "error", message });
      },
    );
    return () => { active = false; };
  }, [labId, attempt]);
  const retry = useCallback(() => { setRead({ status: "loading" }); setAttempt((value) => value + 1); }, []);
  return { read, retry };
}

type ProductRead = { status: "loading" } | { status: "error" } | { status: "ready"; product: ProductDetail };

function useProduct(productId: number): ProductRead {
  const [read, setRead] = useState<ProductRead>({ status: "loading" });
  useEffect(() => {
    let active = true;
    api.product(productId).then(
      (product) => { if (active) setRead({ status: "ready", product }); },
      () => { if (active) setRead({ status: "error" }); },
    );
    return () => { active = false; };
  }, [productId]);
  return read;
}

function IdRow({ label, value, cells, kind }: {
  label: string;
  value: string;
  cells: IdCell[];
  kind: "typed" | "listing";
}) {
  return (
    <div className="retrieve-id" data-kind={kind}>
      <span className="retrieve-id-label">{label}</span>
      <span className="retrieve-id-cells" role="group" aria-label={`${label} ${value}`}>
        {cells.map((cell, index) => (
          <span key={index} className="retrieve-id-cell" data-differs={cell.differs}>{cell.char}</span>
        ))}
      </span>
    </div>
  );
}

function IdComparison({ mission, read, comparable }: {
  mission: MosaicLabMission;
  read: ProductRead;
  comparable: boolean;
}) {
  const sku = read.status === "ready" ? read.product.sku : null;
  if (!sku) {
    const unmarked = [...mission.query].map((char) => ({ char, differs: false }));
    return (
      <>
        <div className="retrieve-ids">
          <IdRow label="Alex typed" value={mission.query} cells={unmarked} kind="typed" />
        </div>
        <p className="retrieve-target-note" role={read.status === "loading" ? "status" : undefined}>
          {read.status === "loading"
            ? "Reading the listing…"
            : "The listing cannot be read, so the two IDs are not compared."}
        </p>
      </>
    );
  }
  const ids = compareIds(mission.query, sku);
  return (
    <>
      <div className="retrieve-ids">
        <IdRow label="Alex typed" value={mission.query} cells={ids.typed} kind="typed" />
        <IdRow label="Listing ID" value={sku} cells={ids.listing} kind="listing" />
      </div>
      <p className="retrieve-target-note">
        {ids.summary}{comparable ? " The same request ran before and after the repair." : ""}
      </p>
    </>
  );
}

/** The brand when the name starts with it ("the Logitech"), otherwise the whole name. */
function brandOf(name: string, product: ProductDetail | null): string | null {
  const brand = product?.brand?.trim();
  return brand && name.startsWith(`${brand} `) ? brand : null;
}

function TargetCard({ mission, read, comparable }: {
  mission: MosaicLabMission;
  read: ProductRead;
  comparable: boolean;
}) {
  const product = read.status === "ready" ? read.product : null;
  const name = mission.target_display_name ?? product?.title ?? "Alex’s product";
  const brand = brandOf(name, product);
  return (
    <article className="retrieve-target" aria-label="Alex’s request">
      <div className="retrieve-target-head">
        <span className="retrieve-target-photo">
          {product?.image_url
            ? <img src={product.image_url} alt="" width={160} height={160} />
            : null}
        </span>
        <div>
          <p className="retrieve-target-eyebrow">Alex’s {categoryWords(mission)}</p>
          <h3>
            {brand ? <><span>{brand}</span> <span>{name.slice(brand.length + 1)}</span></> : name}
          </h3>
        </div>
      </div>
      <IdComparison mission={mission} read={read} comparable={comparable} />
    </article>
  );
}

/** The request's category in plain words, from its own filter. */
function categoryWords(mission: MosaicLabMission): string {
  const category = (mission.filters as { category_key?: string }).category_key;
  return category ? category.replaceAll("-", " ") : "products";
}

function Absent({ place, mission, side }: {
  place: Extract<TargetPlace, { kind: "missing" }>;
  mission: MosaicLabMission;
  side: Side;
}) {
  const expected = (mission.expected_target_signals ?? []).filter(
    (signal): signal is keyof SourceRanks => signal in SOURCE_MATCHES,
  );
  return (
    <>
      <div className="retrieve-positions-head">
        <h4>{mission.target_display_name}</h4>
        <span>{SIDE_NAMES[side]}</span>
      </div>
      <table className="retrieve-positions" aria-label={SIDE_NAMES[side]}>
        <tbody>
          {expected.map((source) => (
            <tr key={source}>
              <th scope="row">{SOURCE_MATCHES[source]} in the shortlist</th>
              <td data-found="true">{place.pooled[source]}</td>
            </tr>
          ))}
          <tr><th scope="row">Combined list</th><td data-found="true">Absent</td></tr>
          <tr><th scope="row">First {mission.top_k} results</th><td data-found="true">Absent</td></tr>
        </tbody>
      </table>
    </>
  );
}

function Dots({ place, name }: { place: Exclude<TargetPlace, { kind: "missing" }>; name: string }) {
  return (
    <>
      <span className="retrieve-dots" aria-hidden="true">
        {Array.from({ length: place.shortlist }, (_, index) => (
          <span key={index} data-target={place.combined === index + 1} />
        ))}
      </span>
      <span className="sr-only">
        {place.combined != null ? `The ${name} is #${place.combined} of ${place.shortlist} on the combined shortlist.` : ""}
      </span>
    </>
  );
}

function Positions({ sources }: { sources: SourceRanks }) {
  return (
    <table className="retrieve-positions" aria-label="Position in each search">
      <tbody>
        {(Object.keys(SOURCE_NAMES) as (keyof SourceRanks)[]).map((source) => (
          <tr key={source}>
            <th scope="row">{SOURCE_NAMES[source]}</th>
            <td data-found={sources[source] != null}>{sources[source] != null ? `#${sources[source]}` : "No match"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface SideContext {
  mission: MosaicLabMission;
  pair: LabSearchPair;
  product: ProductDetail | null;
  onWhatChanged: () => void;
}

function SideAction({ context, place, record, saved, side }: {
  context: SideContext;
  place: TargetPlace;
  record: RetrievalRunResponse;
  saved: LabSavedSearch;
  side: Side;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const { mission, pair, onWhatChanged } = context;
  if (side === "before" && pair.after) {
    return (
      <button type="button" className="retrieve-inspect" onClick={onWhatChanged}>
        What changed? <ChevronRight size={16} aria-hidden="true" />
      </button>
    );
  }
  if (side === "before" || place.kind === "missing") {
    const href = playgroundQueryHref(mission.query, { ...mission.filters }, saved.search_event_id);
    return (
      <Link className="retrieve-inspect" href={href}>
        Inspect this search <ArrowRight size={15} aria-hidden="true" />
      </Link>
    );
  }
  return (
    <>
      <button ref={opener} type="button" className="retrieve-inspect" onClick={() => setOpen(true)}>
        Inspect the match <ChevronRight size={16} aria-hidden="true" />
      </button>
      {open ? (
        <MatchDialog
          context={context}
          place={place}
          record={record}
          saved={saved}
          returnFocusTo={opener}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** The sentence with each ID it names in bold. */
function withIds(text: string, ids: (string | null)[]): ReactNode {
  const named = ids.filter((id): id is string => Boolean(id));
  const escaped = named.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.split(new RegExp(`(${escaped.join("|")})`)).map((part, index) => (
    named.includes(part)
      ? <strong key={index}>{part}</strong>
      : <Fragment key={index}>{part}</Fragment>
  ));
}

/** What reranking could see, and where the same product stood in the Before. */
function shortlistSentence(
  rerankApplied: boolean,
  shortlist: number,
  before: TargetPlace | null,
  category: string,
): string {
  const first = rerankApplied
    ? `The reranker reviewed only the ${shortlist} shortlisted products.`
    : "Reranking did not run for this search.";
  if (!before) return first;
  const original = `In the original search, the ${category} were`;
  if (before.kind !== "missing") return `${first} ${original} already on the shortlist.`;
  const where = rerankApplied ? "before that step" : "from the shortlist";
  return `${first} ${original} missing ${where}.`;
}

/** The After's receipt for the wanted product: who found it, its saved fusion and its finish. */
function MatchDialog({ context, place, record, saved, returnFocusTo, onClose }: {
  context: SideContext;
  place: Exclude<TargetPlace, { kind: "missing" }>;
  record: RetrievalRunResponse;
  saved: LabSavedSearch;
  returnFocusTo: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { mission, pair, product } = context;
  const target = mission.target_product_ids[0];
  const row = record.candidates.find((candidate) => candidate.product_id === target);
  const savedK = record.run.retrieval_profile?.rrf_k;
  const k = typeof savedK === "number" ? savedK : null;
  const rerankApplied = record.run.diagnostics?.rerank_status === "applied";
  const beforeRead = useRetrievalEvent(pair.before?.search_event_id);
  const before = beforeRead?.status === "ready"
    ? targetPlace(beforeRead.record, target, mission.top_k)
    : null;
  const lines = row ? calculation(row, { k, rerankApplied }).lines : [];
  const combined = place.combined != null
    ? `Combined #${place.combined}`
    : "Combined position not saved";
  const sku = product?.sku ?? null;
  const href = playgroundQueryHref(mission.query, { ...mission.filters }, saved.search_event_id);
  return (
    <Modal
      title="How the match survived"
      titleId="retrieve-match-title"
      returnFocusTo={returnFocusTo}
      onClose={onClose}
    >
      <p>{withIds(matchSentence(mission.query, sku, place.sources), [mission.query, sku])}</p>
      <div className="retrieve-math" role="group" aria-label="How the match scored">
        {lines.map((line) => (
          <Fragment key={line.source}>
            <span>{armLabel[line.source]} <b>#{line.rank}</b></span>
            <span>{contributionText(k, line)}</span>
          </Fragment>
        ))}
        <strong>{combined} → Final #{place.final}</strong>
      </div>
      <p>{shortlistSentence(rerankApplied, place.shortlist, before, categoryWords(mission))}</p>
      <p className="retrieve-match-note">
        The After is a saved Amazon Aurora PostgreSQL search.
      </p>
      <Link className="retrieve-inspect" href={href} onClick={onClose}>
        Inspect the whole search <ArrowRight size={15} aria-hidden="true" />
      </Link>
    </Modal>
  );
}

function SidePlace({ context, place, record, saved, side }: {
  context: SideContext;
  place: TargetPlace;
  record: RetrievalRunResponse;
  saved: LabSavedSearch;
  side: Side;
}) {
  const { mission, product } = context;
  const name = mission.target_display_name ?? "wanted product";
  return (
    <>
      <div className="retrieve-rank">
        <b className="retrieve-rank-value" data-missing={place.kind === "missing"}>{place.kind === "missing" ? "Absent" : `#${place.final}`}</b>
        <p>{placeSentence(place, brandOf(name, product) ?? name, mission.top_k)}</p>
      </div>
      <div className="retrieve-pool">
        <div className="retrieve-pool-head"><h4>Combined shortlist</h4><span>{place.shortlist} products</span></div>
        {place.kind === "missing" ? <span className="retrieve-dots" aria-hidden="true">{Array.from({ length: place.shortlist }, (_, index) => <span key={index} />)}</span> : <Dots place={place} name={name} />}
        <p className="retrieve-legend">
          {place.kind === "missing" ? null : <><span data-target="true" aria-hidden="true" />{name}</>}
          <span aria-hidden="true" />Other {categoryWords(mission)}
        </p>
      </div>
      {place.kind === "missing"
        ? <Absent place={place} mission={mission} side={side} />
        : <><div className="retrieve-positions-head"><h4>{name}</h4><span>Position in each search</span></div><Positions sources={place.sources} /></>}
      <SideAction context={context} place={place} record={record} saved={saved} side={side} />
    </>
  );
}

function SideView({ context, side }: { context: SideContext; side: Side }) {
  const { mission, pair } = context;
  const saved = pair[side];
  const read = useRetrievalEvent(saved?.search_event_id);
  let body;
  if (!saved) {
    body = <MissingSide pair={pair} />;
  } else if (!read || read.status === "loading") {
    body = <p className="retrieve-reading" role="status">Reading the saved search…</p>;
  } else if (read.status === "error") {
    body = <p className="retrieve-missing">This search’s record is unavailable: {read.message}</p>;
  } else {
    const place = targetPlace(read.record, mission.target_product_ids[0], mission.top_k);
    body = (
      <SidePlace context={context} place={place} record={read.record} saved={saved} side={side} />
    );
  }
  return <section className="retrieve-side-body" aria-label={SIDE_NAMES[side]}>{body}</section>;
}

function MissingSide({ pair }: { pair: LabSearchPair }) {
  return (
    <div className="retrieve-missing">
      <p>{pair.detail}</p>
      {pair.next_step ? <><p>To save it, run in Code Editor:</p><code>{pair.next_step}</code></> : null}
    </div>
  );
}

function sqlNote(pair: LabSearchPair): string | null {
  if (!pair.comparable || !pair.before?.search_sql_sha256 || !pair.after?.search_sql_sha256) return null;
  return pair.before.search_sql_sha256 === pair.after.search_sql_sha256
    ? "Both searches ran the same SQL."
    : "Aurora ran different SQL after your repair.";
}

/**
 * Lab 1's Before and After of one request: the failing search the lab's start saved and
 * the participant's repeat, each read from its own saved receipt. Nothing here searches.
 */
export function RetrieveCompare({ mission }: { mission: MosaicLabMission }) {
  const { read, retry } = usePair(1);
  const productRead = useProduct(mission.target_product_ids[0]);
  const [chosen, setChosen] = useState<Side | null>(null);
  const afterButton = useRef<HTMLButtonElement>(null);
  const nextHref = playgroundSceneHref("rank");
  const pair = read.status === "ready" ? read.pair : null;
  const side: Side = chosen ?? (pair?.after || !pair?.before ? "after" : "before");
  const onWhatChanged = useCallback(() => {
    setChosen("after");
    afterButton.current?.focus();
  }, []);
  const product = productRead.status === "ready" ? productRead.product : null;
  const context = pair ? { mission, pair, product, onWhatChanged } : null;
  const category = categoryWords(mission);
  const filter = `${category.charAt(0).toUpperCase()}${category.slice(1)} only`;
  const provenance = ["Saved searches", filter, "Listing ID unchanged"];
  const sql = pair ? sqlNote(pair) : null;
  return (
    <section className="retrieve-compare" aria-labelledby="retrieve-compare-title">
      <header className="retrieve-compare-head">
        <div>
          <p className="retrieve-eyebrow">Lab 1 · Retrieve</p>
          <h2 id="retrieve-compare-title">Which search found it?</h2>
        </div>
        <PlaygroundViewSwitch current="retrieve" />
      </header>
      <div className="retrieve-grid">
        <TargetCard mission={mission} read={productRead} comparable={Boolean(pair?.comparable)} />
        <div className="retrieve-side">
          <div className="retrieve-side-head">
            <h3>Same request.</h3>
            <div className="retrieve-switch" role="group" aria-label="Which search">
              {(["before", "after"] as Side[]).map((name) => (
                <button
                  key={name}
                  ref={name === "after" ? afterButton : undefined}
                  type="button"
                  aria-pressed={side === name}
                  disabled={!pair || (!pair[name] && name !== side)}
                  onClick={() => setChosen(name)}
                >
                  {name === "before" ? "Before" : "After"}
                </button>
              ))}
            </div>
          </div>
          {read.status === "loading" ? <p className="retrieve-reading" role="status">Reading the saved searches…</p> : null}
          {read.status === "error" ? (
            <div className="retrieve-missing" role="alert">
              <p>The saved searches cannot be read: {read.message}</p>
              <button type="button" onClick={retry}>Try again</button>
            </div>
          ) : null}
          {pair && pair[side] && !pair.comparable ? <MissingSide pair={pair} /> : null}
          {context ? <SideView key={side} context={context} side={side} /> : null}
        </div>
      </div>
      <footer className="retrieve-provenance">
        <span>{[...provenance, ...(sql ? [sql] : [])].join(" · ")}</span>
        {nextHref ? (
          <Link href={nextHref}>
            Follow the monitor <ArrowRight size={15} aria-hidden="true" />
          </Link>
        ) : null}
      </footer>
    </section>
  );
}
