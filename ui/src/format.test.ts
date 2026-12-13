import { describe, expect, it } from "vitest";
import { formatCategoryKey, formatRrf, specFacts, readableCatalogText } from "./format";

describe("formatRrf", () => {
  it("prints every RRF figure to the four places the guide prints", () => {
    expect(formatRrf(1 / 61)).toBe("0.0164");
    expect(formatRrf(0.0142857)).toBe("0.0143");
  });
});

describe("specFacts", () => {
  const monitor = {
    refresh_hz: { value: 60, source: "details.Refresh Rate", quote: "60 Hz" },
    usb_c_power_w: { value: 90, source: "features[1]", quote: "90W charging over one cable" },
    size_in: { value: 27, source: "details.Screen Size", quote: "27" },
    resolution: { value: "3840x2160", source: "details.Display Resolution Maximum", quote: "3840 x 2160" },
  };

  it("orders a listing's specs by the decision they settle, with units", () => {
    expect(specFacts(monitor).map(({ label, value }) => `${label}: ${value}`)).toEqual([
      "Screen size: 27″", "Resolution: 3840 × 2160", "USB-C power: 90 W", "Refresh rate: 60 Hz",
    ]);
  });

  it("keeps the verbatim quote each value was read from", () => {
    expect(specFacts(monitor, 3).at(-1)).toMatchObject({ key: "usb_c_power_w", quote: "90W charging over one cable" });
  });

  it("formats chair and headphone values without inventing absent ones", () => {
    const facts = specFacts({
      lumbar_support: { value: "adjustable", source: "features[2]", quote: "adjustable lumbar" },
      max_weight_lb: { value: 400, source: "details.Maximum Weight Recommendation", quote: "400 Pounds" },
      anc: { value: true, source: "title", quote: "Noise Cancelling" },
    });
    expect(facts.map(({ label, value }) => `${label}: ${value}`)).toEqual([
      "Noise cancellation: Yes", "Lumbar support: Adjustable", "Weight capacity: 400 lb",
    ]);
    expect(specFacts(undefined)).toEqual([]);
  });
});

describe("formatCategoryKey", () => {
  it("reads the real catalog's underscore keys as words", () => {
    expect(formatCategoryKey("headphone_case")).toBe("Headphone Case");
    expect(formatCategoryKey("monitor_accessory")).toBe("Monitor Accessory");
    expect(formatCategoryKey("noise-cancelling")).toBe("Noise Cancelling");
    expect(formatCategoryKey("monitor_stand")).toBe("Monitor stands & arms");
  });
});

describe("readableCatalogText", () => {
  it("reads a review's break tags as single spaces", () => {
    const body = "I primarily purchased this model for the docking station.<br /><br />What I like..<br />1. Single USB C cable";
    expect(readableCatalogText(body)).toBe("I primarily purchased this model for the docking station. What I like.. 1. Single USB C cable");
  });

  it("accepts every spelling of the tag and leaves other text alone", () => {
    expect(readableCatalogText("a<br>b<BR/>c< br / >d")).toBe("a b c< br / >d");
    expect(readableCatalogText("No markup here.")).toBe("No markup here.");
  });

  it("drops a review's video marker and reads a product link as its name", () => {
    // Both markers as the catalog's own reviews carry them (products 1546887 and 1145558).
    expect(readableCatalogText("[[VIDEOID:d68855ad1da20acef81650d950487c29]] I bought this to use as a second monitor."))
      .toBe("I bought this to use as a second monitor.");
    expect(readableCatalogText("Deeper than my old [[ASIN:B003XU6H8I Bose IE2 audio headphones]] with better isolation."))
      .toBe("Deeper than my old Bose IE2 audio headphones with better isolation.");
    expect(readableCatalogText("A link with no name [[ASIN:B003XU6H8I]] reads as nothing."))
      .toBe("A link with no name  reads as nothing.");
  });
});
