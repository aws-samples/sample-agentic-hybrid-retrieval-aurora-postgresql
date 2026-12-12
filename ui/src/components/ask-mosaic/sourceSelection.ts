import { createContext } from "react";

/**
 * Which record of a turn's answer is open beside it.
 *
 * A turn provides this to its citation chips and source list. Without a provider (the
 * Playground's answer) a chip keeps its older job of jumping to the numbered source.
 */
export interface SourceSelection {
  /** The citation number open for this turn, or null. */
  selected: number | null;
  open: (number: number, trigger: HTMLElement) => void;
}

export const SourceSelectionContext = createContext<SourceSelection | null>(null);
