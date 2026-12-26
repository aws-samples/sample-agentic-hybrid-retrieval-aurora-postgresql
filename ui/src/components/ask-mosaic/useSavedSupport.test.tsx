// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import type { SavedSupportResponse } from "../../types";
import { useSavedSupport } from "./useSavedSupport";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Every value the hook returned, render by render, as `run:status`. */
function probe() {
  const seen: string[] = [];
  function Probe({ runId }: { runId: string }) {
    const read = useSavedSupport(runId);
    seen.push(`${runId}:${read.status}`);
    return null;
  }
  return { seen, Probe };
}

describe("useSavedSupport", () => {
  it("rejects a result whose own run id disagrees with the request", async () => {
    vi.spyOn(api, "savedSupport").mockResolvedValue({
      agent_run_id: "other-run",
      citations: [{ number: 1, quotes: ["90W charging over one cable"] }],
    });
    const { seen, Probe } = probe();
    render(<Probe runId="run-a" />);
    await act(async () => {});
    expect(seen).not.toContain("run-a:ready");
    expect(seen.at(-1)).toBe("run-a:failed");
  });

  it("never hands one run's quotes to another, not even for one render", async () => {
    const quotes = (runId: string): SavedSupportResponse => ({
      agent_run_id: runId,
      citations: [{ number: 1, quotes: ["90W charging over one cable"] }],
    });
    vi.spyOn(api, "savedSupport").mockImplementation((runId) => (
      runId === "run-a" ? Promise.resolve(quotes("run-a")) : new Promise(() => {})
    ));
    const { seen, Probe } = probe();
    const { rerender } = render(<Probe runId="run-a" />);
    await act(async () => {});
    expect(seen.at(-1)).toBe("run-a:ready");

    rerender(<Probe runId="run-b" />);

    expect(seen.filter((entry) => entry.startsWith("run-b"))).not.toContain("run-b:ready");
    expect(seen.at(-1)).toBe("run-b:pending");
  });
});
