import { X } from "lucide-react";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { armLabel } from "../../retrievalLanguage";
import { compareRows, type Calculation, type RerankNote } from "../../rankShift";
import { productImage } from "../../media";
import { lockBodyScroll } from "../../scrollLock";
import type { ProductSummary } from "../../types";
import { pickName } from "../ask-mosaic/comparison";

const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

interface ModalProps {
  title: string;
  titleId: string;
  /** Where focus goes back to when the dialog closes. */
  returnFocusTo: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}

/** A modal over the page: focus moves in and stays in, Escape and the close button leave. */
function Modal({ title, titleId, returnFocusTo, onClose, children }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const unlock = lockBodyScroll();
    const returnTo = returnFocusTo.current;
    dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      unlock();
      returnTo?.focus();
    };
  }, [returnFocusTo]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeRef.current();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;
    const stops = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = stops[0];
    const last = stops[stops.length - 1];
    // A click on the dialog's text leaves focus on the dialog itself, outside both ends.
    const onDialog = document.activeElement === dialogRef.current;
    if (event.shiftKey && (onDialog || document.activeElement === first)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (onDialog || document.activeElement === last)) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className="rs-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="rs-dialog"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
      >
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="rs-close" aria-label="Close" onClick={onClose}>
            <X size={18} aria-hidden />
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function rerankSentence(name: string, note: RerankNote): string {
  if (note.kind === "off")
    return "Reranking did not run for this search, so there is no reranker score.";
  if (note.kind === "missing") return `The reranker's score for ${name} was not saved.`;
  return (
    "The reranker then compares each listing with the request. Its separate relevance score for "
    + `${name} was ${note.text}. The scores use different scales.`
  );
}

interface CalculationProps {
  name: string;
  combined: number;
  pool: number;
  k: number | null;
  calc: Calculation;
  returnFocusTo: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/** The saved fusion record for one product, beside the formula over the run's own k. */
export function CalculationDialog({
  name,
  combined,
  pool,
  k,
  calc,
  returnFocusTo,
  onClose,
}: CalculationProps) {
  return (
    <Modal
      title="How the positions combine"
      titleId="rs-calc-title"
      returnFocusTo={returnFocusTo}
      onClose={onClose}
    >
      <p>
        <b>{name}</b> ranked #{combined} in the combined list of {pool}.
      </p>
      <p>
        Reciprocal rank fusion (RRF) adds a contribution for each search that found the product.
        Earlier positions contribute more. A search that did not find it adds nothing. Compare each
        formula with the value Aurora saved.
      </p>
      <ul className="rs-calc" aria-label="Contribution of each search">
        {calc.lines.map((line) => (
          <li key={line.source}>
            <span className="rs-calc-name">
              {armLabel[line.source]} <b>#{line.rank}</b>
            </span>
            <code>{line.formula ?? "Run's k not saved"}</code>
            <span className="rs-calc-saved">
              Saved {line.saved ? <b>{line.saved}</b> : "not saved"}
            </span>
          </li>
        ))}
        <li className="rs-calc-total">
          <span className="rs-calc-name">Total</span>
          <span className="rs-calc-saved">
            Saved {calc.total ? <b>{calc.total}</b> : "not saved"}
          </span>
        </li>
      </ul>
      <p className="rs-note">
        {k === null ? "The run's k was not saved. " : `The run’s k is ${k}. `}
        {rerankSentence(name, calc.rerank)}
      </p>
    </Modal>
  );
}

const STATUS_WORDS = { met: "Meets", not_met: "Does not meet", not_stated: "" } as const;

function joinWords(items: string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

interface CompareProps {
  query: string;
  products: [ProductSummary, ProductSummary];
  positions: [string, string];
  returnFocusTo: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/** Two listings against the requirements the request itself states. */
export function CompareDialog({
  query,
  products,
  positions,
  returnFocusTo,
  onClose,
}: CompareProps) {
  const { requirements, rows } = compareRows(query, products);
  return (
    <Modal
      title="Which one fits the request?"
      titleId="rs-compare-title"
      returnFocusTo={returnFocusTo}
      onClose={onClose}
    >
      <p>Check the listings against the request for {joinWords(requirements)}.</p>
      <div className="rs-compare">
        {products.map((product, index) => (
          <section key={product.product_id} className="rs-card" aria-label={pickName(product)}>
            <img src={productImage(product)} alt="" />
            <h3>{pickName(product)}</h3>
            <dl>
              <div>
                <dt>Position</dt>
                <dd>{positions[index]}</dd>
              </div>
              {rows.map((row) => {
                const cell = row.cells[index];
                return (
                  <div key={row.key}>
                    <dt>{row.label}</dt>
                    <dd data-status={cell.status}>
                      {cell.text}
                      {STATUS_WORDS[cell.status] ? (
                        <span className="rs-status"> · {STATUS_WORDS[cell.status]}</span>
                      ) : null}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
}
