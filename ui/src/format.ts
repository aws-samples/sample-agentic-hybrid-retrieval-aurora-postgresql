import type { Availability, ProductSpec } from "./types";

/**
 * Display formatting for values the API carries in their storage form.
 *
 * The service speaks integer cents and lowercase enum values because those are
 * what PostgreSQL stores. Converting at the edge — here — keeps arithmetic and
 * filtering exact while the interface still reads like a storefront.
 */

const currencyFormatters = new Map<string, Intl.NumberFormat>();

function formatter(currency: string): Intl.NumberFormat {
  let existing = currencyFormatters.get(currency);
  if (!existing) {
    existing = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    currencyFormatters.set(currency, existing);
  }
  return existing;
}

/**
 * A review's text as a shopper reads it on the source site. Amazon's review text
 * marks an attached video as `[[VIDEOID:...]]`, which reads as nothing, and a
 * linked product as `[[ASIN:B0... name]]`, which reads as its name.
 * `scripts/cited_lines.py` applies the same rule in the terminal.
 */
export function withoutReviewMarkup(text: string): string {
  return text
    .replace(/\[\[VIDEOID:[^\]]*\]\]\s*/g, "")
    .replace(/\[\[ASIN:[^\]\s]*\s*([^\]]*)\]\]/g, "$1");
}

/**
 * Catalog text as it was ingested keeps the source site's `<br />` tags and a
 * review's markup. In a line of prose each run of tags reads as one space, so a
 * shopper never sees either.
 */
export function readableCatalogText(text: string): string {
  return withoutReviewMarkup(text).replace(/(?:\s*<br\s*\/?\s*>\s*)+/gi, " ").trim();
}

/** `34900` -> `"$349.00"`. Division happens once, at the point of display. */
export function formatPrice(cents: number | null, currency = "USD"): string {
  if (cents == null) return "Check original listing";
  return formatter(currency).format(cents / 100);
}

/**
 * The price a listing shows. A real listing's only price is its historical one;
 * a missing one stays missing rather than becoming a number.
 */
export function listingPriceCents(product: {
  source_dataset?: string | null;
  price_cents: number | null;
  historical_price_cents?: number | null;
}): number | null {
  return product.source_dataset
    ? (product.historical_price_cents ?? product.price_cents)
    : product.price_cents;
}

/** `34900` -> `"$349"`. For dense rows where the cents add noise. */
export function formatPriceCompact(cents: number | null, currency = "USD"): string {
  if (cents == null) return "Check original listing";
  const whole = cents % 100 === 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(cents / 100);
}

const AVAILABILITY_LABELS: Record<Availability, string> = {
  in_stock: "In stock",
  low_stock: "Low stock",
  out_of_stock: "Out of stock",
  preorder: "Pre-order",
  discontinued: "Discontinued",
};

export function formatAvailability(value: Availability | null): string {
  return value == null ? "Stock not reported" : AVAILABILITY_LABELS[value] ?? value;
}

/** True when the product can actually be bought right now. */
export function isPurchasable(value: Availability | null): boolean {
  return value === "in_stock" || value === "low_stock";
}

/**
 * `"over-ear-headphones"` -> `"Over-Ear Headphones"`.
 *
 * `category_key` is a slug, and `category_path` is the readable form. Prefer the
 * path where one is available; this is the fallback for the key alone.
 */
