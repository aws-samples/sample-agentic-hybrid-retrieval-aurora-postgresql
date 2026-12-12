// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { CommerceProvider } from "../commerce";
import type { AgentResponse, SavedSupportResponse } from "../types";
import { AskMosaic } from "./AskMosaic";
import {
  chair,
  citation,
  followUpResponse,
  settledTurn,
} from "./ask-mosaic/sourcePaneFixtures";
import type { AskMosaicTurn } from "./ask-mosaic/types";

const NEVER = new Promise<SavedSupportResponse>(() => {});

beforeEach(() => {
  window.localStorage.setItem("mosaic-ask-builder-view", "off");
  vi.spyOn(api, "savedSupport").mockReturnValue(NEVER);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
});

function wideScreen(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide && query.includes("min-width: 900px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

const chairResponse = (): AgentResponse => ({
  agent_run_id: "run-chair",
  question: "Which chair keeps me comfortable on long days?",
  answer: "The Steelcase Gesture lists adjustable lumbar support and fully adjustable arms [1].",
  plan: [],
  recommendations: [chair],
  citations: [
    citation(1, "", {
      product_id: chair.product_id,
      quote: "Title: Steelcase Gesture Office Chair\n\nDescription:\nAdjustable lumbar support and fully adjustable arms for long days.",
    }),
  ],
  trace: [],
});

function conversation(): AskMosaicTurn[] {
  return [settledTurn(chairResponse(), 1), settledTurn(followUpResponse(), 2)];
}

function renderAsk(turns = conversation(), overrides: Partial<Parameters<typeof AskMosaic>[0]> = {}) {
  const props = {
    open: true,
    seedQuery: "",
    contextFilters: [],
    turns,
    pending: false,
    suggestions: [],
    imageByProductId: new Map<number, string>(),
    highlightedProductId: null,
    onClose: vi.fn(),
    onClear: vi.fn(),
    onStop: vi.fn(),
    onRun: vi.fn(),
    onHighlight: vi.fn(),
    onSelectProduct: vi.fn(),
    ...overrides,
  };
  const view = render(
    <CommerceProvider>
      <AskMosaic {...props} />
    </CommerceProvider>,
  );
  return { props, ...view };
}

const latestTurn = () => [...document.querySelectorAll<HTMLElement>("article.ask-mosaic-turn")].at(-1)!;
const chip = (turn: HTMLElement, number: number) =>
  turn.querySelector<HTMLAnchorElement>(`.ask-prose a.ask-answer-cite[aria-label="Source ${number}"]`)!;

describe("a citation opens its record", () => {
  it("inline on a narrow screen, in the turn that cited it", () => {
    wideScreen(false);
    renderAsk();

    fireEvent.click(chip(latestTurn(), 1));

    const pane = within(latestTurn()).getByRole("region", { name: /Source 1: listing, ViewSonic/ });
    expect(pane.getAttribute("data-placement")).toBe("inline");
    expect(document.activeElement).toBe(within(pane).getByRole("heading", { name: /ViewSonic/ }));
    expect(document.querySelector(".ask-mosaic-sidecar")?.hasAttribute("data-source")).toBe(false);
  });

  it("keeps the answer's own numbering, and the review is the answer's second source", () => {
    wideScreen(false);
    renderAsk();

    fireEvent.click(chip(latestTurn(), 2));

    const pane = within(latestTurn()).getByRole("region", { name: /Source 2: review/ });
    expect(within(pane).getByText("Review", { selector: ".ask-pill" })).toBeTruthy();
    expect(within(pane).getByText(/pass battery charging to my laptop/)).toBeTruthy();
  });

  it("opens an earlier turn's record, never the latest turn's, for the same number", () => {
    wideScreen(false);
    renderAsk();
    fireEvent.click(screen.getByRole("button", { name: /Previous messages/ }));
    const earlier = document.querySelector<HTMLElement>("#ask-mosaic-prior article.ask-mosaic-turn")!;

    fireEvent.click(chip(earlier, 1));

    const pane = within(earlier).getByRole("region", { name: /Source 1: listing, Steelcase/ });
    expect(within(pane).getByText(/Adjustable lumbar support/)).toBeTruthy();
    expect(within(latestTurn()).queryByRole("region", { name: /Source 1/ })).toBeNull();
    expect(document.querySelectorAll(".ask-source-pane")).toHaveLength(1);
    expect(pane.textContent).not.toContain("DITCH THE DOCK");
  });

  it("beside the answer on a wide screen, leaving the answer in place", () => {
    wideScreen(true);
    renderAsk();
    const prose = chip(latestTurn(), 1).closest(".ask-prose") as HTMLElement;
    const before = prose.textContent;

    fireEvent.click(chip(latestTurn(), 1));

    const sidecar = document.querySelector(".ask-mosaic-sidecar") as HTMLElement;
    const pane = within(sidecar).getByRole("region", { name: /Source 1: listing, ViewSonic/ });
    expect(pane.getAttribute("data-placement")).toBe("beside");
    expect(sidecar.getAttribute("data-source")).toBe("beside");
    expect(latestTurn().contains(pane)).toBe(false);
    expect(prose.isConnected).toBe(true);
    expect(prose.textContent).toBe(before);
  });

  it("opens the record from the source list too, which stays in the turn", () => {
    wideScreen(false);
    renderAsk();
    const sources = within(latestTurn()).getByRole("region", { name: "Sources" });
    const [listing] = within(sources).getAllByRole("listitem");

    fireEvent.click(within(listing).getByRole("button", { name: "Open source 1 beside the answer" }));

    expect(within(latestTurn()).getByRole("region", { name: /Source 1: listing/ })).toBeTruthy();
    expect(within(latestTurn()).getByRole("region", { name: "Sources" })).toBeTruthy();
  });

  it("switches records from the pane's tabs without a second opening", () => {
    wideScreen(true);
    renderAsk();
    fireEvent.click(chip(latestTurn(), 1));

    fireEvent.click(screen.getByRole("button", { name: /2Review|Review/ }));

    expect(screen.getByRole("region", { name: /Source 2: review/ })).toBeTruthy();
  });
});

describe("the way back to the citing sentence", () => {
  it("returns focus to the chip on a narrow screen", () => {
    wideScreen(false);
    renderAsk();
    fireEvent.click(chip(latestTurn(), 1));

    fireEvent.click(screen.getByRole("button", { name: "Back to the sentence" }));

    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
    expect(document.activeElement).toBe(chip(latestTurn(), 1));
  });

  it("returns focus to the chip from the wide pane, by button and by Escape", () => {
    wideScreen(true);
    const { props } = renderAsk();
    fireEvent.click(chip(latestTurn(), 1));
    const heading = () => within(screen.getByRole("region", { name: /Source \d/ })).getByRole("heading");
    expect(document.activeElement).toBe(heading());

    fireEvent.click(screen.getByRole("button", { name: "Close source" }));
    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
    expect(document.activeElement).toBe(chip(latestTurn(), 1));

    fireEvent.click(chip(latestTurn(), 2));
    fireEvent.keyDown(heading(), { key: "Escape" });
    expect(screen.queryByRole("region", { name: /Source 2/ })).toBeNull();
    expect(document.activeElement).toBe(chip(latestTurn(), 2));
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("closes the panel on Escape once no record is open", () => {
    wideScreen(true);
    const { props } = renderAsk();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("lets Tab and Enter reach the chip, the pane and its toggle", () => {
    wideScreen(true);
    renderAsk();
    const target = chip(latestTurn(), 1);

    expect(target.tagName).toBe("A");
    expect(target.tabIndex).not.toBe(-1);
    fireEvent.click(target);
    const toggle = screen.getByRole("button", { name: "Read the whole listing" });
    expect(toggle.tagName).toBe("BUTTON");
    expect(screen.getByRole("button", { name: "Close source" }).tagName).toBe("BUTTON");
  });
});

describe("the local requirement switch beside the answer", () => {
  it("changes the comparison only: the saved answer, the API and the agent stay untouched", () => {
    wideScreen(true);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { props } = renderAsk();
    fireEvent.click(chip(latestTurn(), 1));
    const prose = latestTurn().querySelector(".ask-prose") as HTMLElement;
    const answer = prose.innerHTML;
    const reads = vi.mocked(api.savedSupport).mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "90W" }));

    expect(screen.getByText(/Local check for 90W\. The saved answer is unchanged\./)).toBeTruthy();
    expect(prose.innerHTML).toBe(answer);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(api.savedSupport).mock.calls.length).toBe(reads);
    expect(props.onRun).not.toHaveBeenCalled();
    expect(props.onClear).not.toHaveBeenCalled();
  });
});

describe("what stays working with a record open", () => {
  it("keeps the composer, New conversation and the tool-call switch", () => {
    wideScreen(true);
    const { props } = renderAsk();
    fireEvent.click(chip(latestTurn(), 1));

    const field = screen.getByLabelText("Ask Mosaic request");
    fireEvent.change(field, { target: { value: "Compare the top two" } });
    fireEvent.submit(field.closest("form")!);
    expect(props.onRun).toHaveBeenCalledWith("Compare the top two");

    const toggle = screen.getByRole("switch", { name: "Show tool calls" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(props.onClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
  });

  it("does not bring a record back when the panel is closed and opened again", () => {
    wideScreen(true);
    const { rerender, props } = renderAsk();
    fireEvent.click(chip(latestTurn(), 1));
    expect(screen.getByRole("region", { name: /Source 1/ })).toBeTruthy();
    const panel = (open: boolean) => (
      <CommerceProvider>
        <AskMosaic {...props} open={open} />
      </CommerceProvider>
    );

    rerender(panel(false));
    rerender(panel(true));

    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
    expect(document.querySelector(".ask-mosaic-sidecar")?.hasAttribute("data-source")).toBe(false);
  });

  it("closes the record when a new question starts its own turn", () => {
    wideScreen(true);
    const turns = conversation();
    const { rerender, props } = renderAsk(turns);
    fireEvent.click(chip(latestTurn(), 1));
    expect(screen.getByRole("region", { name: /Source 1/ })).toBeTruthy();

    rerender(
      <CommerceProvider>
        <AskMosaic {...props} turns={[...turns, settledTurn(chairResponse(), 3)]} />
      </CommerceProvider>,
    );

    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
  });

  it("gives a chip no record to open until the answer has its sources", () => {
    wideScreen(true);
    const response = followUpResponse();
    const stopped: AskMosaicTurn = { ...settledTurn(response), completed: false, cancelled: true, streamed: response.answer };
    renderAsk([stopped]);

    expect(fireEvent.click(chip(latestTurn(), 1))).toBe(false);
    expect(screen.queryByRole("region", { name: /Source 1/ })).toBeNull();
  });

  it("keeps the builder's evidence link in the pane", async () => {
    wideScreen(true);
    window.localStorage.setItem("mosaic-ask-builder-view", "on");
    renderAsk();
    fireEvent.click(chip(latestTurn(), 1));
    await act(async () => {});

    const pane = screen.getByRole("region", { name: /Source 1/ });
    expect(within(pane).getByRole("link", { name: /evidence 1001/ })).toBeTruthy();
  });
});
