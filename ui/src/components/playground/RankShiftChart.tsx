import { ArrowDown, RotateCcw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  countWord,
  shortName,
  slotSpan,
  type LeftEntry,
  type RankShift as Shift,
  type ShiftLine,
  type ShiftRow,
} from "../../rankShift";
import type { ProductSummary } from "../../types";
import { pickName } from "../ask-mosaic/comparison";

const ROW_HEIGHT = 40;
// The drawing's width before it is measured, as the wide layout's middle column sets it.
const LINE_WIDTH = 96;

export type Names = Map<number, ProductSummary>;

export const nameOf = (names: Names, id: number) =>
  names.has(id) ? pickName(names.get(id) as ProductSummary) : `Product ${id}`;
export const rowName = (names: Names, id: number) =>
  names.has(id) ? shortName(names.get(id) as ProductSummary) : `Product ${id}`;

const rangeText = (from: number, to: number) => (from === to ? `#${from}` : `#${from}–${to}`);
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function changeWords(row: ShiftRow): string {
  if (row.direction === "same") return "No change";
  const places = `${Math.abs(row.change)} ${Math.abs(row.change) === 1 ? "place" : "places"}`;
  return `${row.direction === "up" ? "Up" : "Down"} ${places}`;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface RowEvents {
  names: Names;
  followId: number | null;
  hoverId: number | null;
  onFollow: (productId: number) => void;
  onHover: (productId: number | null) => void;
}

function Product({ id, rank, ...events }: { id: number; rank: number } & RowEvents) {
  const followed = id === events.followId;
  return (
    <button
      type="button"
      className="rs-row"
      aria-pressed={followed}
      data-followed={followed || undefined}
      data-hovered={(!followed && id === events.hoverId) || undefined}
      onClick={() => events.onFollow(id)}
      onPointerEnter={() => events.onHover(id)}
      onPointerLeave={() => events.onHover(null)}
    >
      <span className="rs-rank">#{rank}</span>
      <span className="rs-name" title={nameOf(events.names, id)}>{rowName(events.names, id)}</span>
    </button>
  );
}

function LeftItem({ entry, noun, ...events }: { entry: LeftEntry; noun: string } & RowEvents) {
  if (entry.kind === "product") {
    return (
      <li>
        <Product id={entry.productId} rank={entry.rank} {...events} />
      </li>
    );
  }
  if (entry.kind === "other") {
    return (
      <li className="rs-plain">
        <span className="rs-rank">#{entry.rank}</span>
        <span className="rs-name rs-muted">Other {noun}</span>
      </li>
    );
  }
  return (
    <li className="rs-plain rs-collapsed" style={{ "--rs-span": entry.count } as React.CSSProperties}>
      <span className="rs-rank">{rangeText(entry.from, entry.to)}</span>
      <span className="rs-name rs-muted">{capitalize(countWord(entry.count))} others</span>
    </li>
  );
}

function RightItem({ row, ...events }: { row: ShiftRow } & RowEvents) {
  const arrow = row.direction === "up" ? "↑" : row.direction === "down" ? "↓" : "–";
  return (
    <li className="rs-right-item">
      <Product id={row.productId} rank={row.final} {...events} />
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

const slotY = (slot: number) => slot * ROW_HEIGHT + ROW_HEIGHT / 2;
const TRACER_MS = 900;

function curve(line: ShiftLine, width: number): string {
  const [from, to] = [slotY(line.leftSlot), slotY(line.rightSlot)];
  return `M0 ${from} C${width * 0.42} ${from} ${width * 0.58} ${to} ${width} ${to}`;
}

/** The drawing's own width in pixels, so its curves and marker are never stretched. */
function useDrawnWidth(ref: RefObject<SVGSVGElement | null>): number {
  const [width, setWidth] = useState(LINE_WIDTH);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width || LINE_WIDTH));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** A marker that runs once along the followed product's line, then leaves. */
function Tracer({ path }: { path: string }) {
  const motion = useRef<SVGAnimateMotionElement>(null);
  const [done, setDone] = useState(false);
  // Starting before paint keeps the marker off the drawing's corner for its first frame.
  useLayoutEffect(() => {
    motion.current?.beginElement?.();
    const timer = window.setTimeout(() => setDone(true), TRACER_MS + 25);
    return () => window.clearTimeout(timer);
  }, []);
  if (done) return null;
  return (
    <circle className="rs-tracer" r={6}>
      <animateMotion
        ref={motion}
        dur={`${TRACER_MS}ms`}
        path={path}
        begin="indefinite"
        fill="freeze"
        calcMode="spline"
        keyTimes="0;1"
        keySplines=".25 .05 .35 1"
      />
    </circle>
  );
}

function Lines({ shift, followId, hoverId, replay, onFollow, onHover }: {
  shift: Shift;
  followId: number | null;
  hoverId: number | null;
  replay: number;
  onFollow: (productId: number) => void;
  onHover: (productId: number | null) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const width = useDrawnWidth(svg);
  const leftSlots = shift.left.reduce((sum, entry) => sum + slotSpan(entry), 0);
  const rightSlots = shift.right.length + (shift.pinned ? (shift.pinned.gap ? 2 : 1) : 0);
  const height = Math.max(leftSlots, rightSlots) * ROW_HEIGHT;
  const ordered = [...shift.lines].sort(
    (a, b) => Number(a.productId === followId) - Number(b.productId === followId),
  );
  const followed = shift.lines.find((line) => line.productId === followId);
  return (
    <svg ref={svg} className="rs-lines" aria-hidden="true" viewBox={`0 0 ${width} ${height}`} style={{ height }}>
      {ordered.map((line) => {
        const lit = line.productId === followId || undefined;
        const hovered = (!lit && line.productId === hoverId) || undefined;
        const d = curve(line, width);
        return (
          <g key={line.productId}>
            <path d={d} className="rs-line" data-followed={lit} data-hovered={hovered} />
            <path
              d={d}
              className="rs-hit"
              onClick={() => onFollow(line.productId)}
              onPointerEnter={() => onHover(line.productId)}
              onPointerLeave={() => onHover(null)}
            />
          </g>
        );
      })}
      {followed && !prefersReducedMotion() ? (
        <Tracer key={`${followId}:${replay}`} path={curve(followed, width)} />
      ) : null}
    </svg>
  );
}

/** Arrow keys walk a column's rows and follow each one, as a click would. */
function moveWithArrows(event: KeyboardEvent<HTMLOListElement>) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button.rs-row")];
  const index = rows.indexOf(event.target as HTMLButtonElement);
  if (!step || index < 0) return;
  event.preventDefault();
  const next = rows[(index + step + rows.length) % rows.length];
  next.focus();
  next.click();
}

interface ChartProps {
  shift: Shift;
  names: Names;
  followId: number | null;
  onFollow: (productId: number) => void;
  onJump: () => void;
}

function Chart({ shift, names, followId, onFollow, onJump, replay }: ChartProps & { replay: number }) {
  const [hoverId, setHoverId] = useState<number | null>(null);
  const events: RowEvents = { names, followId, hoverId, onFollow, onHover: setHoverId };
  return (
    <div className="rs-chart">
      <ol className="rs-col rs-left" aria-label="Combined positions" onKeyDown={moveWithArrows}>
        {shift.left.map((entry, index) => (
          <LeftItem key={index} entry={entry} noun={shift.noun} {...events} />
        ))}
      </ol>
      <Lines
        shift={shift}
        followId={followId}
        hoverId={hoverId}
        replay={replay}
        onFollow={onFollow}
        onHover={setHoverId}
      />
      <div className="rs-right-col">
        <ol className="rs-col rs-right" aria-label="Reranked positions" onKeyDown={moveWithArrows}>
          {shift.right.map((row) => <RightItem key={row.productId} row={row} {...events} />)}
          {shift.pinned?.gap ? (
            <li className="rs-plain rs-gap">
              <span className="rs-rank">{rangeText(shift.pinned.gap.from, shift.pinned.gap.to)}</span>
              <span className="rs-sr">not shown</span>
            </li>
          ) : null}
          {shift.pinned ? <RightItem row={shift.pinned.row} {...events} /> : null}
        </ol>
        <div className="rs-key">
          <b>Follow a {shift.noun}</b>
          <p>
            Pick a name. Below #{shift.window}, we show only {shift.noun}s that reached the final{" "}
            {countWord(shift.window)}.
          </p>
          <button type="button" className="rs-jump" onClick={onJump}>
            View details <ArrowDown size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** The combined and reranked columns, the lines between them and the Replay control. */
export function ChartCard(props: ChartProps) {
  const [replay, setReplay] = useState(0);
  return (
    <div className="rs-chart-card">
      <div className="rs-chart-head">
        <h3>Combined</h3>
        <button
          type="button"
          className="rs-replay"
          aria-label="Replay the move"
          onClick={() => setReplay((count) => count + 1)}
        >
          <RotateCcw size={14} aria-hidden="true" /> Replay
        </button>
        <h3>Reranked</h3>
        <span>Change</span>
      </div>
      <Chart {...props} replay={replay} />
    </div>
  );
}
