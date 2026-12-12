import { describe, expect, it } from "vitest";
import { gatedOutcome, labGate, labGateCopy, type LabGateInput } from "./labGate";
import type { LabOutcome } from "./labOutcome";
import type { LabStateRecord } from "./types";

const STARTED = "2026-12-12T10:00:00Z";
const AFTER = "2026-12-12T10:05:00Z";
const BEFORE = "2026-12-12T09:55:00Z";
const APPLIED = "a".repeat(64);
const EARLIER = "b".repeat(64);

function lab(labId: number, overrides: Partial<LabStateRecord> = {}): LabStateRecord {
  return {
    lab_id: labId,
    source_state: "solved",
    database_state: "applied",
    detail: "",
    entry_state: labId === 1 ? null : "started",
    started_at: STARTED,
    completed_at: null,
    next_step: null,
    ...overrides,
  };
}

function input(overrides: Partial<LabGateInput> = {}): LabGateInput {
  return {
    labId: 2,
    labStates: [lab(1), lab(2)],
    failed: false,
    appliedSqlDigest: APPLIED,
    search: { status: "ready", occurredAt: AFTER, sqlDigest: APPLIED },
    repaired: true,
    ...overrides,
  };
}

const fixed: LabOutcome = { tone: "fixed", label: "Repair verified", title: "Fusion now respects source rank", detail: "d" };
const broken: LabOutcome = { tone: "broken", label: "Issue reproduced", title: "Combining scores ignores each search position", detail: "d" };

describe("labGate: Lab 2 opens only on positive evidence that it started", () => {
  it.each([
    ["pending", input({ labStates: null }), "checking"],
    ["failed", input({ labStates: null, failed: true }), "unavailable"],
    ["no record for the lab", input({ labStates: [lab(1)] }), "unavailable"],
    ["not started", input({ labStates: [lab(2, { entry_state: "not_started", started_at: null })] }), "not_started"],
    ["interrupted", input({ labStates: [lab(2, { entry_state: "incomplete" })] }), "incomplete"],
    ["an entry state it does not know", input({ labStates: [lab(2, { entry_state: null })] }), "not_started"],
    ["its start record is unreadable", input({ labStates: [lab(2, { entry_state: "unreadable", started_at: null })] }), "unreadable"],
  ] as const)("keeps results, details and the agent action closed when %s", (_name, value, status) => {
    const gate = labGate(value);
    expect(gate.status).toBe(status);
    expect(gate.open).toBe(false);
    expect(gate.verified).toBe(false);
  });

  it("opens and verifies a current search of the applied, repaired SQL", () => {
    const gate = labGate(input());
    expect(gate).toMatchObject({ status: "verified", open: true, verified: true, historical: false, completed: false });
  });

  it("verifies a completed lab's current search and says it is complete", () => {
    const gate = labGate(input({ labStates: [lab(2, { completed_at: AFTER })] }));
    expect(gate).toMatchObject({ status: "verified", verified: true, completed: true });
  });
});

