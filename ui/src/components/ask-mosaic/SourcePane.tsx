import { ArrowLeft, ArrowUpRight, BookOpen, Star, X } from "lucide-react";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { AgentCitation, AgentResponse, ProductSummary } from "../../types";
import { isReview, pickName, requiredWattage } from "./comparison";
import { MarkedText } from "./MarkedText";
import {
  citedPassage,
  SAVED_LABEL,
  SAVED_NOTE,
  SUGGESTED_LABEL,
  SUGGESTED_NOTE,
  type CitedPassage,
  type PassageLine,
} from "./savedSupport";
import { chargingQuestion, compareWattage, type WattComparison } from "./wattage";
import type { AskMosaicTurn } from "./types";
import { useSavedSupport } from "./useSavedSupport";

export interface SourcePaneProps {
  /** The turn whose answer was cited; a citation number means nothing outside its turn. */
  turn: AskMosaicTurn;
  number: number;
  /** Bumps each time a reader opens a record, so focus moves in then and not on a tab change. */
  openToken: number;
  /** Beside the answer on a wide screen, or inline under it on a narrow one. */
  placement: "beside" | "inline";
  imageByProductId?: Map<number, string>;
  builder: boolean;
  /**
   * Move focus to the record's heading when it opens. A page that shows a record from its
   * first paint, rather than after a reader's press, turns this off so load never moves focus.
   */
  focusOnOpen?: boolean;
  onSelect: (number: number) => void;
  onClose: () => void;
}

/** One record line with its passage in a highlight and the cited figures marked inside it. */
function PassageLineText({ line }: { line: PassageLine }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of line.passage) {
    if (start > at) parts.push(line.text.slice(at, start));
    parts.push(
      <span key={start} className="ask-passage-mark">
        <MarkedText text={line.text} marks={line.figures} from={start} to={end} />
      </span>,
    );
    at = end;
  }
  if (at < line.text.length) parts.push(line.text.slice(at));
  return <>{parts}</>;
}

/** The passage with one line either side of it, and an ellipsis where the record goes on. */
/** A cited line longer than this, such as a whole review, reads at body size. */
const DISPLAY_LINE = 170;

function Context({ lines, focus }: { lines: PassageLine[]; focus: number }) {
  const from = Math.max(0, focus < 0 ? 0 : focus - 1);
  const to = Math.min(lines.length, focus < 0 ? 2 : focus + 2);
  return (
    <blockquote className="ask-passage-text">
      {from > 0 ? <p className="ask-passage-gap" aria-hidden="true">…</p> : null}
      {lines.slice(from, to).map((line, index) => (
        <p
          key={from + index}
          data-passage={line.passage.length ? "" : undefined}
          data-long={line.text.length > DISPLAY_LINE ? "" : undefined}
        >
          <PassageLineText line={line} />
        </p>
      ))}
      {to < lines.length ? <p className="ask-passage-gap" aria-hidden="true">…</p> : null}
    </blockquote>
  );
}

const watts = (value: number) => `${value}W`;

function verdictText(result: WattComparison): { status: string; detail: string } {
  const { required, listed } = result;
  if (result.verdict === "short") {
    const stated = watts(listed ?? 0);
    return {
      status: `${watts(result.difference)} short`,
      detail: `The listing states ${stated}. `
        + `The records do not show it meeting ${watts(required)}. `
        + `Check whether the laptop can run on ${stated} or needs a separate charger.`,
    };
  }
  if (result.verdict === "meets") {
    return {
      status: result.difference ? `${watts(result.difference)} headroom` : "Meets",
      detail: "The listing's stated wattage covers this requirement. "
        + "It does not identify your laptop or cable.",
    };
  }
  return {
    status: "Not established",
    detail: "No listing for this product states its USB-C charging power, "
      + "so the records do not establish it. A review cannot establish it.",
  };
}

