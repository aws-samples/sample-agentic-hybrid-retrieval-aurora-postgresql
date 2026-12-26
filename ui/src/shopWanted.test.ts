import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

// Observed 25 December: the badge moved into a wrapper, so a child selector on the
// table's th stopped matching and the badge sat flush on the product title.
test("the Wanted badge keeps its gap above the title inside the product cell", () => {
  const css = readFileSync("src/shop-wanted.css", "utf8");
  expect(css).toMatch(/\.shop-details-product \.shop-wanted-badge \{ margin-bottom: 6px; \}/);
  expect(css).not.toContain("th > .shop-wanted-badge");
});

test("the card gap outranks the ranked grid's margin reset", () => {
  const css = readFileSync("src/shop-wanted.css", "utf8");
  expect(css).toContain(
    ".mosaic-catalog-page .shop-product-grid.is-ranked .product-card-body > .shop-wanted-badge { margin-bottom: 6px; }",
  );
});
