import { useContext, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import type { AgentCitation } from "../../types";
import { revealText, type MdNode } from "./revealText";
import { followCitation } from "./citations";
import { AnswerProductsContext, openingProduct } from "./answerProducts";
import { SourceSelectionContext } from "./sourceSelection";

/**
 * A citation chip, or an ordinary link. Defined once, outside render: an inline
 * renderer is a new component type on every reveal step, so React would remount
 * each chip as the prose grows and restart its fade before it could finish.
 */
const AnswerLink: Components["a"] = ({ node, children, href, ...props }) => {
  const selection = useContext(SourceSelectionContext);
  const source = node?.properties?.dataSource ?? node?.properties?.["data-source"];
  if (source == null) return <a href={href} {...props}>{children}</a>;
  return (
    <a
      {...props}
      href={href}
      aria-label={`Source ${source}`}
      aria-expanded={selection ? selection.selected === Number(source) : undefined}
      onClick={(event) => followCitation(event, String(href).slice(1), Number(source), selection)}
    >
      {children}
    </a>
  );
};

interface HastNode { value?: string; children?: HastNode[] }

const plainText = (node: HastNode | undefined): string => (
  node?.value ?? node?.children?.map(plainText).join("") ?? ""
);

/**
 * A paragraph, with the product's photo beside it when it opens on one of the answer's
 * products. The prose is untouched. The photo comes after the words, which name it, so
 * the paragraph keeps its element while it is still being read out.
 */
const AnswerParagraph: Components["p"] = ({ node, children }) => {
  const products = useContext(AnswerProductsContext);
  const product = products.length ? openingProduct(plainText(node as HastNode), products) : null;
  return (
    <div className="ask-answer-paragraph" data-product={product ? "" : undefined}>
      <p>{children}</p>
      {product ? <img src={product.image} alt="" width={92} height={92} decoding="async" /> : null}
    </div>
  );
};

const COMPONENTS: Components = { a: AnswerLink, p: AnswerParagraph };

/**
 * The answer of record as it arrives: Markdown prose read out a few words at a
 * time, each chunk fading in once from a soft blur, with citation numbers as
 * chips.
 *
 * `text` is the revealed slice and `chunks` where each revealed chunk starts
 * (see `useSoftReveal`). A restored answer has no chunks and renders as
 * ordinary prose. `className` lets a surface keep its own prose styles.
 */
export function StreamedAnswer({
  text,
  chunks,
  citations,
  answerId,
  className = "ask-prose",
}: {
  text: string;
  chunks: readonly number[];
  citations: AgentCitation[];
  answerId: string;
  className?: string;
}) {
  const numbers = useMemo(() => new Set(citations.map((citation) => citation.number)), [citations]);
  return (
    <div className={className}>
      <Markdown
        remarkPlugins={[() => (tree) => revealText(tree as MdNode, chunks, numbers, answerId)]}
        components={COMPONENTS}
      >
        {text}
      </Markdown>
    </div>
  );
}
