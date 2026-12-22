// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { AskMosaic } from "./AskMosaic";

afterEach(cleanup);

const noop = () => {};
const page = (open: boolean, seedQuery: string) => (
  <>
    <input aria-label="Shop search" />
    <AskMosaic
      open={open} seedQuery={seedQuery} contextFilters={[]} turns={[]} pending={false}
      suggestions={[]} imageByProductId={new Map()} highlightedProductId={null}
      onClose={noop} onClear={noop} onStop={noop} onRun={noop} onHighlight={noop} onSelectProduct={noop}
    />
  </>
);
const composer = () => screen.getByLabelText("Ask Mosaic request") as HTMLInputElement;

it("a Shop search with the panel open reseeds the composer and leaves focus in Shop", () => {
  const view = render(page(true, ""));
  const shop = screen.getByLabelText("Shop search");
  shop.focus();
  view.rerender(page(true, "monitor"));
  expect(composer().value).toBe("monitor");
  expect(document.activeElement).toBe(shop);
});

it("the panel still focuses its composer each time it opens", () => {
  const view = render(page(true, ""));
  expect(document.activeElement).toBe(composer());
  screen.getByLabelText("Shop search").focus();
  view.rerender(page(true, "monitor"));
  view.rerender(page(false, "monitor"));
  view.rerender(page(true, "monitor"));
  expect(document.activeElement).toBe(composer());
});