describe("labGate: a search counts only for the current attempt and the SQL Aurora runs", () => {
  it.each([
    ["still being read", { status: "loading" } as const, "checking", false],
    ["unreadable", { status: "error" } as const, "untimed", false],
    ["without a time", { status: "ready", occurredAt: null, sqlDigest: APPLIED } as const, "untimed", false],
    ["from before a restart", { status: "ready", occurredAt: BEFORE, sqlDigest: APPLIED } as const, "predates", true],
    ["of SQL replaced since (reapplied)", { status: "ready", occurredAt: AFTER, sqlDigest: EARLIER } as const, "earlier_sql", true],
    ["that names no SQL while Aurora names one", { status: "ready", occurredAt: AFTER, sqlDigest: null } as const, "earlier_sql", true],
  ])("opens but does not verify a search %s", (_name, search, status, historical) => {
    const gate = labGate(input({ search }));
    expect(gate.status).toBe(status);
    expect(gate.open).toBe(true);
    expect(gate.verified).toBe(false);
    expect(gate.historical).toBe(historical);
  });

  // Lab 2's start applies both SQL files, so Lab 1's own verified search no longer
  // matches the SQL Aurora runs once Lab 1 has handed off.
  it("still verifies a completed lab's search on the SQL its proof searched on", () => {
    const completed = lab(1, { completed_at: AFTER, proved_search_sql_sha256: [EARLIER] });
    const search = { status: "ready", occurredAt: AFTER, sqlDigest: EARLIER } as const;
    expect(labGate(input({ labId: 1, labStates: [completed], search }))).toMatchObject({ status: "verified", completed: true });
  });

  it.each([
    ["a lab not completed", lab(1, { proved_search_sql_sha256: [EARLIER] })],
    ["SQL its proof did not search on", lab(1, { completed_at: AFTER, proved_search_sql_sha256: ["c".repeat(64)] })],
  ])("keeps a search of replaced SQL historical for %s", (_name, record) => {
    const search = { status: "ready", occurredAt: AFTER, sqlDigest: EARLIER } as const;
    expect(labGate(input({ labId: 1, labStates: [record], search })).status).toBe("earlier_sql");
  });

  // Measured on dev Aurora: after Lab 1's hand-off, Lab 2's fault in Aurora drops the
  // Logitech from a fresh Lab 1 search, which then told a finished lab to repair LAB1.
  describe("a completed Lab 1 under Lab 2's fault", () => {
    const completed = lab(1, { completed_at: AFTER, proved_search_sql_sha256: [EARLIER] });
    const lab2 = (overrides: Partial<LabStateRecord>) => lab(2, { entry_state: "started", ...overrides });

    it.each([
      ["started and broken", lab2({ source_state: "broken", database_state: "stale" })],
      ["repaired but not applied", lab2({ database_state: "stale" })],
    ])("names Lab 1 complete and Lab 2 as the next step when Lab 2 is %s", (_name, second) => {
      const gate = labGate(input({ labId: 1, labStates: [completed, second], repaired: false }));
      expect(gate).toMatchObject({ status: "later_lab_hides", open: true, verified: false, historical: false });
      expect(labGateCopy(gate, 1)).toMatchObject({ title: "Lab 1 is complete" });
      expect(labGateCopy(gate, 1).detail).toContain("Lab 2’s ranking fault can hide a correct Lab 1 repair");
      expect(gatedOutcome(broken, gate, 1)).toMatchObject({ tone: "ready", label: "Lab 1 complete", title: "Lab 1 is complete" });
    });

    it.each([
      ["Lab 1 is not completed", [lab(1), lab2({ database_state: "stale" })]],
      ["Lab 2 is repaired and applied", [completed, lab2({})]],
      ["Lab 2 has not started", [completed, lab(2, { entry_state: "not_started", started_at: null })]],
    ])("reads a missing result as unrepaired when %s", (_name, labStates) => {
      expect(labGate(input({ labId: 1, labStates, repaired: false })).status).toBe("unrepaired");
    });
  });

  it("refuses a time it cannot read for a lab that opens at its start", () => {
    expect(labGate(input({ labStates: [lab(2, { started_at: null })] })).status).toBe("untimed");
  });

  it("does not verify a saved file Aurora has not applied (stale)", () => {
    const gate = labGate(input({ labStates: [lab(2, { database_state: "stale" })] }));
    expect(gate).toMatchObject({ status: "not_applied", open: true, verified: false });
  });

  it("does not verify a search whose response does not show the repair", () => {
    expect(labGate(input({ repaired: false })).status).toBe("unrepaired");
  });

  it("does not verify when the saved source no longer holds a repair", () => {
    const gate = labGate(input({ appliedSqlDigest: null, search: { status: "ready", occurredAt: AFTER, sqlDigest: null }, labStates: [lab(2, { source_state: "broken" })] }));
    expect(gate).toMatchObject({ status: "unrepaired", verified: false });
  });

  it("compares no SQL when Aurora holds no applied record", () => {
    const gate = labGate(input({ appliedSqlDigest: null, search: { status: "ready", occurredAt: AFTER, sqlDigest: null } }));
    expect(gate.status).toBe("verified");
  });
});

