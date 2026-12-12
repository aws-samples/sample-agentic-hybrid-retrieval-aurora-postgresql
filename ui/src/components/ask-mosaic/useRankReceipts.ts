import { useEffect, useMemo, useRef, useState } from "react";
import { useCandidateSummaryReader, useRetrievalEventReader } from "../../retrievalEvents";
import type { RetrievalRunResponse } from "../../types";
import { pickName } from "./comparison";
import { ROW_LIMIT, rowsFromReceipt } from "./rankRows";

export type ReceiptState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; receipt: RetrievalRunResponse };

/**
 * Reads each saved search the answer ran, by its retrieval run id, and the
 * names of the products at the top of each. `/api/retrieval/events/{id}` holds
 * the rows the database wrote while it fused, which is what the ranks and bars
 * print. Nothing is requested until `enabled`, so Builder view off costs nothing.
 */
export function useRankReceipts(runIds: string[], enabled: boolean, known: Map<number, string>) {
  const key = runIds.join(",");
  const [receipts, setReceipts] = useState<Record<string, ReceiptState>>({});
  const [fetchedNames, setFetchedNames] = useState<Map<number, string>>(new Map());
  const readEvent = useRetrievalEventReader();

  useEffect(() => {
    if (!enabled) return undefined;
    let current = true;
    const ids = key ? key.split(",") : [];
    setReceipts(Object.fromEntries(ids.map((id) => [id, { status: "loading" } as ReceiptState])));
    for (const id of ids) {
      readEvent(id).then(
        (receipt) => {
          if (current) setReceipts((all) => ({ ...all, [id]: { status: "ready", receipt } }));
        },
        () => {
          if (current) setReceipts((all) => ({ ...all, [id]: { status: "error" } }));
        },
      );
    }
    return () => { current = false; };
  }, [enabled, key, readEvent]);

  // Names to read, by the search that recorded them: a search's own candidates are
  // what its summary batch may return.
  const missing = useMemo(() => {
    const wanted = new Map<string, number[]>();
    for (const [runId, state] of Object.entries(receipts)) {
      if (state.status !== "ready") continue;
      const ids = rowsFromReceipt(state.receipt, new Map(), ROW_LIMIT)
        .map((row) => row.productId)
        .filter((id) => !known.has(id) && !fetchedNames.has(id));
      if (ids.length) wanted.set(runId, [...new Set(ids)].sort((a, b) => a - b));
    }
    return wanted;
  }, [receipts, known, fetchedNames]);

  const requested = useRef(new Set<number>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const readSummaries = useCandidateSummaryReader();
  useEffect(() => {
    for (const [runId, ids] of missing) {
      const unread = ids.filter((id) => !requested.current.has(id));
      if (!unread.length) continue;
      for (const id of unread) requested.current.add(id);
      readSummaries(runId, unread).then(
        (products) => {
          if (!mounted.current) return;
          setFetchedNames((all) => {
            const next = new Map(all);
            for (const product of products) next.set(product.product_id, pickName(product));
            return next;
          });
        },
        () => {
          // A name that cannot be read is printed as the listing id instead.
        },
      );
    }
  }, [missing, readSummaries]);

  const names = useMemo(() => new Map([...fetchedNames, ...known]), [fetchedNames, known]);
  return { receipts, names };
}
