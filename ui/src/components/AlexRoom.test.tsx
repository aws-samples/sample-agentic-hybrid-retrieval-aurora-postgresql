// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coreMosaicLabs, setupProducts } from "../labMissions";
import { playgroundSceneHref } from "../playgroundViews";
import { AlexRoomNeeds, AlexRoomStage, useAlexRoom } from "./AlexRoom";

const { product } = vi.hoisted(() => ({ product: vi.fn() }));
vi.mock("../api", () => ({ api: { product } }));

/** Shop's opening and brief: the picture, then the needs, sharing one selection. */
function AlexRoom() {
  const room = useAlexRoom();
  return <><AlexRoomStage room={room} /><AlexRoomNeeds room={room} /></>;
}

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
  return screen.getByRole("link", { name: NEEDS[index].row });
}

function pin(index: number) {
  return screen.getByRole("button", { name: NEEDS[index].pin });
}

function selected(index: number) {
  return row(index).closest("li")!.getAttribute("data-selected") === "true";
}

function distance(point: { x: number; y: number }, box: (typeof ITEM_BOXES)[number]) {
  const dx = Math.max(box.x0 - point.x, 0, point.x - box.x1);
  const dy = Math.max(box.y0 - point.y, 0, point.y - box.y1);
  return Math.hypot(dx, dy);
}

describe("AlexRoom", () => {
  beforeEach(() => {
    product.mockReset();
    product.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lists the three needs in lab order with the monitor selected", () => {
    render(<AlexRoom />);
    expect(screen.getAllByRole("link").map((link) => link.querySelector("b")?.textContent))
      .toEqual(["Headphones", "Monitor", "Chair"]);
    expect([0, 1, 2].map(selected)).toEqual([false, true, false]);
    expect(pin(1).getAttribute("aria-pressed")).toBe("true");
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

  it.each([0, 1, 2])("keeps pin %i and its need selected together", (index) => {
    render(<AlexRoom />);
    fireEvent.click(pin(index));
    expect([0, 1, 2].filter(selected)).toEqual([index]);
    expect([0, 1, 2].filter((other) => pin(other).getAttribute("aria-pressed") === "true"))
      .toEqual([index]);
    const next = (index + 1) % 3;
    act(() => row(next).focus());
    expect([0, 1, 2].filter(selected)).toEqual([next]);
    expect(pin(next).getAttribute("aria-pressed")).toBe("true");
  });

  it("sends each need to its lab's own view", () => {
    render(<AlexRoom />);
    const expected = [
      { name: "Follow the search", href: playgroundSceneHref("retrieve") },
      { name: "Compare rankings", href: playgroundSceneHref("rank") },
      { name: "Read the source", href: "/labs/sources?product=chair" },
    ];
    for (const [index, action] of expected.entries()) {
      expect(action.href).toBeTruthy();
      expect(row(index).getAttribute("href")).toBe(action.href);
      expect(row(index).textContent).toContain(action.name);
    }
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });

  it("gives each need and its pin the same stage colour", () => {
    render(<AlexRoom />);
    expect([0, 1, 2].map((index) => row(index).closest("li")!.getAttribute("data-stage")))
      .toEqual(["retrieve", "rank", "reason"]);
    expect([0, 1, 2].map((index) => pin(index).getAttribute("data-stage")))
      .toEqual(["retrieve", "rank", "reason"]);
  });

  it("describes the monitor with the figures Lab 2's request asks for", () => {
    render(<AlexRoom />);
    const request = coreMosaicLabs.find((mission) => mission.stage === "rank")!.query;
    const sentence = row(1).querySelector(".alex-room-shot")!.textContent!;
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
    fireEvent.click(full);
    expect(full.getAttribute("aria-pressed")).toBe("true");
    expect(pin(0).getAttribute("aria-pressed")).toBe("true");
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

  it("builds pins and needs from native controls that the keyboard can reach", () => {
    render(<AlexRoom />);
    const controls = [0, 1, 2].flatMap((index) => [pin(index), row(index)]);
    controls.push(screen.getByRole("button", { name: "Starting point" }));
    for (const control of controls) {
      expect(["BUTTON", "A"]).toContain(control.tagName);
      expect(control.tabIndex).toBe(0);
      act(() => control.focus());
      expect(document.activeElement).toBe(control);
    }
    expect(screen.queryByRole("button", { name: /walkthrough|Next|Replay/i })).toBeNull();
  });

  it("brings a pin's need into view and focuses it", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<AlexRoom />);
    fireEvent.click(pin(2));
    expect(scrolled).toHaveBeenCalled();
    expect(document.activeElement).toBe(row(2));
  });

  it("stops its motion when the viewer prefers less, and shows keyboard focus", () => {
    const css = readFileSync("src/alex-room.css", "utf8");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain("transition: none");
    expect(css).toMatch(/\.alex-room-pin:focus-visible/);
    expect(css).toMatch(/\.alex-room-need:focus-visible/);
  });

  it("keeps product names, ranking outcomes and repairs out of the room's words", () => {
    const { container } = render(<AlexRoom />);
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