describe("labGate: Lab 1 shows its results throughout, and verifies on the same evidence", () => {
  const lab1 = (overrides: Partial<LabGateInput> = {}) => input({ labId: 1, ...overrides });

  it.each([
    ["pending", lab1({ labStates: null }), "checking"],
    ["failed", lab1({ labStates: null, failed: true }), "unavailable"],
  ] as const)("keeps results open but unverified when the state read is %s", (_name, value, status) => {
    expect(labGate(value)).toMatchObject({ status, open: true, verified: false });
  });

  it("keeps results open but unverified when its own start record is unreadable", () => {
    const gate = labGate(lab1({ labStates: [lab(1, { entry_state: "unreadable", started_at: null })] }));
    expect(gate).toMatchObject({ status: "unreadable", open: true, verified: false });
    expect(labGateCopy(gate, 1).title).toBe("Lab 1’s start record cannot be read");
  });

  it("needs no start time, since its fault is installed when the workshop opens", () => {
    expect(labGate(lab1({ labStates: [lab(1, { started_at: null })] })).status).toBe("verified");
  });

  it("treats a search from before a restart as historical", () => {
    const gate = labGate(lab1({ search: { status: "ready", occurredAt: BEFORE, sqlDigest: APPLIED } }));
    expect(gate).toMatchObject({ status: "predates", historical: true, verified: false });
  });
});

describe("gatedOutcome: the banner never says more than the gate", () => {
  it("hides the banner while the lab is closed", () => {
    expect(gatedOutcome(fixed, labGate(input({ labStates: [lab(2, { entry_state: "not_started" })] })), 2)).toBeNull();
    expect(gatedOutcome(broken, labGate(input({ failed: true, labStates: null })), 2)).toBeNull();
  });

  it("keeps a verified repair and a reproduced fault as they are", () => {
    expect(gatedOutcome(fixed, labGate(input()), 2)).toBe(fixed);
    expect(gatedOutcome(broken, labGate(input({ repaired: false })), 2)).toBe(broken);
  });

  it("downgrades a good result the gate cannot verify", () => {
    const outcome = gatedOutcome(fixed, labGate(input({ labStates: [lab(2, { database_state: "stale" })] })), 2);
    expect(outcome?.tone).toBe("ready");
    expect(outcome?.label).toBe("Not verified yet");
    expect(outcome?.title).not.toBe(fixed.title);
  });

  it("labels an earlier attempt's search as historical, whatever it shows", () => {
    const gate = labGate(input({ search: { status: "ready", occurredAt: BEFORE, sqlDigest: APPLIED }, repaired: false }));
    expect(gatedOutcome(broken, gate, 2)).toMatchObject({ tone: "ready", label: "Earlier search", title: "This search predates Lab 2" });
  });

  // Measured on dev Aurora: a faulted Lab 1 search read as "Issue reproduced" for four
  // seconds, then as "This search ran earlier SQL" once its record arrived.
  it("says only that it is checking while the state or the search record is read, whatever the result shows", () => {
    for (const gate of [
      labGate(input({ labId: 1, labStates: null })),
      labGate(input({ labId: 1, search: { status: "loading" } })),
    ]) {
      expect(gatedOutcome(broken, gate, 1)).toMatchObject({ tone: "ready", label: "Checking", title: "Checking the exercise state" });
      expect(gatedOutcome(fixed, gate, 1)).toMatchObject({ tone: "ready", label: "Checking" });
    }
  });

  it("keeps Lab 1's reproduced fault visible when the state cannot be read", () => {
    expect(gatedOutcome(broken, labGate(input({ labId: 1, labStates: null, failed: true })), 1)).toBe(broken);
  });
});

describe("labGateCopy", () => {
  it("names a retry for a failed read and the guide's next step before a start", () => {
    expect(labGateCopy(labGate(input({ failed: true, labStates: null })), 2).title).toBe("Exercise state unavailable");
    expect(labGateCopy(labGate(input({ labStates: [lab(2, { entry_state: "not_started" })] })), 2)).toMatchObject({
      status: "Lab 2 / Not started",
      title: "The ranking exercise is next",
    });
    expect(labGateCopy(labGate(input({ labStates: [lab(2, { entry_state: "incomplete" })] })), 2).status).toBe("Lab 2 / Preparation incomplete");
  });

  it("tells reapplied SQL apart from a restart", () => {
    const reapplied = labGateCopy(labGate(input({ search: { status: "ready", occurredAt: AFTER, sqlDigest: EARLIER } })), 2);
    const restarted = labGateCopy(labGate(input({ search: { status: "ready", occurredAt: BEFORE, sqlDigest: APPLIED } })), 2);
    expect(reapplied.title).toBe("This search ran earlier SQL");
    expect(restarted.title).toBe("This search predates Lab 2");
  });
});
