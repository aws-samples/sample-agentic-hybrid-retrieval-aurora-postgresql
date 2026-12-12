// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorialStories, storyHref } from "../shopStories";
import { AlexRoom } from "./AlexRoom";

const NEEDS = [
  { row: /Lab 1 · Retrieve\s*Headphones/, pin: "Headphones in the room", topic: "Headphones" },
  { row: /Lab 2 · Rank\s*Monitor/, pin: "Monitor in the room", topic: "Monitors" },
  { row: /Lab 3 · Reason\s*Chair/, pin: "Chair in the room", topic: "Chairs" },
];

function row(index: number) {
  return screen.getByRole("button", { name: NEEDS[index].row });
}

function pin(index: number) {
  return screen.getByRole("button", { name: NEEDS[index].pin });
}

describe("AlexRoom", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lists the three needs in lab order with plain-text lab labels", () => {
    render(<AlexRoom real />);
    const rows = screen.getAllByRole("button").filter((button) => button.hasAttribute("aria-controls")
      && button.getAttribute("aria-controls")!.startsWith("alex-room-need-"));
    expect(rows.map((button) => button.textContent)).toEqual([
      "Lab 1 · RetrieveHeadphones", "Lab 2 · RankMonitor", "Lab 3 · ReasonChair",
    ]);
    for (const button of rows) {
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(document.getElementById(button.getAttribute("aria-controls")!)).toBeTruthy();
    }
  });

  it("reaches every item at once, with no timer needed", () => {
    vi.useFakeTimers();
    render(<AlexRoom real />);
    const before = document.body.innerHTML;
    for (let index = 0; index < NEEDS.length; index += 1) {
      expect(pin(index)).toBeTruthy();
      expect(row(index)).toBeTruthy();
    }
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(document.body.innerHTML).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 1, 2])("keeps pin %i and its row selected together", (index) => {
    render(<AlexRoom real />);
    fireEvent.click(pin(index));
    expect(pin(index).getAttribute("aria-pressed")).toBe("true");
    expect(row(index).getAttribute("aria-expanded")).toBe("true");
    for (const other of [0, 1, 2].filter((value) => value !== index)) {
      expect(pin(other).getAttribute("aria-pressed")).toBe("false");
      expect(row(other).getAttribute("aria-expanded")).toBe("false");
    }
    fireEvent.click(row((index + 1) % 3));
    const next = (index + 1) % 3;
    expect(pin(next).getAttribute("aria-pressed")).toBe("true");
    expect(pin(index).getAttribute("aria-pressed")).toBe("false");
    expect(row(index).getAttribute("aria-expanded")).toBe("false");
  });

  it("collapses a selected row when it is chosen again", () => {
    render(<AlexRoom real />);
    fireEvent.click(row(1));
    fireEvent.click(row(1));
    expect(row(1).getAttribute("aria-expanded")).toBe("false");
    expect(pin(1).getAttribute("aria-pressed")).toBe("false");
  });

  it("opens each need with its single action to that need’s catalog search", () => {
    render(<AlexRoom real />);
    for (const [index, need] of NEEDS.entries()) {
      fireEvent.click(row(index));
      const panel = document.getElementById(row(index).getAttribute("aria-controls")!)!;
      expect(panel.hasAttribute("hidden")).toBe(false);
      const links = within(panel).getAllByRole("link");
      expect(links).toHaveLength(1);
      const story = editorialStories.find((candidate) => candidate.topic === need.topic)!;
      expect(links[0].getAttribute("href")).toBe(storyHref(story, true));
      expect(within(panel).getByRole("heading")).toBeTruthy();
    }
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("switches between the starting desk and the full setup", () => {
    const { container } = render(<AlexRoom real />);
    const start = screen.getByRole("button", { name: "Starting point" });
    const full = screen.getByRole("button", { name: "Full setup" });
    expect(full.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("#alex-workspace-image")?.getAttribute("data-scene")).toBe("full");
    fireEvent.click(pin(0));
    fireEvent.click(start);
    expect(start.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("#alex-workspace-image")?.getAttribute("data-scene")).toBe("start");
    expect(screen.queryByRole("button", { name: /in the room$/ })).toBeNull();
    expect(screen.getByText(/items appear in the full setup/i)).toBeTruthy();
    expect(row(2)).toBeTruthy();
    fireEvent.click(row(2));
    expect(full.getAttribute("aria-pressed")).toBe("true");
    expect(pin(2).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows each scene’s own image and hides the other from assistive technology", () => {
    render(<AlexRoom real />);
    const starting = screen.getByAltText(/^Alex’s starting point/);
    const proposed = screen.getByAltText(/^Alex’s full setup/);
    expect(starting.getAttribute("src")).toBe("/assets/images/mosaic/alex-workspace-before.jpg");
    expect(proposed.getAttribute("src")).toBe("/assets/images/mosaic/alex-workspace-after.jpg");
    expect(starting.getAttribute("aria-hidden")).toBe("true");
    expect(proposed.getAttribute("aria-hidden")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Starting point" }));
    expect(starting.getAttribute("aria-hidden")).toBe("false");
    expect(proposed.getAttribute("aria-hidden")).toBe("true");
  });

  it("builds pins and rows from native buttons that the keyboard can reach", () => {
    render(<AlexRoom real />);
    const controls = [0, 1, 2].flatMap((index) => [pin(index), row(index)]);
    controls.push(screen.getByRole("button", { name: "Starting point" }));
    for (const control of controls) {
      expect(control.tagName).toBe("BUTTON");
      expect(control.tabIndex).toBe(0);
      control.focus();
      expect(document.activeElement).toBe(control);
    }
    expect(screen.queryByRole("button", { name: /walkthrough|Next|Replay/i })).toBeNull();
  });

  it("works the same when the viewer prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    render(<AlexRoom real />);
    fireEvent.click(pin(2));
    expect(row(2).getAttribute("aria-expanded")).toBe("true");
    const css = readFileSync("src/alex-room.css", "utf8");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain("animation: none");
    expect(reduced).toContain("transition: none");
    expect(css).toMatch(/\.alex-room-pin:focus-visible/);
    expect(css).toMatch(/\.alex-room-row:focus-visible/);
  });

  it("keeps lab targets, ranking outcomes and later repairs off the landing", () => {
    const { container } = render(<AlexRoom real />);
    for (const index of [0, 1, 2]) fireEvent.click(row(index));
    expect(container.textContent).not.toMatch(
      /Logitech|ViewSonic|Steelcase|Zone 900|VG2756|Gesture|B0C2WW|\$\d|rank(?:ed)? (?:1|first)|\bfix/i,
    );
    for (const image of container.querySelectorAll("img")) {
      expect(image.getAttribute("src")).toMatch(/^\/assets\/images\/mosaic\/alex-/);
    }
  });

  it("keeps the image anchor the guide and tour can land on", () => {
    const { container } = render(<AlexRoom real />);
    expect(container.querySelector("#alex-workspace-image")).toBeTruthy();
  });
});
