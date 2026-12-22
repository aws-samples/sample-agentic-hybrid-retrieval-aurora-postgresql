import { armLanguage, armShortLabel } from "../retrievalLanguage";
import type { ProductSummary, SearchResponse } from "../types";
import { pickName } from "./ask-mosaic/comparison";
import { RankMove } from "./RankMove";
import "../position-ledger.css";

/** A position this high is filled, so the search that found a product well stands out. */
const HIGH = 10;
/** The table's rows: the page's first products, as the board's columns hold their first five. */
const ROWS = 8;

/**
 * Each search's positions as one table, for a board too narrow for five columns, such as
 * beside an open Ask Mosaic. Every number is the product's own rank in that stage.
 */
export function PositionLedger({ response, wantedId, images, onSelect }: {
  response: SearchResponse;
  wantedId: number | null;
  images: Map<number, string>;
  onSelect?: (productId: number) => void;
}) {
  const ranked = response.results
    .filter((product) => product.signals?.final_rank != null)
    .sort((a, b) => a.signals!.final_rank - b.signals!.final_rank);
  const wanted = ranked.find((product) => product.product_id === wantedId);
  const first = ranked.slice(0, ROWS);
  const rows = wanted && !first.includes(wanted) ? [...first, wanted] : first;
  const position = (rank: number | null | undefined, stage: "retrieve" | "rank", key?: string) => (
    <td key={key}>
      {rank == null
        ? <span className="ledger-none" aria-label="not found">–</span>
        : <span className="ledger-rank" data-stage={stage} data-high={rank <= HIGH || undefined}>{rank}</span>}
    </td>
  );
  const row = (product: ProductSummary) => {
    const signals = product.signals!;
    const isWanted = product.product_id === wantedId;
    const image = images.get(product.product_id);
    return (
      <tr key={product.product_id} data-wanted={isWanted || undefined}>
        <td className="ledger-final">{signals.final_rank}</td>
        <th scope="row">
          <span className="ledger-product">
            {image ? <img src={image} alt="" width={40} height={40} loading="lazy" decoding="async" /> : null}
            <span>
              {onSelect
                ? <button type="button" title={product.title} onClick={() => onSelect(product.product_id)}>{pickName(product)}</button>
                : pickName(product)}
              {isWanted ? <em>Wanted</em> : null}
            </span>
          </span>
        </th>
        {armLanguage.map((arm) => position(signals[arm.key]?.rank, "retrieve", arm.key))}
        {position(signals.pre_rerank_rank, "rank")}
        <td className="ledger-move"><RankMove from={signals.pre_rerank_rank ?? null} to={signals.final_rank} /></td>
      </tr>
    );
  };
  return (
    <div className="position-ledger" tabIndex={0} role="region" aria-label="Each search’s position for the products shown">
      <table>
        <thead>
          <tr>
            <th scope="col">Final</th>
            <th scope="col">Product</th>
            {armLanguage.map((arm) => <th key={arm.key} scope="col" data-stage="retrieve"><abbr title={arm.label}>{armShortLabel[arm.key]}</abbr></th>)}
            <th scope="col" data-stage="rank">Combined</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>{rows.map(row)}</tbody>
      </table>
    </div>
  );
}