/** The figures a reader can switch between: the one asked for and the ones the listings state. */
function RequirementSwitch({ options, required, asked, onPick }: {
  options: number[];
  required: number;
  asked: number;
  onPick: (value: number | null) => void;
}) {
  return (
    <div className="ask-watt-switch">
      <span id="ask-watt-switch-label">Check another figure</span>
      <div
        role="group"
        aria-label="Required charging power"
        aria-describedby="ask-watt-switch-label"
      >
        {options.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === required}
            onClick={() => onPick(option === asked ? null : option)}
          >
            {watts(option)}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Listed against required charging power, from the product's listing records and the figure
 * the question (or a local what-if) states. The switch changes this comparison and nothing
 * else: it never edits the saved answer, asks the agent or marks a lab done.
 */
function ChargingComparison({ asked, citations, product, review }: {
  asked: number;
  citations: AgentCitation[];
  product: ProductSummary | undefined;
  review: boolean;
}) {
  const [trial, setTrial] = useState<number | null>(null);
  const required = trial ?? asked;
  const result = useMemo(
    () => compareWattage(required, product, citations),
    [required, product, citations],
  );
  const stated = result.listed == null ? [] : [result.listed];
  const options = [...new Set([asked, ...stated])].sort((a, b) => a - b);
  const { status, detail } = verdictText(result);
  return (
    <div className="ask-watt-block">
      <div
        className="ask-watt"
        role="group"
        aria-label="Charging power"
        data-verdict={result.verdict}
      >
        <span>
          <span className="ask-watt-label">Listed</span>
          <strong>{result.listed != null ? watts(result.listed) : "Unknown"}</strong>
        </span>
        <span>
          <span className="ask-watt-label">Required</span>
          <strong>{watts(required)}</strong>
        </span>
        <span className="ask-watt-status">{status}</span>
        {result.listed != null ? (
          <span className="ask-watt-bar" aria-hidden="true">
            <i style={{ width: `${Math.min(100, (result.listed / required) * 100)}%` }} />
          </span>
        ) : null}
      </div>
      <p className="ask-watt-detail">{detail}</p>
      {review ? (
        <p className="ask-watt-detail">
          A review cannot establish a listed wattage, so this one is not counted.
        </p>
      ) : null}
      {options.length > 1 ? (
        <RequirementSwitch options={options} required={required} asked={asked} onPick={setTrial} />
      ) : null}
      <p className="ask-watt-local" role="status">
        {trial != null ? `Local check for ${watts(trial)}. The saved answer is unchanged.` : ""}
      </p>
    </div>
  );
}

function RecordHead({ citation }: { citation: AgentCitation }) {
  const review = isReview(citation);
  return (
    <p className="ask-source-head">
      <span className="ask-pill ask-pill-quiet">{review ? "Review" : "Listing"}</span>
      {review && citation.rating != null ? (
        <span
          className="ask-source-stars"
          aria-label={`Rated ${citation.rating.toFixed(1)} out of 5`}
        >
          <Star size={12} fill="currentColor" aria-hidden="true" />
          {citation.rating.toFixed(1)}
        </span>
      ) : null}
      {review && citation.title ? <span>{citation.title}</span> : null}
    </p>
  );
}

function usePaneFocus(
  placement: SourcePaneProps["placement"],
  openToken: number,
  sectionRef: RefObject<HTMLElement | null>,
  headingRef: RefObject<HTMLHeadingElement | null>,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    if (!enabled) return;
    // Inline, the record opens inside the scrolling thread and is brought into view first.
    if (placement === "inline") sectionRef.current?.scrollIntoView?.({ block: "nearest" });
    headingRef.current?.focus({ preventScroll: true });
  }, [enabled, placement, openToken, sectionRef, headingRef]);
}

/** Reveal the first marked words without scrolling the shop behind the answer. */
function revealPassage(pane: HTMLElement, inline: boolean) {
  const scroller = inline ? pane.closest<HTMLElement>(".ask-mosaic-body") : pane;
  if (!scroller) return;
  if (!inline) scroller.scrollTop = 0;
  const mark = pane.querySelector(".ask-passage-text .ask-passage-mark");
  if (!mark) return;
  const bounds = scroller.getBoundingClientRect();
  const passage = mark.getBoundingClientRect();
  // The thread fades its last 40px. If a quote is taller than the viewport,
  // keep the opening words in view instead of scrolling to the end.
  const overflow = passage.bottom - bounds.bottom + (inline ? 40 : 16);
  const toStart = passage.top - bounds.top - 16;
  scroller.scrollTop += Math.min(Math.max(0, overflow), toStart);
}

interface PaneHeadProps {
  placement: SourcePaneProps["placement"];
  productId: number;
  name: string;
  image?: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onClose: () => void;
}

