// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { askMosaicPromptHref } from "../askMosaicEntry";
import {
  citation,
  FOLLOW_UP_ANSWER,
  FOLLOW_UP_QUESTION,
  viewsonic,
} from "../components/ask-mosaic/sourcePaneFixtures";
import { coreMosaicLabs, setupProducts } from "../labMissions";
import type { AgentCitation, ProductSummary, SavedAnswerRun, SavedAnswersResponse } from "../types";
import { LabSourcesPage } from "./LabSourcesPage";

const ids = setupProducts();
const reason = coreMosaicLabs.find((mission) => mission.stage === "reason")!;
const NEVER = new Promise<never>(() => {});

const chairProduct = { ...viewsonic, product_id: ids.chair, title: "Steelcase Gesture", specs: {} } as unknown as ProductSummary;
const headphonesProduct = { ...viewsonic, product_id: ids.headphones, title: "Logitech Zone 900", specs: {} } as unknown as ProductSummary;

const SETUP_ANSWER = "The Logitech Zone 900 is a headset [1]. The ViewSonic lists 90W [2]. "
  + "The Gesture lists adjustable arms [3].";

function cite(number: number, product: number, record = "viewsonic_listing"): AgentCitation {
  return citation(number, record, { product_id: product, quote: `Record ${number}` });
}

function setupRun(): SavedAnswerRun {
  return {
    agent_run_id: "run-setup",
    question: reason.query,
    answer: SETUP_ANSWER,
    created_at: "2026-12-12T10:00:00Z",
    citations: [cite(1, ids.headphones), cite(2, ids.monitor), cite(3, ids.chair)],
    products: [headphonesProduct, viewsonic, chairProduct],
  };
}

function followUpRun(): SavedAnswerRun {
  return {
    agent_run_id: "run-follow-up",
    question: FOLLOW_UP_QUESTION,
    answer: FOLLOW_UP_ANSWER,
    created_at: "2026-12-12T11:00:00Z",
    citations: [
      citation(1, "viewsonic_listing", { product_id: ids.monitor }),
      citation(2, "viewsonic_review", { product_id: ids.monitor }),
    ],
    products: [viewsonic],
  };
}

function saved(runs: SavedAnswerRun[], by: Record<string, string | null>): SavedAnswersResponse {
  return {
    runs,
    products: (["headphones", "monitor", "chair"] as const).map((key) => ({
      product_id: ids[key],
      agent_run_id: by[key] ?? null,
    })),
  };
}

const EMPTY = saved([], {});

