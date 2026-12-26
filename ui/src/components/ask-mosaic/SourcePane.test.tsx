// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import type { SavedSupportResponse } from "../../types";
import { SourcePane } from "./SourcePane";
import {
  citation,
  followUpResponse,
  settledTurn,
  unstatedMonitor,
  viewsonic,
} from "./sourcePaneFixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NEVER = new Promise<SavedSupportResponse>(() => {});
const saved = (quotes: string[]): SavedSupportResponse => ({
  agent_run_id: "run-follow-up",
  citations: [{ number: 1, quotes }],
});

beforeEach(() => {
  vi.spyOn(api, "savedSupport").mockReturnValue(NEVER);
});

function pane(overrides: Partial<Parameters<typeof SourcePane>[0]> = {}, response = followUpResponse()) {
  const props = {
    turn: settledTurn(response),
    number: 1,
    openToken: 1,
    placement: "beside" as const,
    builder: false,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<SourcePane {...props} />) };
}

describe("the source pane's record", () => {
  it("names the product and marks the record as a listing", () => {
    pane();

    const region = screen.getByRole("region", { name: /Source 1/ });
    expect(within(region).getByRole("heading", { name: /ViewSonic VG2756-4K/ })).toBeTruthy();
    expect(within(region).getByText("Product 1551237")).toBeTruthy();
    expect(within(region).getByText("Listing", { selector: ".ask-pill" })).toBeTruthy();
    expect(within(region).queryByText("Review", { selector: ".ask-pill" })).toBeNull();
  });

  it("marks a review as a review, with its stars and no listing label", () => {
    pane({ number: 2 });

    expect(screen.getByText("Review", { selector: ".ask-pill" })).toBeTruthy();
    expect(screen.getByLabelText("Rated 5.0 out of 5")).toBeTruthy();
    expect(screen.queryByText("Listing", { selector: ".ask-pill" })).toBeNull();
  });

  it("shows the cited line in context with the cited figure marked", () => {
    pane();

    const quote = document.querySelector(".ask-passage-text") as HTMLElement;
    expect(within(quote).getByText("90W", { selector: "mark" })).toBeTruthy();
    expect(quote.textContent).toContain("DITCH THE DOCK: Ethernet RJ45 and USB-C connectivity");
    expect(quote.textContent).toContain("ERGONOMIC STAND");
    expect(quote.textContent).not.toContain("Flicker-Free");
  });

  it("opens the full record only on request, and keeps the passage marked inside it", () => {
    pane();
    const toggle = screen.getByRole("button", { name: "Read the whole listing" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("Flicker-Free technology");

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const full = document.querySelector(".ask-record-full") as HTMLElement;
    expect(full.textContent).toContain("Flicker-Free technology and Blue Light Filter");
    expect(full.textContent).not.toMatch(/Title:|Categories:|Description:/);
    expect(full.querySelector(".ask-passage-mark")?.textContent).toContain("DITCH THE DOCK");

    fireEvent.click(toggle);
    expect(document.querySelector(".ask-record-full")).toBeNull();
  });

  it("says so in the button when the record is a review", () => {
    pane({ number: 2 });

    expect(screen.getByRole("button", { name: "Read the whole review" })).toBeTruthy();
  });

  it("switches between the product's own records without leaving the pane", () => {
    const { props } = pane();
    const group = screen.getByRole("group", { name: "Records for this product" });

    expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "1Listing",
      "2Review",
    ]);
    expect(within(group).getByRole("button", { name: /Listing/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(group).getByRole("button", { name: /Review/ }));
    expect(props.onSelect).toHaveBeenCalledWith(2);
  });

  it("offers only the records of the selected product", () => {
    const response = followUpResponse({
      recommendations: [viewsonic],
      citations: [
        citation(1, "viewsonic_listing"),
        citation(2, "viewsonic_review"),
        citation(3, "viewsonic_review", { product_id: 4410 }),
      ],
    });
    pane({}, response);

    expect(within(screen.getByRole("group", { name: "Records for this product" })).getAllByRole("button")).toHaveLength(2);
  });

  it("shows nothing when the number is not a citation of this turn", () => {
    const { container } = pane({ number: 9 });

    expect(container.querySelector(".ask-source-pane")).toBeNull();
  });

  it("gives the builder the record's id, revision and type", () => {
    pane({ builder: true });

    const link = screen.getByRole("link", { name: /evidence 1001/ });
    expect(link.getAttribute("href")).toBe("/api/evidence/1001");
    expect(screen.getByText(/revision fdb89c37 · product_spec/)).toBeTruthy();
  });
});

describe("saved support versus a suggested line", () => {
  it("labels the passage a suggestion while the saved quotes are pending", () => {
    pane();

    expect(screen.getByText("Suggested line to inspect")).toBeTruthy();
    expect(screen.getByText(/Picked by shared figures and words, not by the answer check/)).toBeTruthy();
    expect(screen.queryByText("The answer check's saved supporting passage")).toBeNull();
  });

  it("keeps the suggestion when the read fails", async () => {
    vi.spyOn(api, "savedSupport").mockRejectedValue(new Error("offline"));
    pane();

    await waitFor(() => expect(api.savedSupport).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByText("Suggested line to inspect")).toBeTruthy();
    expect(screen.queryByText("The answer check's saved supporting passage")).toBeNull();
  });

  it("asks for the saved quotes of this turn's run, once", async () => {
    const read = vi.spyOn(api, "savedSupport").mockResolvedValue(saved(["90W charging over one cable"]));
    const { props } = pane();
    await screen.findByText("The answer check's saved supporting passage");

    fireEvent.click(screen.getByRole("button", { name: /Review/ }));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("run-follow-up");
    expect(props.onSelect).toHaveBeenCalledWith(2);
  });

  it("marks the saved quote, with its note, once the read returns one it can place", async () => {
    vi.spyOn(api, "savedSupport").mockResolvedValue(saved(["90W charging over one cable"]));
    pane();

    expect(await screen.findByText("The answer check's saved supporting passage")).toBeTruthy();
    expect(screen.getByText("The answer check saved this quote for the claim. Other lines may support it too.")).toBeTruthy();
    expect(screen.queryByText("Suggested line to inspect")).toBeNull();
    const marked = document.querySelector(".ask-passage-text .ask-passage-mark") as HTMLElement;
    expect(marked.textContent).toBe("90W charging over one cable");
  });

  it("stays a suggestion when the saved quote is not in the record", async () => {
    vi.spyOn(api, "savedSupport").mockResolvedValue(saved(["a sentence the record never says"]));
    pane();

    await act(async () => {});
    expect(screen.getByText("Suggested line to inspect")).toBeTruthy();
    expect(screen.queryByText("The answer check's saved supporting passage")).toBeNull();
  });

  it("stays a suggestion for a citation the check saved nothing for", async () => {
    vi.spyOn(api, "savedSupport").mockResolvedValue(saved(["90W charging over one cable"]));
    pane({ number: 2 });

    await act(async () => {});
    expect(screen.getByText("Suggested line to inspect")).toBeTruthy();
  });
});

describe("the charging comparison", () => {
  it("sets the listed 90W against the required 100W and counts the shortfall", () => {
    pane();

    const block = screen.getByRole("group", { name: "Charging power" });
    expect(within(block).getByText("Listed").nextElementSibling?.textContent).toBe("90W");
    expect(within(block).getByText("Required").nextElementSibling?.textContent).toBe("100W");
    expect(within(block).getByText("10W short")).toBeTruthy();
    expect(screen.getByText(/The records do not show it meeting 100W/)).toBeTruthy();
  });

  it("is the same comparison from the review's tab, because a review cannot change it", () => {
    pane({ number: 2 });

    const block = screen.getByRole("group", { name: "Charging power" });
    expect(within(block).getByText("Listed").nextElementSibling?.textContent).toBe("90W");
    expect(screen.getByText(/A review cannot establish a listed wattage/)).toBeTruthy();
  });

  it("shows Unknown, not a guess, when no listing states a charging wattage", () => {
    const response = followUpResponse({
      recommendations: [unstatedMonitor],
      citations: [
        citation(1, "title_only_figure"),
        citation(2, "viewsonic_review", {
          quote: "I charge my laptop at 100W over the USB-C cable and it works.",
        }),
      ],
    });
    pane({}, response);

    const block = screen.getByRole("group", { name: "Charging power" });
    expect(within(block).getByText("Listed").nextElementSibling?.textContent).toBe("Unknown");
    expect(screen.getByText(/so the records do not establish it/)).toBeTruthy();
    expect(screen.queryByText(/\bshort\b|headroom|Meets/)).toBeNull();
  });

  it("shows no comparison when the question states no wattage", () => {
    const response = followUpResponse({ question: "Is this monitor good for coding?" });
    pane({ turn: settledTurn(response) }, response);

    expect(screen.queryByRole("group", { name: "Charging power" })).toBeNull();
  });

  it("takes the listed figure from the product's typed listing spec", () => {
    const response = followUpResponse({
      question: "I need 65W charging for my laptop.",
    });
    pane({ turn: settledTurn(response) }, response);

    const block = screen.getByRole("group", { name: "Charging power" });
    expect(within(block).getByText("Listed").nextElementSibling?.textContent).toBe("90W");
    expect(within(block).getByText("Required").nextElementSibling?.textContent).toBe("65W");
    expect(within(block).getByText("25W headroom")).toBeTruthy();
  });
});

describe("the local requirement switch", () => {
  it("re-checks the comparison locally and says so, leaving the saved answer alone", () => {
    pane();
    const switcher = screen.getByRole("group", { name: "Required charging power" });
    expect(within(switcher).getAllByRole("button").map((button) => button.textContent)).toEqual(["90W", "100W"]);
    expect(within(switcher).getByRole("button", { name: "100W" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(switcher).getByRole("button", { name: "90W" }));

    const block = screen.getByRole("group", { name: "Charging power" });
    expect(within(block).getByText("Required").nextElementSibling?.textContent).toBe("90W");
    expect(within(block).getByText("Meets")).toBeTruthy();
    expect(screen.getByText(/Local check for 90W\. The saved answer is unchanged\./)).toBeTruthy();
    expect(within(switcher).getByRole("button", { name: "90W" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("makes no request and asks no question when it is pressed", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { props } = pane();
    const calls = vi.mocked(api.savedSupport).mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "90W" }));
    fireEvent.click(screen.getByRole("button", { name: "100W" }));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(api.savedSupport).mock.calls.length).toBe(calls);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByText(/saved answer is unchanged/)).toBeNull();
    vi.unstubAllGlobals();
  });

  it("is offered only when the records give a second figure to compare", () => {
    const response = followUpResponse({
      recommendations: [unstatedMonitor],
      citations: [citation(1, "title_only_figure"), citation(2, "viewsonic_review")],
    });
    pane({}, response);

    expect(screen.queryByRole("group", { name: "Required charging power" })).toBeNull();
  });
});

describe("opening another record", () => {
  function measurePane(markTop: number, markHeight: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".ask-source-pane, .ask-mosaic-body")) return new DOMRect(0, 100, 320, 400);
      if (this.matches(".ask-passage-mark")) {
        const pane = this.closest<HTMLElement>(".ask-source-pane")!;
        const top = pane.querySelector("[data-saved]") ? 700 : markTop;
        const thread = pane.closest<HTMLElement>(".ask-mosaic-body");
        return new DOMRect(0, top - (thread ?? pane).scrollTop, 200, markHeight);
      }
      return new DOMRect();
    });
  }

  it("reveals the mark inside the side pane on open and when saved support arrives", async () => {
    measurePane(520, 40);
    vi.spyOn(api, "savedSupport").mockResolvedValue(saved(["90W charging over one cable"]));
    const { props, rerender } = pane();
    const region = screen.getByRole("region", { name: /Source 1/ });
    const mark = () => region.querySelector(".ask-passage-text .ask-passage-mark")!.getBoundingClientRect();
    expect(mark().bottom).toBeLessThanOrEqual(500);
    await screen.findByText("The answer check's saved supporting passage");
    expect(mark().top).toBeGreaterThanOrEqual(100);
    expect(mark().bottom).toBeLessThanOrEqual(500);

    region.scrollTop = 900;
    rerender(<SourcePane {...props} builder />);
    expect(region.scrollTop).toBe(900);
    rerender(<SourcePane {...props} openToken={2} />);
    expect(mark().top).toBeGreaterThanOrEqual(100);
    expect(mark().bottom).toBeLessThanOrEqual(500);
  });

  it("keeps the start of an oversized passage in view and resets when switching records", () => {
    measurePane(650, 800);
    const { props, rerender } = pane();
    const mark = document.querySelector(".ask-passage-mark")!;
    expect(mark.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(mark.getBoundingClientRect().top).toBeLessThan(200);
    measurePane(320, 40);
    rerender(<SourcePane {...props} number={2} />);
    expect(screen.getByRole("region", { name: /Source 2/ }).scrollTop).toBe(0);
  });

  it.each(["beside", "inline"] as const)("leaves a visible %s passage alone", (placement) => {
    measurePane(300, 40);
    pane({ placement });
    expect(screen.getByRole("region", { name: /Source 1/ }).scrollTop).toBe(0);
  });

  it("scrolls a long inline record inside its thread and keeps the mark above the fade", () => {
    const { props, unmount } = pane();
    unmount();
    measurePane(620, 40);
    render(<div className="ask-mosaic-body"><SourcePane {...props} placement="inline" /></div>);
    const thread = document.querySelector<HTMLElement>(".ask-mosaic-body")!;
    const region = screen.getByRole("region", { name: /Source 1/ });
    expect(thread.querySelector(".ask-passage-mark")!.getBoundingClientRect().bottom).toBeLessThanOrEqual(460);
    expect(region.scrollTop).toBe(0);
  });

  it("starts the local check and the whole record afresh", () => {
    const { props, rerender } = pane();
    fireEvent.click(screen.getByRole("button", { name: "90W" }));
    fireEvent.click(screen.getByRole("button", { name: "Read the whole listing" }));
    expect(screen.getByText(/Local check for 90W/)).toBeTruthy();

    rerender(<SourcePane {...props} number={2} />);

    expect(screen.queryByText(/Local check for/)).toBeNull();
    const required = screen.getByRole("group", { name: "Charging power" });
    expect(within(required).getByText("Required").nextElementSibling?.textContent).toBe("100W");
    expect(screen.getByRole("button", { name: "Read the whole review" }).getAttribute("aria-expanded"))
      .toBe("false");
  });
});