function PaneHead({ placement, productId, name, image, headingRef, onClose }: PaneHeadProps) {
  const back = placement === "inline";
  return (
    <header className="ask-source-pane-head">
      <button className="ask-pill-action ask-source-back" type="button" onClick={onClose}>
        {back ? <ArrowLeft size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
        {back ? "Back to the sentence" : "Close source"}
      </button>
      <div className="ask-source-product">
        {image ? <img src={image} alt="" /> : null}
        <div>
          <p className="ask-source-eyebrow">Product {productId}</p>
          <h4 ref={headingRef} tabIndex={-1}>{name}</h4>
        </div>
      </div>
    </header>
  );
}

function RecordTabs({ records, selected, onSelect }: {
  records: AgentCitation[];
  selected: number;
  onSelect: (number: number) => void;
}) {
  return (
    <div className="ask-source-tabs" role="group" aria-label="Records for this product">
      {records.map((item) => (
        <button
          key={item.number}
          type="button"
          aria-pressed={item.number === selected}
          onClick={() => onSelect(item.number)}
        >
          <span>{item.number}</span>
          {isReview(item) ? "Review" : "Listing"}
        </button>
      ))}
    </div>
  );
}

/** The cited passage, labelled saved support or a suggestion, in context. */
function PassageBlock({ passage }: { passage: CitedPassage }) {
  return (
    <div className="ask-passage" data-saved={passage.saved ? "" : undefined}>
      <p className="ask-passage-label">{passage.saved ? SAVED_LABEL : SUGGESTED_LABEL}</p>
      <p className="ask-passage-note">{passage.saved ? SAVED_NOTE : SUGGESTED_NOTE}</p>
      <Context lines={passage.lines} focus={passage.focus} />
      {passage.unstated.length ? (
        <p className="ask-source-unstated">
          No line in this record states {passage.unstated.join(", ")}.
        </p>
      ) : null}
    </div>
  );
}

/** The whole record on request, with the passage still marked inside it. */
function WholeRecord({ passage, kind }: { passage: CitedPassage; kind: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="ask-record-toggle"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <BookOpen size={14} aria-hidden="true" />
        Read the whole {kind}
      </button>
      {open ? (
        <div
          className="ask-record-full"
          tabIndex={0}
          role="region"
          aria-label={`The whole ${kind}`}
        >
          {passage.lines.map((line, index) => (
            <p key={index}><PassageLineText line={line} /></p>
          ))}
        </div>
      ) : null}
    </>
  );
}

function LoadedPane({ turn, response, citation, ...props }: SourcePaneProps & {
  response: AgentResponse;
  citation: AgentCitation;
}) {
  const { number, placement } = props;
  const sectionRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  usePaneFocus(placement, props.openToken, sectionRef, headingRef, props.focusOnOpen ?? true);
  const read = useSavedSupport(response.agent_run_id);
  const quotes = read.status === "ready" ? read.quotesByNumber.get(number) : undefined;
  const answer = turn.streamed || response.answer;
  const passage = useMemo(() => citedPassage(citation, answer, quotes), [citation, answer, quotes]);
  const product = response.recommendations.find((item) => item.product_id === citation.product_id);
  const name = product ? pickName(product) : "Product record";
  const kind = isReview(citation) ? "review" : "listing";
  const records = response.citations.filter((item) => item.product_id === citation.product_id);
  const asked = requiredWattage(turn.question);
  // What-ifs and an opened record belong to one record; another record starts afresh.
  const recordKey = `${response.agent_run_id}:${number}`;
  useLayoutEffect(() => {
    // A saved quote can replace the initial suggestion after the pane opens.
    if (sectionRef.current) revealPassage(sectionRef.current, placement === "inline");
  }, [placement, recordKey, props.openToken, passage.saved]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // Escape closes the record first; the panel behind it stays open.
    event.stopPropagation();
    props.onClose();
  };
  return (
    <section
      ref={sectionRef}
      className="ask-source-pane"
      data-placement={placement}
      aria-label={`Source ${number}: ${kind}, ${name}`}
      onKeyDown={onKeyDown}
    >
      <PaneHead
        placement={placement}
        productId={citation.product_id}
        name={name}
        image={props.imageByProductId?.get(citation.product_id)}
        headingRef={headingRef}
        onClose={props.onClose}
      />
      <RecordTabs records={records} selected={number} onSelect={props.onSelect} />
      <RecordHead citation={citation} />
      <PassageBlock passage={passage} />
      {asked != null && chargingQuestion(turn.question) ? (
        <ChargingComparison
          key={`charging:${recordKey}`}
          asked={asked}
          citations={response.citations}
          product={product}
          review={isReview(citation)}
        />
      ) : null}
      <WholeRecord key={`record:${recordKey}`} passage={passage} kind={kind} />
      {props.builder ? (
        <p className="ask-mono ask-source-record">
          <a href={`/api/evidence/${citation.evidence_id}`} target="_blank" rel="noreferrer">
            evidence {citation.evidence_id} <ArrowUpRight size={11} aria-hidden="true" />
          </a>
          {` · revision ${citation.revision} · ${citation.evidence_type}`}
        </p>
      ) : null}
    </section>
  );
}

/**
 * One cited record of a turn's answer: which product, listing or review, the line the claim
 * rests on in context, a charging-power comparison when the question states a wattage, and the
 * whole record on request.
 *
 * The record is always the one the turn's own response cited under that number, so a citation
 * of an earlier turn opens that turn's record and never the latest turn's.
 */
export function SourcePane(props: SourcePaneProps) {
  const response = props.turn.response;
  const citation = response?.citations.find((item) => item.number === props.number);
  if (!response || !citation) return null;
  return <LoadedPane {...props} response={response} citation={citation} />;
}
