/** One product's move from its combined position to its reranked row. */
export interface SlopeLine {
  productId: number;
  /** Its position in Aurora's combined order. */
  from: number;
  /** Its position after reranking. */
  to: number;
  /** The middle of its row in the list beside the chart, in pixels. */
  y: number;
  followed: boolean;
}

const WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"];

/**
 * What the chart shows, counted from its own lines: how many of the first products sat
 * below the page before reranking. Null when none did, or when there are fewer products
 * than the page holds.
 */
export function slopeFinding(lines: SlopeLine[], shown: number, top: number): string | null {
  const first = lines.filter((line) => line.to <= top);
  const lifted = first.filter((line) => line.from > shown).length;
  if (!lifted || first.length < top) return null;
  return `${WORDS[lifted] ?? lifted} of the top ${WORDS[top]?.toLowerCase() ?? top} came from below the page.`;
}

const INSET = 14;
/** Closer than this, two position numbers would overlap, so the second steps aside. */
const LABEL_HEIGHT = 17;

/**
 * Each product's combined position joined to its reranked row. The left scale is the whole
 * shortlist, so a line's slope is the distance reranking moved it. The list beside it says
 * the same in words, so assistive technology reads that instead.
 */
export function RankSlope({ lines, pool, shown, height }: {
  lines: SlopeLine[];
  /** How many candidates the reranker received. */
  pool: number;
  /** How many products the page shows. */
  shown: number;
  height: number;
}) {
  const y = (position: number) => INSET + ((position - 1) * (height - 2 * INSET)) / Math.max(1, pool - 1);
  const tone = (line: SlopeLine) => line.followed ? "followed" : line.from > shown ? "lifted" : "page";
  let last = { y: -Infinity, aside: false };
  const marks = [...lines].sort((a, b) => a.from - b.from).map((line) => {
    const aside = y(line.from) - last.y < LABEL_HEIGHT && !last.aside;
    last = { y: y(line.from), aside };
    return { line, aside };
  });
  const cut = shown < pool ? (y(shown) + y(shown + 1)) / 2 : null;
  return (
    <div className="pg-slope" style={{ height }} aria-hidden="true">
      <p className="pg-slope-title">Combined position</p>
      {cut === null ? null : <p className="pg-slope-cut" style={{ top: cut }}>The page ends at {shown}</p>}
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none">
        {[...lines].sort((a, b) => Number(a.followed) - Number(b.followed)).map((line) => (
          <path
            key={line.productId}
            data-tone={tone(line)}
            d={`M0 ${y(line.from)} C 45 ${y(line.from)}, 55 ${line.y}, 100 ${line.y}`}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {marks.map(({ line, aside }) => (
        <span key={line.productId} className="pg-slope-from" data-tone={tone(line)} data-aside={aside || undefined} style={{ top: y(line.from) }}>
          {line.from}
        </span>
      ))}
    </div>
  );
}
