import { describe, expect, it } from "vitest";
import shared from "../../../../data/cited_line_cases.json";
import type { AgentCitation } from "../../types";
import type { ProductSummary } from "../../types";
import { comparisonRows, requiredWattage } from "./comparison";
import { compareWattage, chargingQuestion } from "./wattage";

const records = shared.records as Record<string, { evidence_type: string; quote: string }>;
const cite = (number: number, record: string, productId = 1551237): AgentCitation => ({
  number,
  evidence_id: 1000 + number,
  evidence_type: records[record].evidence_type,
  product_id: productId,
  source_uri: "u",
  revision: "r",
  title: "t",
  quote: records[record].quote,
});
const text = (number: number, evidenceType: string, quote: string, productId = 1551237): AgentCitation => ({
  ...cite(number, "viewsonic_listing", productId),
  evidence_type: evidenceType,
  quote,
});

describe("requiredWattage", () => {
  it("reads the wattage the question states, however it is spaced", () => {
    expect(requiredWattage("My laptop needs 100W charging.")).toBe(100);
    expect(requiredWattage("It needs 65 watts over USB-C")).toBe(65);
    expect(requiredWattage("Is it comfortable for a long day?")).toBeNull();
  });
});

describe("chargingQuestion", () => {
  it("is about charging only when the question says so", () => {
    expect(chargingQuestion("My laptop needs 100W charging. Does the monitor meet that?")).toBe(true);
    expect(chargingQuestion("A 100W speaker for the garage")).toBe(false);
  });
});

describe("compareWattage", () => {
  const quote = "DITCH THE DOCK: Ethernet RJ45 and USB-C connectivity for fast data, "
    + "audio and video transfer, 90W charging over one cable";
  const monitor = {
    product_id: 1551237,
    specs: { usb_c_power_w: { value: 90, source: "features[1]", quote } },
  } as unknown as ProductSummary;
  const untyped = { product_id: 1551237, specs: {} } as unknown as ProductSummary;
  const listing = cite(1, "viewsonic_listing");
  const review = cite(2, "viewsonic_review");

  it("sets the listing's typed wattage against the requirement, and counts the shortfall", () => {
    expect(compareWattage(100, monitor, [listing, review])).toMatchObject({
      required: 100, listed: 90, verdict: "short", difference: 10, from: 1, quote,
    });
  });

  it("says it meets the requirement, with headroom, when the listing states more", () => {
    expect(compareWattage(65, monitor, [listing])).toMatchObject({ listed: 90, verdict: "meets", difference: 25 });
    expect(compareWattage(90, monitor, [listing])).toMatchObject({ verdict: "meets", difference: 0 });
  });

  it("is unknown when the server typed no charging wattage for the product", () => {
    expect(compareWattage(100, untyped, [listing])).toMatchObject({
      listed: null, verdict: "unknown", from: null, quote: null,
    });
    expect(compareWattage(100, undefined, [listing])).toMatchObject({ listed: null, verdict: "unknown" });
  });

  it("never reads a figure from the page's own text, so a sentence cannot fake one", () => {
    const sentences = [
      "Does not support 100W charging over USB-C.",
      "Includes a 100W USB-C charger for your laptop.",
      "20-100W USB-C power delivery to your laptop.",
    ];
    for (const sentence of sentences) {
      const record = text(1, "product_spec", `Title: Some Dock\n\nDescription:\n${sentence}`);
      expect(compareWattage(100, untyped, [record])).toMatchObject({ listed: null, verdict: "unknown" });
    }
  });

  it("cites only a listing of this product whose text holds the typed figure's quote", () => {
    const echo = text(2, "customer_review", `They say: ${quote}. Mine charges fine.`);
    const otherProduct = { ...listing, number: 3, product_id: 7 };
    const silent = text(4, "product_spec", "Title: Quiet Monitor\n\nDescription:\nA USB-C port.");

    expect(compareWattage(100, monitor, [echo, otherProduct, silent, listing])).toMatchObject({ from: 1 });
    expect(compareWattage(100, monitor, [echo, otherProduct, silent])).toMatchObject({ listed: 90, from: null });
  });

  it("is unknown when the typed value is not a number", () => {
    const odd = { product_id: 1551237, specs: { usb_c_power_w: { value: "yes", source: "title", quote: "USB-C" } } };
    expect(compareWattage(100, odd as unknown as ProductSummary, [listing])).toMatchObject({ verdict: "unknown" });
  });
});

describe("agreement with the pick row's typed spec", () => {
  const quote = "Get up to 90W of power delivery";
  const dell = {
    product_id: 1408222,
    specs: { usb_c_power_w: { value: 90, source: "features[1]", quote } },
  } as unknown as ProductSummary;
  const listing = text(1, "product_spec", `Title: Dell UltraSharp\n\nListing details:\n${quote}`, 1408222);

  it("reads the same figure, verdict and citation as the comparison table", () => {
    const [row] = comparisonRows([dell], [listing], ["I need 100W charging."]).filter(
      (item) => item.key === "usb_c_power_w",
    );
    const pane = compareWattage(100, dell, [listing]);

    expect(row.cells[0]).toMatchObject({ text: expect.stringContaining("90"), status: "not_met", citations: [1] });
    expect(pane).toMatchObject({ listed: 90, verdict: "short", from: 1 });
  });
});
