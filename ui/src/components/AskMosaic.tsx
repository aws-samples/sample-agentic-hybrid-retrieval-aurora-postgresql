import { MemoryControl, type AskMosaicMemoryControl } from "./AskMosaicMemory";
import {
  ChevronDown,
  Eraser,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { lockBodyScroll } from "../scrollLock";
import type { workspaceRequests } from "../labMissions";
import type { SearchFilters } from "../types";
import { SearchComposer } from "./SearchComposer";
import { SourcePane } from "./ask-mosaic/SourcePane";
import { useBuilderView } from "./ask-mosaic/useBuilderView";
import { useWideScreen } from "./ask-mosaic/useWideScreen";
import { StarterCards } from "./ask-mosaic/StarterCards";
import { Turn } from "./ask-mosaic/Turn";
import type { AskMosaicTurn } from "./ask-mosaic/types";

export type { AskMosaicTurn } from "./ask-mosaic/types";

type WorkspaceRequest = ReturnType<typeof workspaceRequests>[number];

interface OpenSource {
  turnId: number;
  number: number;
  token: number;
}


interface AskMosaicProps {
  memory?: AskMosaicMemoryControl;
  open: boolean;
  /** What the composer starts with. The Shop query on a cold open. */
  seedQuery: string;
  /** Shop filters applied when the shopper types a question. */
  contextFilters: string[];
  /** A one-line fact about how the last request was sent, shown above the composer. */
  notice?: string;
  /** Oldest exchange first. */
  turns: AskMosaicTurn[];
  pending: boolean;
  suggestions: WorkspaceRequest[];
  /** Photographs the Shop grid assigned, so the rail agrees with the cards. */
  imageByProductId: Map<number, string>;
  highlightedProductId: number | null;
  onClose: () => void;
  /** Discards the conversation and leaves the panel open on the entry state. */
  onClear: () => void;
  /** Stops the turn in progress; the conversation and its partial results stay. */
  onStop: () => void;
  /** `replaceShopFilters` is set for a lab starter, which runs on its own filters. */
  onRun: (query: string, filters?: SearchFilters, replaceShopFilters?: boolean) => void;
  onHighlight: (productId: number | null) => void;
  onSelectProduct: (productId: number) => void;
}

/**
 * The sidecar shell: modal/complementary framing, focus management, scroll
 * following, and the composer. `Turn` and `StarterCards` supply the content;
 * this component owns nothing about how a turn renders.
 */
export function AskMosaic({
  memory,
  open,
  seedQuery,
  contextFilters,
  notice,
  turns,
  pending,
  suggestions,
  imageByProductId,
  highlightedProductId,
  onClose,
  onClear,
  onStop,
  onRun,
  onHighlight,
  onSelectProduct,
}: AskMosaicProps) {
  const [modal, setModal] = useState(
    () => window.matchMedia?.("(max-width: 1180px)").matches ?? false,
  );
  const [composerDraft, setComposerDraft] = useState({
    value: seedQuery,
    version: 0,
    focus: true,
  });
  const layerRef = useRef<HTMLDivElement | null>(null);
  const sidecarRef = useRef<HTMLElement | null>(null);
  const composerInput = useRef<HTMLInputElement>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  const followTailRef = useRef(true);
  /**
   * Mirrors `followTailRef` for rendering. The ref alone drives the actual
   * auto-follow decision inside `handleThreadScroll`/`followReveal` because a
   * ref update must not itself trigger a render on every scroll tick; this
   * state exists only to show or hide the "Jump to latest" control.
   */
  const [nearBottom, setNearBottom] = useState(true);
  /** Content has arrived below a reader who scrolled up; the control is for them alone. */
  const [unseen, setUnseen] = useState(false);
  const latest = turns.length ? turns[turns.length - 1] : null;
  const hasTurns = latest !== null;
  const canStartNew = hasTurns || Boolean(seedQuery) || contextFilters.length > 0;
  const [builder, setBuilder] = useBuilderView();
  const [showPrior, setShowPrior] = useState(false);
  const wide = useWideScreen();
  /** The record open beside the thread or under its answer; `token` is new per opening. */
  const [source, setSource] = useState<OpenSource | null>(null);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const openings = useRef(0);
  const openTurn = source ? turns.find((turn) => turn.id === source.turnId) ?? null : null;

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    setComposerDraft((current) => ({
      value: seedQuery,
      version: current.version + 1,
      // A search in Shop reseeds the composer; it must not pull the shopper out of Shop.
      focus: sidecarRef.current?.contains(document.activeElement) ?? true,
    }));
  }, [seedQuery]);

  useEffect(() => {
    // The next opening mounts a new composer, which takes focus.
    if (!open) setComposerDraft((current) => (current.focus ? current : { ...current, focus: true }));
  }, [open]);

  useEffect(() => {
    const preference = window.matchMedia?.("(max-width: 1180px)");
    if (!preference) return;
    const updateMode = () => setModal(preference.matches);
    updateMode();
    preference.addEventListener?.("change", updateMode);
    return () => preference.removeEventListener?.("change", updateMode);
  }, []);

  useEffect(() => {
    if (!open) return;
    previouslyFocused.current = (
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    );
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      const restoreTarget = previouslyFocused.current;
      if (restoreTarget?.isConnected) restoreTarget.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !modal) return;
    const unlockScroll = lockBodyScroll();
    const background = [
      ...Array.from(layerRef.current?.parentElement?.children ?? []).filter(
        (element) => element !== layerRef.current,
      ),
      ...Array.from(document.querySelectorAll(".site-header")),
    ] as HTMLElement[];
    const prior = background.map((element) => ({
      element,
      inert: element.hasAttribute("inert"),
      ariaHidden: element.getAttribute("aria-hidden"),
    }));
    for (const element of background) {
      element.setAttribute("inert", "");
      element.setAttribute("aria-hidden", "true");
    }
    const trapFocus = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const focusable = Array.from(
        sidecarRef.current?.querySelectorAll<HTMLElement>(
          [
            'button:not([disabled])',
            '[href]',
            'input:not([disabled])',
            'select:not([disabled])',
            'textarea:not([disabled])',
            '[tabindex]:not([tabindex="-1"])',
          ].join(", "),
        ) ?? [],
      ).filter((element) => !element.hasAttribute("hidden"));
      if (!focusable.length) {
        event.preventDefault();
        sidecarRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", trapFocus);
    const frame = window.requestAnimationFrame(() => {
      sidecarRef.current
        ?.querySelector<HTMLElement>('button[aria-label="Close Ask Mosaic"]')
        ?.focus();
    });
    return () => {
      unlockScroll();
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", trapFocus);
      for (const { element, inert, ariaHidden } of prior) {
        if (!inert) element.removeAttribute("inert");
        if (ariaHidden === null) element.removeAttribute("aria-hidden");
        else element.setAttribute("aria-hidden", ariaHidden);
      }
    };
  }, [modal, open]);

  /** Keep following only while the reader remains at the live edge. */
  const followReveal = useCallback(() => {
    const thread = threadRef.current;
    if (!thread) return;
    if (followTailRef.current) thread.scrollTop = thread.scrollHeight;
    else setUnseen(true);
  }, []);

  const handleThreadScroll = useCallback(() => {
    const thread = threadRef.current;
    if (!thread) return;
    const atBottom = (
      thread.scrollHeight - thread.scrollTop - thread.clientHeight
    ) <= 48;
    followTailRef.current = atBottom;
    setNearBottom(atBottom);
    if (atBottom) setUnseen(false);
  }, []);

  /**
   * Return to the live edge without taking keyboard focus. A reader who
   * scrolled up to read earlier text presses this deliberately; moving focus
   * would additionally jump the visible viewport on a narrow screen and
   * interrupt whatever they were doing with the keyboard.
   */
  const jumpToLatest = useCallback(() => {
    followTailRef.current = true;
    setNearBottom(true);
    setUnseen(false);
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, []);

  /**
   * A finished answer is read from its start. The thread follows the writing line
   * down while the answer arrives; its sources and steps then land below that line,
   * which used to leave the panel part-way through them. A reader who scrolled away
   * while the answer arrived keeps their place.
   */
  const showAnswerStart = useCallback(() => {
    const thread = threadRef.current;
    const turn = thread?.querySelector<HTMLElement>(":scope > .ask-mosaic-turn");
    if (!thread || !turn || !followTailRef.current) return;
    thread.scrollTop += turn.getBoundingClientRect().top - thread.getBoundingClientRect().top;
    followTailRef.current = false;
  }, []);

  /** A record belongs to the answer it was opened from; a new turn or a closed panel ends it. */
  useEffect(() => setSource(null), [latest?.id, open]);

  /** A newly opened conversation or a question the reader just sent owns focus. */
  useEffect(() => {
    if (!open) return;
    followTailRef.current = true;
    setNearBottom(true);
    // The starters read from their heading down, so an empty thread starts at the top.
    const frame = window.requestAnimationFrame(() => {
      const thread = threadRef.current;
      if (thread && !hasTurns) thread.scrollTop = 0;
      else followReveal();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, latest?.id, hasTurns, followReveal]);

  if (!open) return null;

  const editRequest = (question: string) => {
    setComposerDraft((current) => ({
      value: question,
      version: current.version + 1,
      focus: true,
    }));
    window.requestAnimationFrame(() => {
      const input = composerInput.current;
      input?.focus();
      input?.setSelectionRange(question.length, question.length);
    });
  };

  const openSource = (turnId: number, number: number, trigger: HTMLElement) => {
    sourceTrigger.current = trigger;
    openings.current += 1;
    setSource({ turnId, number, token: openings.current });
  };

  /** Back to the sentence that cited the record: its own chip, else the one that was pressed. */
  const closeSource = () => {
    const closing = source;
    setSource(null);
    const chip = closing
      ? sidecarRef.current?.querySelector<HTMLElement>(
        `.ask-prose a.ask-answer-cite[href="#ask-answer-${closing.turnId}-source-${closing.number}"]`,
      )
      : null;
    const target = chip ?? sourceTrigger.current;
    if (target?.isConnected) target.focus();
  };

  function startNewConversation() {
    onClear();
    setSource(null);
    setShowPrior(false);
    editRequest("");
  }

  const earlier = turns.slice(0, -1);
  const renderTurn = (turn: AskMosaicTurn, index: number) => (
    <Turn
      key={turn.id}
      turn={turn}
      isLatest={index === turns.length - 1}
      imageByProductId={imageByProductId}
      highlightedProductId={highlightedProductId}
      builder={builder}
      onRun={onRun}
      onEdit={editRequest}
      onHighlight={onHighlight}
      onSelectProduct={onSelectProduct}
      priorQuestions={turns.slice(0, index).map((before) => before.question)}
      previousBestPickId={
        turns.slice(0, index).reverse()
          .find((before) => before.response?.recommendations.length)
          ?.response?.recommendations[0].product_id ?? null
      }
      onStageProgress={index === turns.length - 1 ? followReveal : undefined}
      onRevealProgress={index === turns.length - 1 ? followReveal : undefined}
      onSettled={index === turns.length - 1 ? showAnswerStart : undefined}
      selectedSource={source?.turnId === turn.id ? source.number : null}
      sourceToken={source?.token}
      inlineSource={!wide}
      onOpenSource={openSource}
      onSelectSource={(number) => setSource((current) => current && { ...current, number })}
      onCloseSource={closeSource}
    />
  );

  return (
    <div className="ask-mosaic-layer" ref={layerRef}>
      <button
        className="ask-mosaic-backdrop"
        type="button"
        aria-label="Close Ask Mosaic"
        onClick={onClose}
      />
      <aside
        ref={sidecarRef}
        className="ask-mosaic-sidecar"
        role={modal ? "dialog" : "complementary"}
        aria-modal={modal ? "true" : undefined}
        aria-labelledby="ask-mosaic-title"
        data-source={wide && openTurn ? "beside" : undefined}
        tabIndex={-1}
      >
        <header className="ask-mosaic-header">
          <span className="ask-mosaic-mark" aria-hidden="true"><Sparkles size={16} /></span>
          <div className="ask-mosaic-heading">
            <h2 id="ask-mosaic-title">Ask Mosaic</h2>
            <p>Retrieval agent</p>
          </div>
          <button
            className="ask-switch"
            type="button"
            role="switch"
            aria-label="Show tool calls"
            title="Builder view: show the tool calls behind each answer"
            aria-checked={builder}
            onClick={() => setBuilder(!builder)}
          >
            <Wrench className="ask-switch-icon" size={14} aria-hidden="true" />
            <span className="ask-switch-label">Show tool calls</span>
            <span className="ask-switch-track" aria-hidden="true"><span className="ask-switch-knob" /></span>
          </button>
          <button
            className="ask-icon-button ask-mosaic-header-close"
            type="button"
            aria-label="Close Ask Mosaic"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="ask-mosaic-body-wrap">
          {/* Earlier turns fold away above the latest one; New conversation sits
              with the memory switch under the thread, so the thread gets this row
              back whenever there is nothing earlier to unfold. */}
          {earlier.length ? (
            <div className="ask-thread-bar">
              <button
                className="ask-prior-toggle"
                type="button"
                aria-expanded={showPrior}
                aria-controls="ask-mosaic-prior"
                onClick={() => setShowPrior((value) => !value)}
              >
                <ChevronDown size={14} aria-hidden="true" className="ask-fold-chevron" />
                Previous messages
                <span>{earlier.length}</span>
              </button>
            </div>
          ) : null}
          <div
            className="ask-mosaic-body"
            ref={threadRef}
            data-more-below={nearBottom ? undefined : ""}
            onScroll={handleThreadScroll}
          >
            {turns.length ? (
              <>
                {earlier.length && showPrior ? (
                  <div id="ask-mosaic-prior" className="ask-prior">
                    {earlier.map((turn, index) => renderTurn(turn, index))}
                  </div>
                ) : null}
                {renderTurn(turns[turns.length - 1], turns.length - 1)}
              </>
            ) : (
              <StarterCards
                suggestions={suggestions}
                onRun={(query, filters, replaceShopFilters) => {
                  editRequest("");
                  onRun(query, filters, replaceShopFilters);
                }}
              />
            )}
          </div>
        </div>

        {/* Pinned under the thread, where a conversation puts it. It used to sit
            above the answer, so the reply to a question appeared below the field
            that would replace it. */}
        <div className="ask-mosaic-composer">
          {/* Docked above the composer, never over the thread's text, and only
              for a reader who scrolled up while new content arrived below.
              Auto-follow already keeps the writing line in view for everyone
              else; this is the way back after reading something above it. */}
          {!nearBottom && unseen && turns.length ? (
            <button
              className="ask-mosaic-jump-latest"
              type="button"
              onClick={jumpToLatest}
            >
              <ChevronDown size={14} aria-hidden="true" />
              Jump to latest
            </button>
          ) : null}
          {memory || canStartNew ? (
            <div className="ask-mosaic-meta">
              {memory ? <MemoryControl memory={memory} pending={pending} /> : null}
              {canStartNew ? (
                <button className="ask-new-conversation" type="button" onClick={startNewConversation}>
                  <Eraser size={14} aria-hidden="true" />
                  New conversation
                </button>
              ) : null}
            </div>
          ) : null}
          {notice ? <p className="ask-mosaic-notice" role="status">{notice}</p> : null}
          {contextFilters.length ? (
            <div
              className="ask-mosaic-context"
              aria-label="Current search filters, passed to Ask Mosaic"
            >
              <span>Search filters</span>
              {contextFilters.map((filter) => <strong key={filter}>{filter}</strong>)}
            </div>
          ) : null}
          <SearchComposer
            key={composerDraft.version}
            compact
            autoFocus={!modal && composerDraft.focus}
            clearOnSubmit
            initialValue={composerDraft.value}
            inputLabel="Ask Mosaic request"
            inputRef={composerInput}
            pending={pending}
            submitIcon={<Send size={18} aria-hidden="true" />}
            submitLabel="Send request"
            onStop={onStop}
            placeholder={turns.length ? "Ask a follow-up" : "What are you shopping for?"}
            onSubmit={onRun}
          />
          {turns.length ? (
            <p className="ask-mosaic-disclaimer">
              Historical listing prices and stock come from the catalog snapshot, not the current listing.
            </p>
          ) : null}
        </div>

        {wide && openTurn && source ? (
          <SourcePane
            turn={openTurn}
            number={source.number}
            openToken={source.token}
            placement="beside"
            imageByProductId={imageByProductId}
            builder={builder}
            onSelect={(number) => setSource((current) => current && { ...current, number })}
            onClose={closeSource}
          />
        ) : null}
      </aside>
    </div>
  );
}
