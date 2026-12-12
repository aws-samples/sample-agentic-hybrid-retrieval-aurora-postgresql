import { useContext, type MouseEvent } from "react";
import { SourceSelectionContext, type SourceSelection } from "./sourceSelection";

/** The id of source `number` in this answer's source list. */
export const sourceAnchor = (answerId: string, number: number) => `${answerId}-source-${number}`;

export function jumpToSource(event: MouseEvent<HTMLAnchorElement>, id: string) {
  const target = document.getElementById(id);
  if (!target) return;
  // The panel scrolls, not the page; a hash would also enter browser history.
  event.preventDefault();
  target.scrollIntoView({ block: "nearest" });
  target.focus({ preventScroll: true });
}

/**
 * What pressing a citation chip does: open that record beside its answer when the turn
 * offers one, and otherwise jump to the numbered entry of the source list.
 */
export function followCitation(
  event: MouseEvent<HTMLAnchorElement>,
  id: string,
  number: number,
  selection: SourceSelection | null,
) {
  if (!selection) {
    jumpToSource(event, id);
    return;
  }
  event.preventDefault();
  selection.open(number, event.currentTarget);
}

/** Numbered pills that open the sources they name. */
export function CitePills({ numbers, answerId }: { numbers: number[]; answerId: string }) {
  const selection = useContext(SourceSelectionContext);
  return (
    <>
      {numbers.map((number) => {
        const id = sourceAnchor(answerId, number);
        return (
          <a
            key={number}
            className="ask-answer-cite"
            href={`#${id}`}
            aria-label={`Source ${number}`}
            aria-expanded={selection ? selection.selected === number : undefined}
            onClick={(event) => followCitation(event, id, number, selection)}
          >
            {number}
          </a>
        );
      })}
    </>
  );
}
