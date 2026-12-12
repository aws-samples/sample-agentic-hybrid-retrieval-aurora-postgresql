import type { LabOutcome } from "./labOutcome";
import type { LabStateRecord } from "./types";

/**
 * Labs whose results wait for their start. Labs 2 and 3 ship repaired and get
 * their fault when started, so before that their searches run the reference
 * answer and would give the exercise away. Lab 1's fault is installed when the
 * workshop opens, so its results never wait.
 */
const OPENS_AT_START = new Set([2, 3]);

/** The saved search's own record, as far as it has been read. */
export type SearchRecordRead =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; occurredAt: string | null; sqlDigest: string | null };

export type LabGateStatus =
  | "checking"
  | "unavailable"
  | "not_started"
  | "incomplete"
  | "unreadable"
  | "untimed"
  | "predates"
  | "earlier_sql"
  | "not_applied"
  | "unrepaired"
  | "later_lab_hides"
  | "verified";

export interface LabGate {
  labId: number;
  status: LabGateStatus;
  /** Whether the lab's results, ranking, details and agent action may show. */
  open: boolean;
  /** Whether this search may be called a verified repair. */
  verified: boolean;
  /** Whether the search belongs to an earlier attempt or to SQL Aurora no longer runs. */
  historical: boolean;
  /** Whether the terminal saved a completion that still matches this lab. */
  completed: boolean;
}

export interface LabGateInput {
  labId: number;
  /** The page's one `GET /api/labs/state` read; null while it is in flight or failed. */
  labStates: LabStateRecord[] | null;
  failed: boolean;
  /** The participant SQL Aurora runs now, from the same read. */
  appliedSqlDigest: string | null;
  search: SearchRecordRead;
  /** Whether the response itself shows the repair: its graded outcome is `fixed`. */
  repaired: boolean;
}

/** Whether a completed lab's proof searched on this SQL, which a later lab's start can replace. */
function ranProvedSql(record: LabStateRecord, sqlDigest: string | null): boolean {
  return Boolean(record.completed_at && sqlDigest && record.proved_search_sql_sha256?.includes(sqlDigest));
}

/**
 * Whether a completed Lab 1's result can be hidden by Lab 2's fault: Lab 2 has
 * started and Aurora does not run its repair yet.
 */
function laterLabHides(record: LabStateRecord, labStates: LabStateRecord[]): boolean {
  if (record.lab_id !== 1 || !record.completed_at) return false;
  const next = labStates.find((item) => item.lab_id === 2);
  return next?.entry_state === "started" && next.database_state !== "applied";
}

function decide(
  { labId, labStates, failed, appliedSqlDigest, search, repaired }: LabGateInput,
): { status: LabGateStatus; open: boolean; record?: LabStateRecord } {
  const waits = OPENS_AT_START.has(labId);
  if (failed) return { status: "unavailable", open: !waits };
  if (!labStates) return { status: "checking", open: !waits };
  const record = labStates.find((item) => item.lab_id === labId);
  if (!record) return { status: "unavailable", open: !waits };
  if (record.entry_state === "unreadable") return { status: "unreadable", open: !waits, record };
  if (waits && record.entry_state !== "started") {
    return { status: record.entry_state === "incomplete" ? "incomplete" : "not_started", open: false, record };
  }
  if (search.status === "loading") return { status: "checking", open: true, record };
  const occurred = search.status === "ready" && search.occurredAt ? Date.parse(search.occurredAt) : NaN;
  const started = record.started_at ? Date.parse(record.started_at) : NaN;
  if (search.status === "error" || !Number.isFinite(occurred) || (waits && !Number.isFinite(started))) {
    return { status: "untimed", open: true, record };
  }
  if (Number.isFinite(started) && occurred < started) return { status: "predates", open: true, record };
  if (appliedSqlDigest && search.sqlDigest !== appliedSqlDigest && !ranProvedSql(record, search.sqlDigest)) {
    return { status: "earlier_sql", open: true, record };
  }
  if (!repaired) {
    return { status: laterLabHides(record, labStates) ? "later_lab_hides" : "unrepaired", open: true, record };
  }
  if (record.database_state !== "applied") return { status: "not_applied", open: true, record };
  if (record.source_state !== "solved") return { status: "unrepaired", open: true, record };
  return { status: "verified", open: true, record };
}

/**
 * The one decision Shop and Playground make about a lab's search: whether its
 * results may show, and whether it may be called a verified repair.
 *
 * Verification needs positive evidence on every count: the lab started, the
 * search ran after that start and on the SQL Aurora runs now, the saved file
 * is applied and holds a repair, and the response shows it. A good-looking
 * result alone is never enough, because before Lab 2 starts the shipped
 * reference answer produces exactly that result.
 */
