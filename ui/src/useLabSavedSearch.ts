import { useEffect, useState } from "react";
import { api } from "./api";

export interface LabSavedSearch {
  id: string;
  side: "before" | "after";
}

/**
 * The newest search a SQL lab saved in its current attempt, read once by ID. The server
 * returns only the current attempt's searches, so before the lab starts there is none, and a
 * failed read leaves the view ready for a new search rather than inventing one.
 */
export function useLabSavedSearch(labId: 1 | 2 | null): { pending: boolean; saved: LabSavedSearch | null } {
  const [read, setRead] = useState<{ labId: number | null; saved: LabSavedSearch | null } | null>(null);
  useEffect(() => {
    if (labId === null) return undefined;
    let active = true;
    api.labSearches(labId).then(
      (pair) => {
        const side = pair.after ? "after" : pair.before ? "before" : null;
        const event = side ? pair[side] : null;
        if (active) setRead({ labId, saved: side && event ? { id: event.search_event_id, side } : null });
      },
      () => { if (active) setRead({ labId, saved: null }); },
    );
    return () => { active = false; };
  }, [labId]);
  if (labId === null) return { pending: false, saved: null };
  if (read?.labId !== labId) return { pending: true, saved: null };
  return { pending: false, saved: read.saved };
}
