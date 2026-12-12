import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { ProductSummary, RetrievalRunResponse } from "./types";

interface Store {
  events: Map<string, Promise<RetrievalRunResponse>>;
  /** Catalog summaries of each search's own candidates, by search, then product. */
  products: Map<string, Map<number, Promise<ProductSummary>>>;
}

/**
 * Saved searches kept per session. A participant runs tens of searches in a
 * workshop; the cap only stops a long-open tab from holding every record.
 */
const KEPT_EVENTS = 64;

const RetrievalEventsContext = createContext<Store | null>(null);

function keep<V>(map: Map<string, V>, key: string, value: V) {
  map.set(key, value);
  if (map.size > KEPT_EVENTS) map.delete(map.keys().next().value as string);
}

/**
 * One read of each saved search, and of its candidates' summaries, for
 * everything below it.
 *
 * A search's record never changes once its response has returned, so Shop's
 * card and board, the Playground's race, glance, candidate pool and receipt
 * disclosure share one `GET /api/retrieval/events/{id}` instead of each asking
 * again. A failed read is forgotten, so the next reader tries again. Nested
 * providers share the outermost store, so a page can carry its own provider and
 * still reuse what the app above it has read.
 */
export function RetrievalEventsProvider({ children }: { children: ReactNode }) {
  const outer = useContext(RetrievalEventsContext);
  const [store] = useState<Store>(() => outer ?? { events: new Map(), products: new Map() });
  return <RetrievalEventsContext.Provider value={store}>{children}</RetrievalEventsContext.Provider>;
}

/** Reads a saved search through the shared store; without a provider, each call reads. */
export function useRetrievalEventReader(): (searchEventId: string) => Promise<RetrievalRunResponse> {
  const store = useContext(RetrievalEventsContext);
  return useCallback((searchEventId: string) => {
    if (!store) return api.retrievalEvent(searchEventId);
    const kept = store.events.get(searchEventId);
    if (kept) return kept;
    const pending = api.retrievalEvent(searchEventId);
    keep(store.events, searchEventId, pending);
    pending.catch(() => {
      if (store.events.get(searchEventId) === pending) store.events.delete(searchEventId);
    });
    return pending;
  }, [store]);
}

/**
 * Reads catalog summaries of a search's own candidates, asking only for the ones
 * not read yet, in one batch. Products come back in the order asked.
 */
export function useCandidateSummaryReader(): (searchEventId: string, productIds: number[]) => Promise<ProductSummary[]> {
  const store = useContext(RetrievalEventsContext);
  return useCallback(async (searchEventId: string, productIds: number[]) => {
    if (!productIds.length) return [];
    if (!store) return (await api.retrievalEventProducts(searchEventId, productIds)).products;
    let known = store.products.get(searchEventId);
    if (!known) {
      known = new Map();
      keep(store.products, searchEventId, known);
    }
    const kept = known;
    const unread = [...new Set(productIds)].filter((id) => !kept.has(id));
    if (unread.length) {
      const batch = api.retrievalEventProducts(searchEventId, unread)
        .then(({ products }) => new Map(products.map((product) => [product.product_id, product])));
      for (const id of unread) {
        const one = batch.then((products) => {
          const product = products.get(id);
          if (!product) throw new Error(`Search ${searchEventId} returned no summary for product ${id}.`);
          return product;
        });
        kept.set(id, one);
        one.catch(() => {
          if (kept.get(id) === one) kept.delete(id);
        });
      }
    }
    return Promise.all(productIds.map((id) => kept.get(id) as Promise<ProductSummary>));
  }, [store]);
}

export type RetrievalEventRead =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; record: RetrievalRunResponse };

/**
 * One saved search's record, or null when there is no search to read.
 *
 * A change of `refreshKey` asks again. A record already read comes from the
 * store without a request; only a failed read, which the store forgot, is sent
 * again, which is what lets a retry elsewhere on the page recover this one too.
 */
export function useRetrievalEvent(
  searchEventId: string | null | undefined,
  refreshKey: string | number = "",
): RetrievalEventRead | null {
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
  }, [read, searchEventId, refreshKey]);
  if (!searchEventId) return null;
  return settled?.id === searchEventId ? settled.value : { status: "loading" };
}