export function formatCategoryKey(key: string): string {
  if (key === "monitor_stand") return "Monitor stands & arms";
  // The real catalog's keys use underscores ("headphone_case"), the
  // historical ones hyphens; both read as spaced words.
  return key
    .split(/[-_]/)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

/** `"Audio > Over-Ear Headphones"` -> `"Over-Ear Headphones"`. */
export function leafCategory(path: string): string {
  const parts = path.split(">").map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

/** Keep catalog values readable without changing the underlying evidence. */
export function formatAttributeValue(value: unknown, key = ""): string {
  if (value === null || value === undefined) return "Not specified";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map((item) => formatAttributeValue(item, key)).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "number") {
    const suffix = key.match(/_(in|hz|w|hours|kg|g|pct|lb)$/)?.[1];
    const unit = suffix && { in: "″", hz: " Hz", w: " W", hours: " hours", kg: " kg", g: " g", pct: "%", lb: " lb" }[suffix];
    if (unit) return `${value}${unit}`;
  }
  return String(value);
}

const ATTRIBUTE_LABELS: Record<string, string> = {
  size_in: "Screen size", resolution: "Resolution", panel: "Panel", refresh_hz: "Refresh rate",
  usb_c_power_w: "USB-C power", vesa: "VESA mount", curved: "Curved screen",
  lumbar_support: "Lumbar support", lumbar: "Lumbar support", armrests: "Armrests",
  recommended_hours: "Recommended use", seat_depth_adjustable: "Seat depth adjustment",
  height_adjustable: "Height adjustment", battery_life_hours: "Battery life",
  battery_hours: "Battery life", anc: "Noise cancellation",
  active_noise_cancellation: "Noise cancellation", multipoint: "Multi-device pairing",
  mic: "Microphone", microphone: "Microphone", weight_kg: "Weight", weight_g: "Weight",
  best_for: "Suggested uses", color_gamut_pct: "Gamut coverage",
  wireless: "Wireless", form_factor: "Fit", headrest: "Headrest", max_weight_lb: "Weight capacity",
};

export function formatAttributeLabel(key: string): string {
  return ATTRIBUTE_LABELS[key] ?? key.replaceAll("_", " ");
}

export function productFacts(attributes: Record<string, unknown>, count = 4) {
  const order = ["size_in", "resolution", "panel", "usb_c_power_w", "refresh_hz", "recommended_hours", "lumbar_support", "lumbar", "armrests", "seat_depth_adjustable", "active_noise_cancellation", "anc", "microphone", "mic", "battery_life_hours", "battery_hours", "multipoint"];
  return Object.entries(attributes)
    .filter(([, value]) => value !== null && value !== undefined)
    .sort(([a], [b]) => (order.includes(a) ? order.indexOf(a) : order.length) - (order.includes(b) ? order.indexOf(b) : order.length))
    .slice(0, count)
    .map(([key, value]) => ({
      key,
      label: formatAttributeLabel(key),
      value: formatAttributeValue(value, key),
    }));
}

/** The order a shopper weighs typed specs in; comparisons list requirements in it too. */
export const SPEC_ORDER = [
  "size_in", "resolution", "usb_c_power_w", "refresh_hz", "anc", "microphone", "wireless", "form_factor",
  "lumbar_support", "armrests", "headrest", "max_weight_lb",
];

function formatSpecValue(key: string, value: ProductSpec["value"]): string {
  if (key === "resolution" && typeof value === "string") return value.replace("x", " × ");
  if (typeof value === "string") return value.charAt(0).toUpperCase() + value.slice(1);
  return formatAttributeValue(value, key);
}

/**
 * Typed specs the listing states, in decision order. Each keeps its verbatim
 * quote so a reader can see the words a value was read from.
 */
export function specFacts(specs: Record<string, ProductSpec> | undefined, count = SPEC_ORDER.length) {
  return SPEC_ORDER.filter((key) => specs?.[key])
    .slice(0, count)
    .map((key) => {
      const spec = (specs as Record<string, ProductSpec>)[key];
      return { key, label: formatAttributeLabel(key), value: formatSpecValue(key, spec.value), quote: spec.quote };
    });
}

/**
 * Every RRF contribution and combined score, to the four places the guide and the terminal
 * print (0.0164). One precision everywhere, so the same figure never reads two ways.
 */
export const RRF_PLACES = 4;

export function formatRrf(value: number): string {
  return value.toFixed(RRF_PLACES);
}
