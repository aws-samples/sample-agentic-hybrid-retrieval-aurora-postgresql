import { useEffect, useState } from "react";
import { api } from "./api";
import type { LabStateRecord, LabStateResponse } from "./types";

export interface LabStatesResult {
  /**
   * Null before the first read settles, and again once a new one has started.
   *
   * `LabRail` renders this as "not checked" rather than guessing a verdict, which is why a failed read (see `failed` below)
   * also clears it instead of leaving a stale value on screen.
   */
  labStates: LabStateRecord[] | null;
  /** The participant SQL Aurora runs now, from the same read; null when unknown or unread. */
  appliedSqlDigest: string | null;
  /**
   * Whether the most recently settled read failed.
   *
   * Kept apart from `labStates` being null, which is also the ordinary state
   * while a request is in flight. A caller that needs to tell "still loading"
   * from "the read failed" -- rather than rendering both as "not checked" --
   * reads this.
   */
  failed: boolean;
  /** Starts a new read after a failed one, for a visible retry control. */
  retry: () => void;
}

/**
 * `GET /api/labs/state`, the one cheap, side-effect-free read every surface
 * that shows lab progress polls.
 *
 * Cheap and side-effect free on the service side too: it reads marker blocks
 * off disk and asks Aurora what two functions currently contain, spending no
 * retrieval. `LabRail` re-reads it after a new run or a completion proof by
 * changing `refreshKey`, which starts a new read the same way a changed
 * `missionId` does -- callers that need both fold them into one key.
 *
 * The `active` flag, not a request-version counter, is what guards against a
 * StrictMode double-invoke or an unmount racing a slow read: this hook only
 * ever has one read in flight per key, so there is nothing for a second read
 * to race except its own effect's cleanup.
 */
export function useLabStates(refreshKey: string | number = ""): LabStatesResult {
  const [value, setValue] = useState<LabStateResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [settledKey, setSettledKey] = useState("");
  const key = `${refreshKey}:${attempt}`;

  useEffect(() => {
    let active = true;
    api
      .labsState()
      .then((response) => {
        if (!active) return;
        setSettledKey(key);
        setValue(response);
        setFailed(false);
      })
      .catch(() => {
        if (!active) return;
        setSettledKey(key);
        setValue(null);
        setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [key]);

  const retry = () => {
    setFailed(false);
    setAttempt((count) => count + 1);
  };

  const current = settledKey === key ? value : null;
  return {
    labStates: current?.labs ?? null,
    appliedSqlDigest: current?.applied_search_sql_sha256 ?? null,
    failed: settledKey === key && failed,
    retry,
  };
}