describe("leaving the pane", () => {
  it("closes from its own button, named for where it goes", () => {
    const { props, unmount } = pane();
    fireEvent.click(screen.getByRole("button", { name: "Close source" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    unmount();

    const inline = pane({ placement: "inline" });
    fireEvent.click(screen.getByRole("button", { name: "Back to the sentence" }));
    expect(inline.props.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape without letting Escape close Ask Mosaic", () => {
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    const { props } = pane();

    fireEvent.keyDown(screen.getByRole("heading", { name: /ViewSonic/ }), { key: "Escape" });

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    window.removeEventListener("keydown", outer);
  });

  it("takes focus when opened, and again for each new opening, but not when its tabs change", () => {
    const { props, rerender } = pane();
    const heading = screen.getByRole("heading", { name: /ViewSonic/ });
    expect(document.activeElement).toBe(heading);

    const tab = screen.getByRole("button", { name: /Review/ });
    tab.focus();
    rerender(<SourcePane {...props} number={2} />);
    expect(document.activeElement).toBe(tab);

    rerender(<SourcePane {...props} number={1} openToken={2} />);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: /ViewSonic/ }));
  });

  it("leaves focus alone when a page shows the record from its first paint", () => {
    pane({ focusOnOpen: false });

    expect(document.activeElement).toBe(document.body);
  });
});