function setWide(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide && query.includes("min-width: 900px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function open(search = "") {
  window.history.replaceState({}, "", `/labs/sources${search}`);
  return render(<LabSourcesPage />);
}

let savedAnswers: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedAnswers = vi.spyOn(api, "savedAnswers").mockResolvedValue(EMPTY);
  vi.spyOn(api, "savedSupport").mockReturnValue(NEVER);
  setWide(false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const switchFor = () => screen.getByRole("group", { name: "Product" });

describe("What do the sources say?", () => {
  it("names the lab and the question, and offers Headphones, Monitor and Chair", async () => {
    open();

    expect(screen.getByText("Lab 3 · Reason")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "What do the sources say?" })).toBeTruthy();
    const names = within(switchFor()).getAllByRole("link").map((link) => link.textContent);
    expect(names).toEqual(["Headphones", "Monitor", "Chair"]);
    await screen.findByText("No saved answer cites this product yet");
  });

  it("shows the Reason view in the lab switch as the current one", async () => {
    open();
    const views = screen.getByRole("group", { name: "Playground saved examples" });
    expect(within(views).getByRole("link", { name: "Reason" }).getAttribute("aria-current")).toBe("page");
    expect(within(views).getByRole("link", { name: "Reason" }).getAttribute("href")).toBe("/labs/sources");
    await screen.findByText("No saved answer cites this product yet");
  });

  it("selects the first product, in workshop order, that has a saved answer", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { monitor: "run-setup", chair: "run-setup" }));
    open();

    await screen.findByText("Recorded answer");
    const current = within(switchFor()).getByRole("link", { current: true });
    expect(current.textContent).toBe("Monitor");
  });

  it("honours ?product= over the first saved answer", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { headphones: "run-setup", monitor: "run-setup", chair: "run-setup" }));
    open("?product=chair");

    await screen.findByText("Recorded answer");
    expect(within(switchFor()).getByRole("link", { current: true }).textContent).toBe("Chair");
    const region = screen.getByRole("region", { name: /Source 3/ });
    expect(within(region).getByRole("heading", { name: "Steelcase Gesture" })).toBeTruthy();
  });

  it("shows the saved question and answer with numbered citations, and no date", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    open("?product=chair");

    expect(await screen.findByText(reason.query)).toBeTruthy();
    expect(screen.getByText("Ask Mosaic")).toBeTruthy();
    expect(screen.getByText("Recorded answer")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Source 1" })).toBeTruthy();
    expect(screen.queryByText(/2026/)).toBeNull();
  });

  it("opens a record from its citation, and Escape returns focus to the citing number", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    open("?product=chair");
    await screen.findByText("Recorded answer");

    const chip = screen.getByRole("link", { name: "Source 2" });
    fireEvent.click(chip);
    const region = await screen.findByRole("region", { name: /Source 2/ });
    expect(within(region).getByRole("heading", { name: /ViewSonic/ })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(region).getByRole("heading", { name: /ViewSonic/ })));

    fireEvent.keyDown(region, { key: "Escape" });
    expect(screen.queryByRole("region", { name: /Source 2/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Source 2" }));
  });

  it("does not move focus into the record when the page first shows it", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    open("?product=chair");
    await screen.findByRole("region", { name: /Source 3/ });

    expect(document.activeElement).toBe(document.body);
  });

  it("sets the monitor's listed 90W against the 100W it was asked about", async () => {
    savedAnswers.mockResolvedValue(
      saved([followUpRun(), setupRun()], { monitor: "run-follow-up", headphones: "run-setup", chair: "run-setup" }),
    );
    open("?product=monitor");

    const region = await screen.findByRole("region", { name: /Source 1/ });
    const power = within(region).getByRole("group", { name: "Charging power" });
    expect(power.textContent).toContain("90W");
    expect(power.textContent).toContain("100W");
    expect(within(region).getByText("10W short")).toBeTruthy();
    expect(screen.getByText(FOLLOW_UP_QUESTION)).toBeTruthy();
  });

  it("offers the 100W follow-up on the Monitor view only", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { monitor: "run-setup", chair: "run-setup" }));
    open("?product=monitor");
    await screen.findByText("Recorded answer");
    const link = screen.getByRole("link", { name: /Check the 100W follow-up/ });
    expect(link.getAttribute("href")).toBe(
      askMosaicPromptHref(reason.changed_requirement!.query),
    );

    cleanup();
    open("?product=chair");
    await screen.findByText("Recorded answer");
    expect(screen.queryByRole("link", { name: /Check the 100W follow-up/ })).toBeNull();
  });

  it("says plainly that no answer is saved and offers Alex's setup request", async () => {
    open("?product=chair");

    expect(await screen.findByText("No saved answer cites this product yet")).toBeTruthy();
    const ask = screen.getByRole("link", { name: /Ask Alex’s setup request in Ask Mosaic/ });
    expect(ask.getAttribute("href")).toBe(askMosaicPromptHref(reason.query));
    expect(screen.queryByText("Recorded answer")).toBeNull();
  });

  it("offers the follow-up beside the setup request when the monitor has no answer", async () => {
    open("?product=monitor");

    await screen.findByText("No saved answer cites this product yet");
    expect(screen.getByRole("link", { name: /Ask Alex’s setup request/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Check the 100W follow-up/ })).toBeTruthy();
  });

  it("says it is reading, not that it failed, while the read is pending", () => {
    savedAnswers.mockReturnValue(NEVER);
    open("?product=chair");

    expect(screen.getByRole("status").textContent).toContain("Reading your saved answers");
    expect(screen.queryByText(/could not be read/)).toBeNull();
    expect(screen.queryByText("No saved answer cites this product yet")).toBeNull();
  });

  it("says a failed read was a failed read and offers to try again", async () => {
    savedAnswers.mockRejectedValueOnce(new Error("down"));
    open("?product=chair");

    expect(await screen.findByText(/could not be read/)).toBeTruthy();
    expect(screen.queryByText("No saved answer cites this product yet")).toBeNull();
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Recorded answer")).toBeTruthy();
    expect(savedAnswers).toHaveBeenCalledTimes(2);
  });

  it("stacks the record under the answer on a phone, with a way back to the sentence", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    const { container } = open("?product=chair");

    const region = await screen.findByRole("region", { name: /Source 3/ });
    expect(container.querySelector(".lab-sources")?.getAttribute("data-layout")).toBe("stacked");
    expect(container.querySelector(".ls-grid")?.classList.contains("ls-stacked")).toBe(true);
    expect(region.getAttribute("data-placement")).toBe("inline");
    fireEvent.click(within(region).getByRole("button", { name: "Back to the sentence" }));
    expect(screen.queryByRole("region", { name: /Source 3/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Source 3" }));
  });

  it("puts the record beside the answer on a wide screen", async () => {
    setWide(true);
    savedAnswers.mockResolvedValue(saved([setupRun()], { chair: "run-setup" }));
    const { container } = open("?product=chair");

    const region = await screen.findByRole("region", { name: /Source 3/ });
    expect(container.querySelector(".lab-sources")?.getAttribute("data-layout")).toBe("wide");
    expect(region.getAttribute("data-placement")).toBe("beside");
  });

  it("links back to the room", async () => {
    open();
    expect(screen.getByRole("link", { name: "Back to the room" }).getAttribute("href"))
      .toBe("/catalog#alex-profile");
    expect(screen.getByText("Saved records · Amazon Reviews 2023")).toBeTruthy();
    await screen.findByText("No saved answer cites this product yet");
  });

  it("reads once, and not again when the product changes or the page re-renders", async () => {
    savedAnswers.mockResolvedValue(saved([setupRun()], { headphones: "run-setup", chair: "run-setup" }));
    const { rerender } = open("?product=headphones");
    await screen.findByText("Recorded answer");

    rerender(<LabSourcesPage />);
    await act(async () => {
      fireEvent.click(within(switchFor()).getByRole("link", { name: "Chair" }));
    });

    expect(within(switchFor()).getByRole("link", { current: true }).textContent).toBe("Chair");
    expect(window.location.search).toBe("?product=chair");
    expect(savedAnswers).toHaveBeenCalledTimes(1);
  });
});
