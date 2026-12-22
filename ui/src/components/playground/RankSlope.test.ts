import { expect, it } from "vitest";
import { slopeFinding, type SlopeLine } from "./RankSlope";

const line = (to: number, from: number): SlopeLine => ({ productId: to, from, to, y: 0, followed: false });
const eight = (froms: number[]) => froms.map((from, index) => line(index + 1, from));

it("counts only the first products that sat below the page", () => {
  expect(slopeFinding(eight([1, 4, 2, 22, 21, 48, 8, 27]), 12, 8))
    .toBe("Four of the top eight came from below the page.");
  // A followed product pinned under the first eight is not one of them.
  expect(slopeFinding([...eight([1, 2, 3, 4, 5, 6, 7, 13]), line(11, 40)], 12, 8))
    .toBe("One of the top eight came from below the page.");
});

it("says nothing when no product was lifted onto the page or fewer than eight are shown", () => {
  expect(slopeFinding(eight([1, 2, 3, 4, 5, 6, 7, 12]), 12, 8)).toBeNull();
  expect(slopeFinding([line(1, 30)], 12, 8)).toBeNull();
});
