import type { ProductSummary } from "../../types";
import { pickName } from "./comparison";

function escapePattern(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Each product whose pick name is shorter than its listing title, keyed by that title. */
function shortNames(products: ProductSummary[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const product of products) {
    const title = product.title.trim();
    const name = pickName(product);
    if (title && name.length < title.length) names.set(title.toLowerCase(), name);
  }
  return names;
}

/**
 * Show each grounded product under the name its pick card and sources use.
 *
 * The cited-answer step can repeat a seller's whole listing title, often about 30
 * words. The answer of record keeps it; only the page shows the short name.
 */
export function shortenListingTitles(answer: string, products: ProductSummary[]) {
  const names = shortNames(products);
  if (!names.size) return answer;
  const titles = [...names.keys()].sort((left, right) => right.length - left.length);
  const title = new RegExp(`(${titles.map(escapePattern).join("|")})`, "gi");
  return answer.replace(title, (match) => names.get(match.toLowerCase()) ?? match);
}

/**
 * Emphasize only products present in the grounded recommendation contract.
 *
 * The cited synthesis model is not required to author presentation Markdown.
 * Applying emphasis at the UI boundary makes product names consistent without
 * changing the answer of record or inferring names from untrusted prose.
 */
export function boldRecommendationNames(
  answer: string,
  recommendations: ProductSummary[],
) {
  const short = shortNames(recommendations);
  const names = Array.from(
    new Set(
      recommendations.flatMap((product) => [
        product.title.trim(),
        `${product.brand} ${product.model}`.trim(),
      ]),
    ),
  )
    .filter((name) => name.length >= 5)
    .sort((left, right) => right.length - left.length);
  if (!names.length) return answer;

  const productName = new RegExp(
    `(${names.map(escapePattern).join("|")})`,
    "gi",
  );
  return answer
    .split(/(\*\*[^*]+\*\*)/g)
    .map((segment) => (
      segment.startsWith("**")
        ? shortenListingTitles(segment, recommendations)
        : segment.replace(productName, (match) => `**${short.get(match.toLowerCase()) ?? match}**`)
    ))
    .join("");
}
