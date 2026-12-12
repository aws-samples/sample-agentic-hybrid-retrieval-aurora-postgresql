import { ArrowRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import { api } from "../../api";
import { coreMosaicLabs, mosaicLabManifest, type MosaicLabMission } from "../../labMissions";
import { playgroundQueryHref, RETRIEVAL_SURFACE } from "../../navigation";
import { useRetrievalEvent } from "../../retrievalEvents";
import {
  compareIds, placeSentence, SOURCE_MATCHES, SOURCE_NAMES, targetPlace, type IdCell, type SourceRanks,
  type TargetPlace,
} from "../../retrieveCompare";
import type { LabSavedSearch, LabSearchPair, ProductDetail } from "../../types";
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
        <IdRow label="Alex typed" value={mission.query} cells={unmarked} kind="typed" />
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
      <IdRow label="Alex typed" value={mission.query} cells={ids.typed} kind="typed" />
      <IdRow label="Listing ID" value={sku} cells={ids.listing} kind="listing" />
      <p className="retrieve-target-note">
        {ids.summary}{comparable ? " The same request ran before and after the repair." : ""}
      </p>
    </>
  );
}

function TargetCard({ mission, read, comparable }: {
  mission: MosaicLabMission;
  read: ProductRead;
  comparable: boolean;
}) {
  const product = read.status === "ready" ? read.product : null;
  const name = mission.target_display_name ?? product?.title ?? "Alex’s product";
  return (
    <article className="retrieve-target" aria-label="Alex’s request">
      <div className="retrieve-target-head">
        {product?.image_url ? <img src={product.image_url} alt="" width={160} height={160} /> : <span className="retrieve-target-photo" />}
        <div>
          <p className="retrieve-target-eyebrow">Alex’s {categoryWords(mission)}</p>
          <h3>{name}</h3>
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

function SidePlace({ mission, place, searchEventId, side }: {
  mission: MosaicLabMission;
  place: TargetPlace;
  searchEventId: string;
  side: Side;
}) {
  const name = mission.target_display_name ?? "wanted product";
  const href = playgroundQueryHref(mission.query, { ...mission.filters }, searchEventId);
  return (
    <>
      <div className="retrieve-rank">
        <b className="retrieve-rank-value" data-missing={place.kind === "missing"}>{place.kind === "missing" ? "Absent" : `#${place.final}`}</b>
        <p>{placeSentence(place, name, mission.top_k)}</p>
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
      <Link className="retrieve-inspect" href={href}>Inspect this search <ArrowRight size={15} aria-hidden="true" /></Link>
    </>
  );
}

function SideView({ mission, side, saved, pair }: {
  mission: MosaicLabMission;
  side: Side;
  saved: LabSavedSearch | null;
  pair: LabSearchPair;
}) {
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
    body = <SidePlace mission={mission} place={place} searchEventId={saved.search_event_id} side={side} />;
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

/** The Playground request that carries Lab 2's monitor, from the lab manifest. */
function rankRequestId(): string | undefined {
  return mosaicLabManifest.playground.requests.find((request) => (
    "mission_id" in request && coreMosaicLabs.find((mission) => mission.id === request.mission_id)?.stage === "rank"
  ))?.id;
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
  const nextScene = rankRequestId();
  const pair = read.status === "ready" ? read.pair : null;
  const side: Side = chosen ?? (pair?.after || !pair?.before ? "after" : "before");
  return (
    <section className="retrieve-compare" aria-labelledby="retrieve-compare-title">
      <header className="retrieve-compare-head">
        <p className="retrieve-eyebrow">Lab 1 · Retrieve</p>
        <h2 id="retrieve-compare-title">Which search found it?</h2>
      </header>
      <div className="retrieve-grid">
        <TargetCard mission={mission} read={productRead} comparable={Boolean(pair?.comparable)} />
        <div className="retrieve-side">
          <div className="retrieve-side-head">
            <h3>Same request.</h3>
            <div className="retrieve-switch" role="group" aria-label="Which search">
              {(["before", "after"] as Side[]).map((name) => (
                <button key={name} type="button" aria-pressed={side === name} disabled={!pair || (!pair[name] && name !== side)} onClick={() => setChosen(name)}>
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
          {pair ? <SideView key={side} mission={mission} side={side} saved={pair[side]} pair={pair} /> : null}
        </div>
      </div>
      <footer className="retrieve-provenance">
        <span>Saved searches{pair && sqlNote(pair) ? ` · ${sqlNote(pair)}` : ""}</span>
        {nextScene ? (
          <Link href={`${RETRIEVAL_SURFACE.path}?scene=${nextScene}`}>
            Follow the monitor <ArrowRight size={15} aria-hidden="true" />
          </Link>
        ) : null}
      </footer>
    </section>
  );
}
