import { ArrowRight, Armchair, Headphones, Monitor, Sparkles, type LucideIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import { askMosaicPromptHref } from "../askMosaicEntry";
import { SourceSelectionContext, type SourceSelection } from "../components/ask-mosaic/sourceSelection";
import { SourcePane } from "../components/ask-mosaic/SourcePane";
import { StreamedAnswer } from "../components/ask-mosaic/StreamedAnswer";
import { shortenListingTitles } from "../components/ask-mosaic/emphasis";
import type { AskMosaicTurn } from "../components/ask-mosaic/types";
import { useWideScreen } from "../components/ask-mosaic/useWideScreen";
import { PlaygroundViewSwitch } from "../components/playground/PlaygroundViewSwitch";
import { coreMosaicLabs, setupProducts, type SetupItem } from "../labMissions";
import { productImageMap } from "../media";
import { LAB_SOURCES_PATH } from "../navigation";
import { labFollowUp } from "../playgroundViews";
import type { AgentResponse, SavedAnswerRun, SavedAnswersResponse } from "../types";
import { useSavedAnswers } from "../useSavedAnswers";
import "../ask-mosaic.css";
import "../playground-views.css";
import "../lab-sources.css";

const ITEMS: { key: SetupItem; label: string; Icon: LucideIcon }[] = [
  { key: "headphones", label: "Headphones", Icon: Headphones },
  { key: "monitor", label: "Monitor", Icon: Monitor },
  { key: "chair", label: "Chair", Icon: Armchair },
];

const setupRequest = coreMosaicLabs.find((mission) => mission.stage === "reason")?.query;

/** A saved run in the shape Ask Mosaic's record pane reads; nothing in it is generated. */
function savedTurn(run: SavedAnswerRun): AskMosaicTurn {
  const response: AgentResponse = {
    agent_run_id: run.agent_run_id,
    question: run.question,
    answer: run.answer,
    plan: [],
    recommendations: run.products,
    citations: run.citations,
    trace: [],
  };
  return {
    id: 1,
    question: run.question,
    response,
    completed: true,
    partial: null,
    streamed: "",
    stage: "answer",
    stageStartedAt: 0,
    executionPath: "full_retrieval",
    stageDetail: "",
    error: "",
    cancelled: false,
    loading: false,
    startedAt: 0,
  };
}

function runFor(answers: SavedAnswersResponse, productId: number): SavedAnswerRun | null {
  const choice = answers.products.find((item) => item.product_id === productId);
  return answers.runs.find((run) => run.agent_run_id === choice?.agent_run_id) ?? null;
}

/** The item the address names, else the first, in workshop order, that has a saved answer. */
function chosenItem(
  requested: string | null,
  answers: SavedAnswersResponse | null,
  ids: Record<SetupItem, number>,
): SetupItem | null {
  const named = ITEMS.find((item) => item.key === requested);
  if (named) return named.key;
  if (!answers) return null;
  return ITEMS.find((item) => runFor(answers, ids[item.key]))?.key ?? ITEMS[0].key;
}

function ProductSwitch({ selected }: { selected: SetupItem | null }) {
  return (
    <div className="pg-views" role="group" aria-label="Product">
      {ITEMS.map(({ key, label, Icon }) => (
        <Link
          key={key}
          href={`${LAB_SOURCES_PATH}?product=${key}`}
          replace
          aria-current={key === selected ? "true" : undefined}
        >
          <Icon size={17} aria-hidden="true" />
          {label}
        </Link>
      ))}
    </div>
  );
}

function AskActions({ setup, followUp }: { setup: boolean; followUp: boolean }) {
  const check = followUp ? labFollowUp() : null;
  return (
    <p className="ls-actions">
      {setup && setupRequest ? (
        <Link className="ls-action" href={askMosaicPromptHref(setupRequest)}>
          Ask Alex’s setup request in Ask Mosaic
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      ) : null}
      {check ? (
        <Link className="ls-action" href={askMosaicPromptHref(check.query)}>
          Check the {check.requirement.split(" ")[0]} follow-up
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      ) : null}
    </p>
  );
}

function Notice({ children, retry }: { children: string; retry?: () => void }) {
  return (
    <div className="ls-notice" role="status">
      <p>{children}</p>
      {retry ? <button type="button" className="ls-retry" onClick={retry}>Try again</button> : null}
    </div>
  );
}

/** The first record that names the product: its listing before its reviews. */
function firstRecord(run: SavedAnswerRun, productId: number): number | null {
  const numbers = run.citations.filter((item) => item.product_id === productId).map((item) => item.number);
  return numbers.length ? Math.min(...numbers) : null;
}

function SavedAnswer({ run, productId, item, wide }: {
  run: SavedAnswerRun;
  productId: number;
  item: SetupItem;
  wide: boolean;
}) {
  const turn = useMemo(() => savedTurn(run), [run]);
  const images = useMemo(() => productImageMap(run.products), [run.products]);
  const fallback = firstRecord(run, productId);
  const recordKey = `${run.agent_run_id}:${item}`;
  const [pick, setPick] = useState<{ key: string; number: number | null; token: number } | null>(null);
  const answerRef = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const openings = useRef(0);
  const own = pick?.key === recordKey ? pick : null;
  const number = own ? own.number : fallback;
  const answerId = `lab-sources-${run.agent_run_id}`;

  const selection: SourceSelection = {
    selected: number,
    open: (opened, from) => {
      trigger.current = from;
      openings.current += 1;
      setPick({ key: recordKey, number: opened, token: openings.current });
    },
  };

  /** Back to the sentence that cited the record: its own chip, else the one that was pressed. */
  const close = () => {
    const closing = number;
    setPick({ key: recordKey, number: null, token: openings.current });
    const chip = closing == null ? null : answerRef.current?.querySelector<HTMLElement>(
      `a.ask-answer-cite[href="#${answerId}-source-${closing}"]`,
    );
    const target = chip ?? trigger.current;
    if (target?.isConnected) target.focus();
  };

  const pane = number == null ? null : (
    <SourcePane
      turn={turn}
      number={number}
      openToken={own?.token ?? 0}
      focusOnOpen={own !== null && own.number !== null}
      placement={wide ? "beside" : "inline"}
      imageByProductId={images}
      builder={false}
      onSelect={(next) => setPick({ key: recordKey, number: next, token: own?.token ?? 0 })}
      onClose={close}
    />
  );
  return (
    <>
      <div className="ls-thread">
        <div className="ls-question">
          <img src="/assets/images/mosaic/alex-shopper-v1.jpg" alt="Alex" width={42} height={42} />
          <p>{run.question}</p>
        </div>
        <div className="ls-answer-head">
          <h2><Sparkles size={18} aria-hidden="true" />Ask Mosaic</h2>
          <span>Recorded answer</span>
        </div>
        <SourceSelectionContext.Provider value={selection}>
          <div ref={answerRef}>
            <StreamedAnswer
              text={shortenListingTitles(run.answer, run.products)}
              chunks={[]}
              citations={run.citations}
              answerId={answerId}
              className="ask-prose ls-answer"
            />
          </div>
        </SourceSelectionContext.Provider>
        {item === "monitor" ? <AskActions setup={false} followUp /> : null}
        {wide ? null : <div className="ls-record">{pane}</div>}
      </div>
      {wide ? (
        <div className="ls-record">
          {pane ?? <p className="ls-record-empty">Select a numbered source to read its record.</p>}
        </div>
      ) : null}
    </>
  );
}

/**
 * Lab 3's "What do the sources say?": the newest saved Ask Mosaic answer from this browser
 * that cites each of Alex's three products, with the records its numbers name beside it.
 * It reads saved answers only. It never asks a model, writes an answer or grades the lab.
 */
export function LabSourcesPage() {
  const search = useSearch();
  const requested = new URLSearchParams(search).get("product");
  const { read, retry } = useSavedAnswers();
  const wide = useWideScreen();
  const ids = useMemo(() => setupProducts(), []);
  const answers = read.status === "ready" ? read.answers : null;
  const item = chosenItem(requested, answers, ids);
  const run = answers && item ? runFor(answers, ids[item]) : null;
  return (
    <div className="page lab-sources" data-layout={wide ? "wide" : "stacked"}>
      <header className="ls-head">
        <div>
          <p className="ls-eyebrow">Lab 3 · Reason</p>
          <h1>What do the sources say?</h1>
        </div>
        <div className="ls-switches">
          <PlaygroundViewSwitch current="reason" />
          <ProductSwitch selected={item} />
        </div>
      </header>
      <div className={wide ? "ls-grid" : "ls-grid ls-stacked"}>
        {read.status === "loading" ? <Notice>Reading your saved answers…</Notice> : null}
        {read.status === "failed" ? (
          <Notice retry={retry}>
            Your saved answers could not be read, so none are shown. Nothing was changed.
          </Notice>
        ) : null}
        {answers && item && !run ? (
          <div className="ls-empty">
            <h2>No saved answer cites this product yet</h2>
            <p>
              This page shows answers Ask Mosaic has already given in this browser.
              Ask Alex’s setup request there and its answer will appear here.
            </p>
            <AskActions setup followUp={item === "monitor"} />
          </div>
        ) : null}
        {run && item ? <SavedAnswer key={`${run.agent_run_id}:${item}`} run={run} productId={ids[item]} item={item} wide={wide} /> : null}
      </div>
      <footer className="ls-foot">
        <p>Saved records · Amazon Reviews 2023</p>
        <Link href="/catalog#alex-profile">
          Back to the room
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </footer>
    </div>
  );
}
