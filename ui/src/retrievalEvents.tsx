import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { RetrievalRunResponse } from "./types";

type Store = Map<string, Promise<RetrievalRunResponse>>;

/**
 * Saved searches kept per session. A participant runs tens of searches in a
 * workshop; the cap only stops a long-open tab from holding every record.
 */
const KEPT_EVENTS = 64;

const RetrievalEventsContext = createContext<Store | null>(null);

/**
 * One read of each saved search for everything below it.
 *
 * A search's record never changes once its response has returned, so Shop's
 * card, the board, the race, the candidate pool and the receipt disclosure can
 * all share one `GET /api/retrieval/events/{id}` instead of each asking again.
 * A failed read is forgotten, so the next reader tries again.
 */
export function RetrievalEventsProvider({ children }: { children: ReactNode }) {
  const [store] = useState<Store>(() => new Map());
  return <RetrievalEventsContext.Provider value={store}>{children}</RetrievalEventsContext.Provider>;
}

/** Reads a saved search through the shared store; without a provider, each call reads. */
export function useRetrievalEventReader(): (searchEventId: string) => Promise<RetrievalRunResponse> {
  const store = useContext(RetrievalEventsContext);
  return useCallback((searchEventId: string) => {
    if (!store) return api.retrievalEvent(searchEventId);
    const kept = store.get(searchEventId);
    if (kept) return kept;
    const pending = api.retrievalEvent(searchEventId);
    store.set(searchEventId, pending);
    pending.catch(() => {
      if (store.get(searchEventId) === pending) store.delete(searchEventId);
    });
    if (store.size > KEPT_EVENTS) store.delete(store.keys().next().value as string);
    return pending;
  }, [store]);
}

export type RetrievalEventRead =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; record: RetrievalRunResponse };

/** One saved search's record, or null when there is no search to read. */
export function useRetrievalEvent(searchEventId: string | null | undefined): RetrievalEventRead | null {
  const read = useRetrievalEventReader();
  const [settled, setSettled] = useState<{ id: string; value: RetrievalEventRead } | null>(null);
  useEffect(() => {
    if (!searchEventId) return undefined;
    let active = true;
    read(searchEventId).then(
      (record) => { if (active) setSettled({ id: searchEventId, value: { status: "ready", record } }); },
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : "The saved search could not be read.";
        if (active) setSettled({ id: searchEventId, value: { status: "error", message } });
      },
    );
    return () => { active = false; };
  }, [read, searchEventId]);
  if (!searchEventId) return null;
  return settled?.id === searchEventId ? settled.value : { status: "loading" };
}
