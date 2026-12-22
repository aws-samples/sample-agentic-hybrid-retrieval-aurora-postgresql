import { createContext } from "react";
import { productImage } from "../../media";
import type { ProductSummary } from "../../types";

/** One of an answer's products and the photo Shop shows for it. */
export interface AnswerProduct {
  title: string;
  image: string;
}

/** The products an answer covers, for the paragraphs that open on one of their names. */
export const AnswerProductsContext = createContext<readonly AnswerProduct[]>([]);

/** An answer about one product, or several alternatives, already has a lead card or list. */
export function answerProducts(
  picks: ProductSummary[], images: Map<number, string>,
): AnswerProduct[] {
  if (picks.length < 2) return [];
  return picks.map((pick) => ({
    title: pick.title,
    image: images.get(pick.product_id) ?? productImage(pick),
  }));
}

const words = (text: string) => text
  .toLowerCase()
  .replace(/^the\s+/, "")
  .split(/[^\p{L}\p{N}.-]+/u)
  .filter(Boolean);

/**
 * The product a paragraph opens on: the one whose title shares the longest run of first
 * words with it. Two words at least, and no tie, so a brand alone never picks a photo.
 */
export function openingProduct(
  paragraph: string, products: readonly AnswerProduct[],
): AnswerProduct | null {
  const opening = words(paragraph);
  const shared = products.map((product) => {
    const title = words(product.title);
    let length = 0;
    while (length < title.length && title[length] === opening[length]) length += 1;
    return length;
  });
  const best = Math.max(0, ...shared);
  return best >= 2 && shared.filter((length) => length === best).length === 1
    ? products[shared.indexOf(best)]
    : null;
}
