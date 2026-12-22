// @vitest-environment jsdom
import { pipelineRequests } from "../labMissions";

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mosaicLabManifest } from "../labMissions";
import { StartTourContext } from "../tour";
import type { ComponentProps } from "react";
import { AlexRoomStage, useAlexRoom } from "./AlexRoom";
import { ShopLanding as Landing } from "./ShopLanding";

/** Shop as CatalogPage draws it before a search: the room in the opening, then the landing. */
function ShopLanding(props: Omit<ComponentProps<typeof Landing>, "room">) {
  const room = useAlexRoom();
  return <><AlexRoomStage room={room} /><Landing room={room} {...props} /></>;
}

vi.mock("../api", () => ({ api: { product: () => new Promise(() => {}) } }));

/** The room's three actions: the only links from the landing to a lab's own view. */
const ROOM_ACTIONS = ["Follow the search", "Compare rankings", "Read the source"];

function renderLanding(onAsk = vi.fn()) {
  return render(<ShopLanding real={false} returning={false} onAsk={onAsk} />);
}

describe("ShopLanding", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/catalog");
  });
  afterEach(cleanup);

  it("opens on Alex’s home office, his words and the room, without inventory or a tracker", () => {
    const { container } = renderLanding();
    const profile = screen.getByRole("region", { name: "Alex’s home office." });
    expect(profile.id).toBe("alex-profile");
    expect(within(profile).getByRole("heading", { level: 2 }).textContent).toBe("Alex’s home office.");
    expect(within(profile).getByText(/I’ve got the desk and the laptop/)).toBeTruthy();
    expect(container.querySelector("#alex-workspace-image")).toBeTruthy();
    expect(profile.querySelectorAll(".alex-room-need")).toHaveLength(3);
    expect(screen.queryByRole("heading", { name: "Meet Alex." })).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(container.querySelector(".shop-product-card")).toBeNull();
    const needs = document.querySelector("#alexs-brief")!;
    expect(needs.querySelectorAll(".shop-band")).toHaveLength(1);
    expect([...needs.querySelectorAll(".shop-need h2")].map((heading) => heading.textContent)).toEqual([
      "Find his focus.", "Make room for his work.", "Bring his workspace together.",
    ]);
  });

  it("reads top to bottom: Alex’s home office, the shelf, his three needs, then Ask Mosaic", () => {
    render(
      <ShopLanding
        real={false}
        returning={false}
        onAsk={vi.fn()}
        shelf={<section aria-label="Workspace products">Shelf</section>}
      />,
    );
    const order = [
      document.getElementById("alex-profile")!,
      screen.getByRole("region", { name: "Workspace products" }),
      document.getElementById("alexs-brief")!,
      screen.getByRole("complementary", { name: "What Ask Mosaic does" }),
    ];
    for (let index = 1; index < order.length; index += 1) {
      expect(order[index - 1].compareDocumentPosition(order[index]) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();
    }
  });

  it("puts the room before the needs and the hint after them, in reading order", () => {
    renderLanding();
    const profile = document.getElementById("alex-profile")!;
    const stage = document.querySelector("#alex-workspace-image")!;
    const firstNeed = within(profile).getByRole("link", { name: /Lab 1 · Retrieve/ });
    const hint = within(profile).getByText(/Select an item in the room/);
    expect(stage.compareDocumentPosition(firstNeed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(firstNeed.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("routes each need to its category and to the scoped request Shop searches", () => {
    const { container } = renderLanding();
    const bands = [...container.querySelectorAll<HTMLElement>(".shop-need")];
    expect(bands.map((band) => band.querySelector("h2")?.textContent)).toEqual([
      "Find his focus.", "Make room for his work.", "Bring his workspace together.",
    ]);
    const requestIds = {
      headphones: ["headphones", "focus-at-home"],
      monitors: ["monitor", "more-screen-space"],
      chairs: ["chair", "comfortable-days"],
    };
    for (const band of bands) {
      expect(band.querySelector("img")).toBeTruthy();
      const [category, search] = within(band).getAllByRole("link");
      const topic = category.textContent!.replace("Shop ", "");
      const [key, requestId] = requestIds[topic as keyof typeof requestIds];
      const request = pipelineRequests
        .find((candidate) => candidate.id === requestId)!;

      const categoryUrl = new URL(category.getAttribute("href")!, "http://localhost");
      expect(categoryUrl.pathname).toBe("/catalog");
      expect(categoryUrl.searchParams.get("category_key")).toBe(key);
      expect(categoryUrl.searchParams.has("q")).toBe(false);

      const searchUrl = new URL(search.getAttribute("href")!, "http://localhost");
      expect(search.textContent).toBe(`Find ${topic} for Alex`);
      expect(searchUrl.searchParams.get("q")).toBe(request.query);
      expect(searchUrl.searchParams.get("view")).toBe("results");
      expect(searchUrl.searchParams.get("category_key")).toBe(request.filters.category_key);
      expect(searchUrl.searchParams.get("domain")).toBe(request.filters.domain);
      expect(within(band).getByText("What matters.")).toBeTruthy();
    }
  });

  it("keeps lab instructions, exercise links and implementation vocabulary off the storefront", () => {
    const { container } = renderLanding();
    expect(container.textContent).not.toMatch(/Follow the guide|Reranked shortlist|Grounded recommendation/);
    for (const term of ["FTS", "pg_trgm", "pgvector", "HNSW", "RRF", "tsvector"]) {
      expect(container.textContent).not.toContain(term);
    }
    const roomActions = screen.getAllByRole("link")
      .filter((link) => ROOM_ACTIONS.some((action) => link.textContent!.endsWith(action)));
    expect(roomActions).toHaveLength(3);
    for (const link of screen.getAllByRole("link").filter((item) => !roomActions.includes(item))) {
      const url = new URL(link.getAttribute("href")!, "http://localhost");
      expect(url.pathname).not.toMatch(/^\/(?:labs|mosaic-labs)(?:\/|$)/);
      expect(url.searchParams.has("mission")).toBe(false);
    }
  });

  it("puts Alex’s room, its three needs and the preserved anchors on the landing", () => {
    const { container } = renderLanding();
    expect(container.querySelector("#alex-profile")).toBeTruthy();
    expect(container.querySelector("#alexs-brief")).toBeTruthy();
    expect(container.querySelector("#alex-workspace-image")).toBeTruthy();
    expect(container.querySelector("#alex-profile img")?.getAttribute("src"))
      .toBe("/assets/images/mosaic/alex-shopper-v1.jpg");
    expect(screen.getByText(/I’ve got the desk and the laptop/)).toBeTruthy();
    for (const label of ["Lab 1 · Retrieve", "Lab 2 · Rank", "Lab 3 · Reason"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Starting point" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Full setup" })).toBeTruthy();
    expect(container.querySelectorAll(".shop-alex-studio .alex-room-need")).toHaveLength(3);
  });

  it("keeps the lab targets’ names out of the landing’s text", () => {
    const { container } = renderLanding();
    expect(container.textContent).not.toMatch(/Logitech|ViewSonic|Steelcase|Zone 900|VG2756|B0C2WW/);
    for (const image of container.querySelectorAll("img")) {
      expect(image.getAttribute("src")).not.toMatch(/p\d{4,}|auraluxe|atelier-32|forma-ergonomic/);
    }
  });

  it("starts Mosaic’s tour from How this works, beside the room", () => {
    const startTour = vi.fn();
    render(
      <StartTourContext.Provider value={startTour}>
        <ShopLanding real={false} returning={false} onAsk={vi.fn()} />
      </StartTourContext.Provider>,
    );
    const profile = document.getElementById("alex-profile")!;
    fireEvent.click(within(profile).getByRole("button", { name: "How this works" }));
    expect(startTour).toHaveBeenCalledTimes(1);
  });

  it("leaves How this works out where no tour can start", () => {
    renderLanding();
    expect(screen.queryByRole("button", { name: "How this works" })).toBeNull();
  });

  it("closes with one invitation to Ask Mosaic", () => {
    const onAsk = vi.fn();
    renderLanding(onAsk);
    const invite = screen.getByRole("complementary", { name: "What Ask Mosaic does" });
    fireEvent.click(within(invite).getByRole("button", { name: "Ask Mosaic" }));
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("complementary", { name: "What Ask Mosaic does" })).toHaveLength(1);
    expect(screen.getByText(/Alex is a fictional shopper/)).toBeTruthy();
  });

  it("takes focus on Alex’s profile when the header’s link lands here", async () => {
    window.history.replaceState({}, "", "/catalog#alex-profile");
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    renderLanding();
    const profile = document.getElementById("alex-profile");
    await waitFor(() => expect(document.activeElement).toBe(profile));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
  });
});

describe("Ask Mosaic invitation", () => {
  afterEach(cleanup);

  it("resumes an answered conversation rather than starting another", () => {
    render(<ShopLanding real returning onAsk={vi.fn()} />);
    const invite = screen.getByRole("complementary", { name: "What Ask Mosaic does" });
    expect(within(invite).getByRole("heading").textContent).toBe("Keep comparing your options.");
    expect(within(invite).getByRole("button", { name: "Ask Mosaic" }).textContent).toBe("Return to Ask Mosaic");
  });
});
