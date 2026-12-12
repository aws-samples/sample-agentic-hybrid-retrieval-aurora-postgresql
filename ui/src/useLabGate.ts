import { labGate, type LabGate, type SearchRecordRead } from "./labGate";
import { useRetrievalEvent, type RetrievalEventRead } from "./retrievalEvents";
import type { LabStatesResult } from "./useLabStates";

function searchRecord(read: RetrievalEventRead | null): SearchRecordRead {
  if (!read || read.status === "loading") return { status: "loading" };
  if (read.status === "error") return { status: "error" };
  const digest = read.record.run.diagnostics?.search_sql_sha256;
  return {
    status: "ready",
    occurredAt: read.record.run.occurred_at ?? null,
    sqlDigest: typeof digest === "string" ? digest : null,
  };
}

/**
 * The lab gate for one search, from the page's one lab-state read and the
 * shared read of the search's own record. Null when the search is no lab's.
 */
export function useLabGate(
  labId: number | null,
  searchEventId: string | null | undefined,
  repaired: boolean,
  labState: LabStatesResult,
): LabGate | null {
  // A retried state read asks again for a search record whose last read failed.
  const attempt = labState.labStates ? "read" : labState.failed ? "failed" : "reading";
  const event = useRetrievalEvent(labId ? searchEventId : null, attempt);
  if (!labId) return null;
  return labGate({
    labId,
    labStates: labState.labStates,
    failed: labState.failed,
    appliedSqlDigest: labState.appliedSqlDigest,
    search: searchEventId ? searchRecord(event) : { status: "error" },
    repaired,
  });
}
