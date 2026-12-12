// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askMosaicPromptHref } from "../askMosaicEntry";
import { coreMosaicLabs, setupProducts } from "../labMissions";
import { playgroundSceneHref } from "../playgroundViews";
import { AlexRoom } from "./AlexRoom";

const { product } = vi.hoisted(() => ({ product: vi.fn() }));
vi.mock("../api", () => ({ api: { product } }));

const NEEDS = [
  { row: /Lab 1 · Retrieve\s*Headphones/, pin: "Headphones in the room" },
  { row: /Lab 2 · Rank\s*Monitor/, pin: "Monitor in the room" },
  { row: /Lab 3 · Reason\s*Chair/, pin: "Chair in the room" },
];

/**
 * Where each item sits in the full-setup photograph's 1168 × 784 grid, measured from
 * the image: the chair's back, the monitor's screen and the headphones on the desk.
 * A pin must sit on its own item or just beside it, nearer to it than to the others.
 */
const ITEM_BOXES = [
  { x0: 666, y0: 377, x1: 757, y1: 415 },
  { x0: 728, y0: 216, x1: 898, y1: 352 },
  { x0: 270, y0: 258, x1: 395, y1: 520 },
];

function row(index: number) {
  return screen.getByRole("button", { name: NEEDS[index].row });
}

function pin(index: number) {
  return screen.getByRole("button", { name: NEEDS[index].pin });
}

function panelOf(index: number) {
  return document.getElementById(row(index).getAttribute("aria-controls")!)!;
}

function distance(point: { x: number; y: number }, box: (typeof ITEM_BOXES)[number]) {
  const dx = Math.max(box.x0 - point.x, 0, point.x - box.x1);
  const dy = Math.max(box.y0 - point.y, 0, point.y - box.y1);
  return Math.hypot(dx, dy);
}

