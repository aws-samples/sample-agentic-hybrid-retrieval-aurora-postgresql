import { useEffect, useState } from "react";
import { api } from "../../api";
import type { SavedSupportRead } from "./savedSupport";

/**
 * The answer check's saved quotes for one run, read once while its record is open.
 *
 * A read that is still going or has failed leaves the page showing a suggested line, never
 * a saved one, so a failure costs the reader nothing but the label.
 */
export function useSavedSupport(agentRunId: string): SavedSupportRead {
  const [read, setRead] = useState<{ runId: string; read: SavedSupportRead } | null>(null);
  useEffect(() => {
    let current = true;
    api
      .savedSupport(agentRunId)
      .then((body) => {
        if (!current) return;
        if (body.agent_run_id !== agentRunId) {
          setRead({ runId: agentRunId, read: { status: "failed" } });
          return;
        }
        const quotesByNumber = new Map(body.citations.map((item) => [item.number, item.quotes]));
        setRead({ runId: agentRunId, read: { status: "ready", quotesByNumber } });
      })
      .catch(() => {
        if (current) setRead({ runId: agentRunId, read: { status: "failed" } });
      });
    return () => {
      current = false;
    };
  }, [agentRunId]);
  // A read belongs to the run it asked about; another run's quotes are never this run's.
  return read?.runId === agentRunId ? read.read : { status: "pending" };
}
