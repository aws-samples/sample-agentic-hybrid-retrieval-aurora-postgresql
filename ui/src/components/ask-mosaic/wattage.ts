import type { AgentCitation, ProductSummary } from "../../types";
import { specCitations } from "./comparison";

/**
 * A listed charging wattage set against a required one.
 *
 * The listed figure is the server's typed `usb_c_power_w` spec, the one the comparison table
 * shows, read from the product's listing with its device and clause rules. The page never
 * reads a figure from record text itself, so a negated sentence, a range or a bundled charger
 * cannot turn into a verdict here. A review cannot establish a listed figure. No typed figure
 * is "unknown".
 */
export type WattVerdict = "short" | "meets" | "unknown";

export interface WattComparison {
  required: number;
  /** The charging wattage the listing states, or null. */
  listed: number | null;
  verdict: WattVerdict;
  /** Watts short of, or above, the requirement; 0 when nothing is established. */
  difference: number;
  /** The cited listing record whose text holds the typed figure's quote. */
  from: number | null;
  /** The listing's words the figure was typed from. */
  quote: string | null;
}

/** Whether the question is about charging, so a wattage in it is a charging requirement. */
export const chargingQuestion = (question: string) =>
  /charg|usb[- ]?c|type[- ]?c|power delivery/i.test(question);

/** The product's typed listing wattage set against `required` watts. */
export function compareWattage(
  required: number,
  product: ProductSummary | undefined,
  citations: AgentCitation[],
): WattComparison {
  const spec = product?.specs?.usb_c_power_w;
  const listed = typeof spec?.value === "number" && Number.isFinite(spec.value) ? spec.value : null;
  if (!product || !spec || listed == null) {
    return { required, listed: null, verdict: "unknown", difference: 0, from: null, quote: null };
  }
  return {
    required,
    listed,
    verdict: listed >= required ? "meets" : "short",
    difference: Math.abs(listed - required),
    from: specCitations(product, spec, citations)[0] ?? null,
    quote: spec.quote,
  };
}
