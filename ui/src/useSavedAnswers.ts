import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import type { SavedAnswersResponse } from "./types";

export type SavedAnswersRead =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; answers: SavedAnswersResponse };

/**
 * This browser's newest saved Ask Mosaic answer for each Lab 3 product, read once.
 *
 * A read that is still going is `loading`, never `failed`, so a slow Aurora read does not
 * look like a broken page. `retry` asks again after a failure.
 */
export function useSavedAnswers(): { read: SavedAnswersRead; retry: () => void } {
  const [read, setRead] = useState<SavedAnswersRead>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setRead({ status: "loading" });
    api
      .savedAnswers()
      .then((answers) => {
        if (current) setRead({ status: "ready", answers });
      })
      .catch(() => {
        if (current) setRead({ status: "failed" });
      });
    return () => {
      current = false;
    };
  }, [attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { read, retry };
}
