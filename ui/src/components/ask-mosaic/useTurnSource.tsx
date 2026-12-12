import { useMemo, type ReactNode } from "react";
import { SourcePane } from "./SourcePane";
import type { SourceSelection } from "./sourceSelection";
import type { AskMosaicTurn } from "./types";

/** What a turn needs of the panel to open a cited record; a turn stands alone without it. */
export interface TurnSourceProps {
  imageByProductId: Map<number, string>;
  builder: boolean;
  selectedSource?: number | null;
  sourceToken?: number;
  /** Open the record under the answer; false when the panel shows it beside the thread. */
  inlineSource?: boolean;
  onOpenSource?: (turnId: number, number: number, trigger: HTMLElement) => void;
  onSelectSource?: (number: number) => void;
  onCloseSource?: () => void;
}

/**
 * The turn's side of record selection: what its citation chips and source list open, and the
 * record itself when it belongs under the answer.
 */
export function useTurnSource(
  turn: AskMosaicTurn,
  props: TurnSourceProps,
): { selection: SourceSelection | null; sourcePane: ReactNode } {
  const { selectedSource = null, onOpenSource, onSelectSource, onCloseSource } = props;
  const selection = useMemo(
    () => (onOpenSource
      ? {
        selected: selectedSource,
        open: (number: number, trigger: HTMLElement) => onOpenSource(turn.id, number, trigger),
      }
      : null),
    [onOpenSource, selectedSource, turn.id],
  );
  const inline = props.inlineSource && selectedSource != null && onSelectSource && onCloseSource;
  const sourcePane = inline ? (
    <SourcePane
      turn={turn}
      number={selectedSource}
      openToken={props.sourceToken ?? 0}
      placement="inline"
      imageByProductId={props.imageByProductId}
      builder={props.builder}
      onSelect={onSelectSource}
      onClose={onCloseSource}
    />
  ) : null;
  return { selection, sourcePane };
}