export function labGate(input: LabGateInput): LabGate {
  const { status, open, record } = decide(input);
  return {
    labId: input.labId,
    status,
    open,
    verified: status === "verified",
    historical: status === "predates" || status === "earlier_sql",
    completed: Boolean(record?.completed_at),
  };
}

/** What a lab's ranking exercise is called before it is ready, by lab. */
const EXERCISE_NAME: Record<number, string> = { 2: "ranking exercise", 3: "agent exercise" };

export interface LabGateCopy {
  status: string;
  title: string;
  detail: string;
}

/**
 * The words for a gate that is not verified, shared so Shop's card and the
 * Playground say the same thing about the same search.
 */
export function labGateCopy(gate: LabGate, labNumber: number): LabGateCopy {
  const lab = `Lab ${labNumber}`;
  const exercise = EXERCISE_NAME[labNumber] ?? "exercise";
  const status = `${lab} / ${gate.completed ? "Complete" : "Not checked"}`;
  switch (gate.status) {
    case "checking":
      return {
        status: `${lab} / Not checked`,
        title: "Checking the exercise state",
        detail: gate.open ? `Checking this search against ${lab}’s current state.` : `Checking whether ${lab} has started.`,
      };
    case "unavailable":
      return { status: `${lab} / Not checked`, title: "Exercise state unavailable", detail: "Retry the state check before treating this search as a repair." };
    case "not_started":
      return {
        status: `${lab} / Not started`,
        title: `The ${exercise} is next`,
        detail: `Finish Lab ${labNumber - 1} and prepare ${lab} in the guide. This request shows its results once ${lab} has started.`,
      };
    case "incomplete":
      return {
        status: `${lab} / Preparation incomplete`,
        title: `Finish preparing the ${exercise}`,
        detail: "Run the guide’s preparation command again. It resumes where it stopped and keeps your edits.",
      };
    case "unreadable":
      return {
        status: `${lab} / Not checked`,
        title: `${lab}’s start record cannot be read`,
        detail: "Check the lab status in the Code Editor terminal. It names the one fix, which keeps your edits.",
      };
    case "untimed":
      return { status, title: "Search timing not verified", detail: "Search again to record a result for this exercise. This saved result cannot verify your repair yet." };
    case "predates":
      return { status, title: `This search predates ${lab}`, detail: `It is a record from before ${lab}’s latest start. Search again with the same request and filters to inspect the exercise you started.` };
    case "earlier_sql":
      return { status, title: "This search ran earlier SQL", detail: "Aurora now runs SQL you applied after this search. Search again with the same request and filters to see what it returns now." };
    case "not_applied":
      return { status, title: "Your saved SQL is not applied yet", detail: "Aurora still runs the SQL from before your latest edit. Apply your saved file as the guide shows, then search again." };
    case "unrepaired":
      return { status, title: "Not verified yet", detail: "This search does not show a repair of your saved SQL yet." };
    case "later_lab_hides":
      return {
        status: `${lab} / Complete`,
        title: `${lab} is complete`,
        detail: "Lab 2’s ranking fault can hide a correct Lab 1 repair, so this search can miss the listing Alex requested until Lab 2 is repaired and applied. Continue in the Lab 2 guide.",
      };
    default:
      return { status: `${lab} / Verified in this search`, title: "Repair verified", detail: "" };
  }
}

/**
 * The lab banner the gate allows: nothing while the lab is closed, a historical
 * label for an earlier attempt's search, only "Checking" until the gate can
 * decide, and never "verified" for a good result the gate cannot verify.
 */
export function gatedOutcome(outcome: LabOutcome | null, gate: LabGate, labNumber: number): LabOutcome | null {
  if (!outcome || !gate.open) return null;
  const copy = labGateCopy(gate, labNumber);
  if (gate.historical) return { tone: "ready", label: "Earlier search", title: copy.title, detail: copy.detail };
  // Any verdict shown before the search's record is read could be withdrawn when it
  // arrives, as a reproduced fault is once the record shows it ran earlier SQL.
  if (gate.status === "checking") return { tone: "ready", label: "Checking", title: copy.title, detail: copy.detail };
  if (gate.status === "later_lab_hides") return { tone: "ready", label: `Lab ${labNumber} complete`, title: copy.title, detail: copy.detail };
  if (outcome.tone !== "fixed" || gate.verified) return outcome;
  return { tone: "ready", label: "Not verified yet", title: copy.title, detail: copy.detail };
}