function stubNarrow(narrow: boolean) {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: narrow && query.includes("max-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
}

describe("AlexRoom", () => {
  beforeEach(() => {
    stubNarrow(false);
    product.mockReset();
    product.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lists the three needs in lab order and opens on the monitor", () => {
    render(<AlexRoom />);
    const rows = screen.getAllByRole("button").filter((button) => button.hasAttribute("aria-controls")
      && button.getAttribute("aria-controls")!.startsWith("alex-room-need-"));
    expect(rows.map((button) => button.textContent)).toEqual([
      "Lab 1 · RetrieveHeadphones", "Lab 2 · RankMonitor", "Lab 3 · ReasonChair",
    ]);
    expect(rows.map((button) => button.getAttribute("aria-expanded"))).toEqual([
      "false", "true", "false",
    ]);
    expect(pin(1).getAttribute("aria-pressed")).toBe("true");
    for (const button of rows) {
      expect(document.getElementById(button.getAttribute("aria-controls")!)).toBeTruthy();
    }
  });

  it("reaches every item at once, with no timer needed", () => {
    vi.useFakeTimers();
    render(<AlexRoom />);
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
    render(<AlexRoom />);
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

  it("collapses the open row when it is chosen again", () => {
    render(<AlexRoom />);
    fireEvent.click(row(1));
    expect(row(1).getAttribute("aria-expanded")).toBe("false");
    expect(pin(1).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(row(1));
    expect(row(1).getAttribute("aria-expanded")).toBe("true");
  });

  it("sends each need to its lab's own view", () => {
    render(<AlexRoom />);
    const reason = coreMosaicLabs.find((mission) => mission.stage === "reason")!;
    const expected = [
      { name: "Follow the search", href: playgroundSceneHref("retrieve") },
      { name: "Compare rankings", href: playgroundSceneHref("rank") },
      { name: "Read the source", href: askMosaicPromptHref(reason.query) },
    ];
    for (const [index, action] of expected.entries()) {
      if (row(index).getAttribute("aria-expanded") !== "true") fireEvent.click(row(index));
      const links = within(panelOf(index)).getAllByRole("link");
      expect(links).toHaveLength(1);
      expect(links[0].textContent).toBe(action.name);
      expect(action.href).toBeTruthy();
      expect(links[0].getAttribute("href")).toBe(action.href);
    }
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("describes the monitor with the figures Lab 2's request asks for", () => {
    render(<AlexRoom />);
    const request = coreMosaicLabs.find((mission) => mission.stage === "rank")!.query;
    const sentence = panelOf(1).querySelector("p")!.textContent!;
    expect(sentence).toBe("Find a 27-inch 4K display that can charge a laptop at 90W over USB-C.");
    for (const figure of ["27", "4K", "90W", "USB-C"]) {
      expect(request).toContain(figure);
      expect(sentence).toContain(figure);
    }
  });

  it("switches between the starting desk and the full setup", () => {
    const { container } = render(<AlexRoom />);
    const start = screen.getByRole("button", { name: "Starting point" });
    const full = screen.getByRole("button", { name: "Full setup" });
    expect(full.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("#alex-workspace-image")?.getAttribute("data-scene")).toBe("full");
    expect(screen.getByText("Select an item in the room to explore Alex’s request.")).toBeTruthy();
    fireEvent.click(pin(0));
    fireEvent.click(start);
    expect(start.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("#alex-workspace-image")?.getAttribute("data-scene")).toBe("start");
    expect(screen.queryByRole("button", { name: /in the room$/ })).toBeNull();
    expect(screen.getByText(
      "Alex already has a desk and laptop. Choose Full setup to see what he needs.",
    )).toBeTruthy();
    fireEvent.click(row(2));
    expect(full.getAttribute("aria-pressed")).toBe("true");
    expect(pin(2).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows each scene’s own image and hides the other from assistive technology", () => {
    render(<AlexRoom />);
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

  it("puts each pin on its own item in the photograph", () => {
    render(<AlexRoom />);
    for (const index of [0, 1, 2]) {
      const style = pin(index).style;
      const point = {
        x: (parseFloat(style.left) / 100) * 1168,
        y: (parseFloat(style.top) / 100) * 784,
      };
      const own = distance(point, ITEM_BOXES[index]);
      expect(own).toBeLessThanOrEqual(30);
      for (const other of [0, 1, 2].filter((value) => value !== index)) {
        expect(distance(point, ITEM_BOXES[other])).toBeGreaterThan(own);
      }
    }
  });

  it("shows each item's own catalog photo in its row", async () => {
    product.mockImplementation(async (id: number) => ({
      product_id: id, image_url: `https://images.example/${id}.jpg`,
    }));
    render(<AlexRoom />);
    const ids = setupProducts();
    expect(product.mock.calls.map(([id]) => id).sort()).toEqual(
      [ids.headphones, ids.monitor, ids.chair].sort(),
    );
    const expected = [ids.headphones, ids.monitor, ids.chair];
    for (const [index, id] of expected.entries()) {
      await waitFor(() => {
        expect(row(index).querySelector("img")?.getAttribute("src"))
          .toBe(`https://images.example/${id}.jpg`);
      });
    }
  });

  it("keeps the item's icon when its photo cannot be read, never another picture", async () => {
    const ids = setupProducts();
    product.mockImplementation(async (id: number) => {
      if (id === ids.chair) throw new Error("offline");
      return { product_id: id, image_url: id === ids.monitor ? null : `https://images.example/${id}.jpg` };
    });
    render(<AlexRoom />);
    await waitFor(() => expect(row(0).querySelector("img")).toBeTruthy());
    for (const index of [1, 2]) {
      expect(row(index).querySelector("img")).toBeNull();
      expect(row(index).querySelector(".alex-room-thumb svg")).toBeTruthy();
    }
  });

  it("builds pins and rows from native buttons that the keyboard can reach", () => {
    render(<AlexRoom />);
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

  it("moves a narrow screen to the chosen row and focuses it", () => {
    stubNarrow(true);
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<AlexRoom />);
    fireEvent.click(pin(2));
    expect(scrolled).toHaveBeenCalled();
    expect(document.activeElement).toBe(row(2));
  });

  it("works the same when the viewer prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    render(<AlexRoom />);
    fireEvent.click(pin(2));
    expect(row(2).getAttribute("aria-expanded")).toBe("true");
    const css = readFileSync("src/alex-room.css", "utf8");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain("animation: none");
    expect(reduced).toContain("transition: none");
    expect(css).toMatch(/\.alex-room-pin:focus-visible/);
    expect(css).toMatch(/\.alex-room-row:focus-visible/);
  });

  it("keeps product names, ranking outcomes and repairs out of the room's words", () => {
    const { container } = render(<AlexRoom />);
    for (const index of [0, 2]) fireEvent.click(row(index));
    expect(container.textContent).not.toMatch(
      /Logitech|ViewSonic|Steelcase|Zone 900|VG2756|Gesture|B0C2WW|\$\d|rank(?:ed)? (?:1|first)|\bfix/i,
    );
    for (const image of container.querySelectorAll(".alex-room-stage img")) {
      expect(image.getAttribute("src")).toMatch(/^\/assets\/images\/mosaic\/alex-/);
    }
  });

  it("keeps the image anchor the guide and tour can land on", () => {
    const { container } = render(<AlexRoom />);
    expect(container.querySelector("#alex-workspace-image")).toBeTruthy();
  });
});
