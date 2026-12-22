# DAT410-R Mosaic - Presenter brief

> This brief is for the presenters and room support who deliver the workshop at an
> event. To run Mosaic on your own, start with the [README](README.md) and
> [Run Mosaic in your own account](docs/run-in-your-own-account.md).

Help Alex choose headphones, a monitor and a chair for his home office.
Participants repair SQL retrieval and ranking, then build the Retrieval agent, a Strands agent that
uses that SQL to answer with sources. Follow the participant's Workshop Studio
guide; it keeps required actions visible and reference material collapsed.

Event preflight, publication and release gates belong to the separate Workshop Studio
content repository that packages the event. This brief is for delivery, not a second
runbook. Own-account runs are not a delivery
mode: [Run Mosaic in your own account](docs/run-in-your-own-account.md) is a
self-service page, and facilitators do not support it.

## Run the hour

| Time | Work | Evidence to inspect |
|---|---|---|
| 0–15 | Presenter introduction, then prepared tools | Alex's need, one saved search and the three searches |
| 15–30 | Lab 1: Retrieve - Debug hybrid search | The missing listing returns through fuzzy matching; filters hold |
| 30–42 | Lab 2: Rank and rerank - Tune rank fusion and reranking | Contributions vary with position; judged comparisons support a tuning decision |
| 42–60 | Lab 3: Reason - Build and deploy the Retrieval agent, including completion | Three focused searches, comparison, sources, changed requirement and original-run proof |

The [mission manifest](data/evals/mosaic_labs_missions.json) owns the timing,
exact requests, filters, targets and assertions. Protect its **45-minute
hands-on budget**. The hour has no wrap-up block. Completion is inside Lab 3; Scale & HNSW leads the untimed optional exercises, then Session & Memory, Retrieval tool and Review examples.
These are planned allocations, not measured human completion times.

During setup, participants open Code Editor and Mosaic, take the Shop tour, check the catalog
and save Alex's headphone search. Under the search, Shop's example rows split the labs'
searches from ones to explore. Alex's home office sits beside the search: a named pin marks
each piece he still needs and selects it in the row of three below. Each piece shows the
product its lab works with and opens that lab's view; **How this works** under them starts
the Shop tour again. The three stages keep one colour each everywhere: Retrieve blue, Rank
orange, Reason green. An outline marks the lab's product. Shop may suggest the Playground after the first search.

Lab 1 starts in Code Editor with `hybrid_search.sql`. After the repair, participants repeat
the saved request and run **Lab 1: a mistyped listing ID** in Shop before handing off.
Playground's Lab 1 request, **Which search found it?**, switches between the lab's saved
Before and After of that request: the headphones' position in each search, or **Absent**
with how many fuzzy matches reached the shortlist, and the typed ID beside the listing's.
**What changed?** moves from the Before to the After. **Inspect the match** opens **How the
match survived**: which searches returned the listing, each one's contribution over the run's
k beside the value Aurora saved, and the combined and final positions.
It reads the two saved searches and runs no search of its own; one that is not saved yet
names the command that saves it. A **Retrieve** and **Rank** switch beside each view's title
moves between Lab 1's and Lab 2's requests.
Lab 2 starts in `psql` with the monitor request that handoff saved. After the formula passes, participants select **Lab 2: Alex’s monitor request** in Shop. In Shop, each result card prints
its path (the searches that found it with their ranks, then its combined and
final positions), and Why this match puts each search's 1 ÷ (k + position) value
beside the contribution the search recorded.
Lab 2 ends with `advance --lab 2`, which proves Lab 2 and installs the
Retrieval agent's starting code. Participants build and deploy the agent, then use **Ask
Mosaic** to complete Alex's setup. They check a citation (selecting its number opens the
record beside the answer, with the answer check's saved supporting passage or a suggested
line) and ask the 100W question in a new conversation. `scripts/grade_setup_run.py` checks both saved runs. Leave
time for participants to try a shopping question of their own.

Each lab opens with its time and a link to **Running behind**. That section's
collapsed **Use the reference answer (replaces your exercise)** command runs
`uv run python scripts/lab_state.py finish --lab N`: it installs the answer,
applies or deploys it and runs the checks and handoff, after finishing any earlier
lab that is not complete. Recovery follows the
participant's proof. `reset --lab N` restarts a lab from its whole starting file, so neither
code a paste left on a marker line (such as `)` before `# LAB3_EDIT_END`) nor an edit outside
the markers, such as a changed parameter default, survives it.
Getting started's **Know hybrid search already? Start at a later lab** box offers
`skip-to --lab N`, which finishes the earlier labs the same way and stops at lab N's
start. For both commands, an earlier lab whose saved completion still matches its
attempt and its saved SQL keeps the participant's repair; one that never handed off,
was restarted, or whose repair changed after it passed is finished again with the
reference answer. `skip-to --lab 2` stops instead when Lab 1 needs finishing under a
started, unrepaired Lab 2, because finishing Lab 1 would replace Lab 2's edits; its
message names the two ways on.
Lab 3 recovery still needs setup and 100W runs the participant starts and checks.

Each lab's main page shows Concepts and its animation, then Workshop Studio's **Next**
opens the required flow on an **Exercise** child page. Numbered action steps, which restart
under each heading, name the editor, terminal or `psql`; each command is followed by its
expected result and a screenshot. A screenshot's numbered callouts are labeled on the image
and in its alt text, never in the sentences. A step that pastes into
two prompts, such as `\q` then a shell command, keeps two copy blocks: pasting both lines at
once runs the second line in the wrong prompt. Lab 2 opens `psql` with the saved request
in one shell command, `PSQLRC=.local/lab-N/context.psql psql`; `\i` reloads it only in a
recovery box. App walkthroughs use **See it in Mosaic** on the
Exercise page; supporting animations use collapsed **📷 See it in motion** sections.
A green **Lab N complete.** alert ends each lab, and **Next** opens the next lab or Wrap-up.
Just above it, a collapsed **Production tips** box gives that lab's sizing and cost levers
for after the event: index size and Aurora capacity, rerank cost, then agent cost. It is
reading, not a step; point participants who ask about cost or production there.
**Go deeper (Optional)** is a section after Wrap-up, so the built-in footer follows the
required path through the labs.

Assign a lead for the clock and story, a SQL presenter, a Retrieval agent presenter and
room support. One person may cover several roles; keep the staffing roster
outside the repository. Avoid extra demonstrations during a lab's proof time.

## Open with the customer

Introduce the business challenge on the landing page and in the opening talk.
Then follow Alex's progress: find his headphones, rank his monitor, add the
chair and check the whole setup. Each lab opens with what he has achieved and
what he needs next; each handoff carries the participant's repairs forward.

Use the guide's opening order: the landing page's Business challenge and
schedule, then Getting started; the guide's Overview page is optional, since
the talk covers it. The talk names where Labs 1 and 2 break; the labs prove
it: participants inspect their actual result, find the exact mechanism, and
explain what the repair changes for Alex before moving to his next need.

> Alex needs headphones for focus and calls, a monitor for code and documents,
> and a chair for long days. We have more than 500,000 product listings in
> Aurora. Can we find suitable products, rank them, and support each recommendation?

Show the correctly spelled headphone request, then the guide's transposed ID
with the same filters. A full result list can omit the intended product.
Ask where it disappeared; let the lab establish the cause.

After the Lab 1 repair passes validation, keep participants in Lab 1 for the
description search. Use the guide's final `advance --lab 1` command to prepare
Lab 2 only after they have inspected those results.

Point participants to the Event Dashboard's **CodeEditorURL** and **MosaicURL**.
Code Editor opens a prepared terminal and the numbered lab views:
**01 - Retrieve**, **02 - Rank and rerank**, **03 - Reason**. **04 - Explore
Mosaic source** contains application files; maintainer
files and reference answers are hidden. These views use the same files and paths.
The default theme is **Dark Modern**.

## Lead each lab

Every lab follows **Broken → Diagnose → Fix → Prove**. Ask what the evidence
shows before giving hints. Keep the original request, inspect the mechanism, repair only the
marked block, apply/deploy, then repeat and explain the result.

### Lab 1: candidate membership

Follow the guide's three searches: full-text search, fuzzy matching and semantic
search. Run each production search separately in `psql`; find the search whose
candidates never reach fusion. Participants
repair only `LAB1_EDIT` in `labs/lab1_retrieve/hybrid_search.sql`. Search lives
in one schema, `mosaic_search`: the `product_listing` table and its
`product_search_*` indexes, the `product_listing_view` every search reads, and the
functions as the lab files define them, so `\sf mosaic_search.search_hybrid_rrf`
shows exactly what Aurora runs.

After applying SQL, inspect the intended listing's fuzzy matching rank and
contribution. The correct-ID and brand/category controls must still pass.
Another listing of the same model is not the requested identity. Reranking
cannot recover a product it never receives. The HNSW recall query is optional; its
grade (`uv run python scripts/lab_exercise.py grade --lab 1`) prints two lines per
plan: the measurement, then the scan Aurora ran.

At the end of Lab 1, `uv run python scripts/lab_state.py advance --lab 1`
validates the applied repair and live retrieval controls, saves the passing
evidence, then prepares Lab 2. Run it only after inspecting all Lab 1 examples.
When the saved block is repaired but Aurora runs an earlier version of it, the
handoff applies the saved SQL first, as the apply command does.
Retries preserve edits and resume any interrupted preparation. Every Lab 1 and
Lab 2 check reads the saved block the same way, so `prove_lab.py` cannot pass
while `advance` refuses. A refusal names the first difference (for example
`column 3 is fuzzy_score`), the fix and the rerun. Equivalent SQL passes:
column or table aliases and qualified columns. Live-check failures in the
terminal name the
product and the search that found it, as Shop does, and end in a command or a facilitator
handoff; an apply error names the participant's file and line, and
`uv run python scripts/diff.py` names in plain words the lines of a lab file that
differ from the reference answer, inside and outside the markers, without printing
the answer (`--answer` adds it). In Lab 3, the same `Agent(...)` call matches
whether you write it on one line or several. A start whose
search already works records that instead of stopping, and repeating a request
without a saved Before shows the search alone. Shop shows symptoms before
diagnosis and does not credit pre-start searches as repairs. Lab 2's card leads with
**Inspect saved search**, which opens that search in Playground without searching again;
**Run search again** leads only when the saved search predates the lab or its time is
unknown. Once Lab 1's repair is verified, its card puts Alex's ID above the listing's,
marks the swapped letters and counts the three-letter pieces the two still share. In
Playground's **Watch the ranking change**, a step that has no rank for the followed
product says why (**No match**, **Not reranked**, **Not sent** or **Not recorded**), and a
shortlist product below the page reads **Not in the N shown**.
Its ordering control sorts the same displayed products; Playground holds the
full candidate pool.
Playground's measured comparison of the searches (**Compare searches**, and one
sentence in its Rank step) describes the reference lab SQL. While a participant's lab
SQL differs from it, during a lab or after a repair written another way, Playground
says the comparison is not shown and that the results on the page are live. Comments
and spacing do not count as a difference.

### Lab 2: contributions and admission to reranking

In **Trace Alex's monitor request**, participants open `psql` from the shell
with `PSQLRC=.local/lab-2/context.psql psql`. Compare
the intended monitor's semantic and fused positions, then compare actual
contributions with the formula. Participants repair only `LAB2_EDIT` in
`labs/lab2_rank/rrf_contribution.sql`, apply, repeat and grade the saved request.
Read their actual ranks; do not demand a recorded example's exact positions.

In **Shop**, select **Lab 2: Alex’s monitor request**. Open **Why this match** on the
ViewSonic and compare its combined and final positions in the same search. The guide shows how long a recorded search took with reranking off and on. Use **Compare positions** to check the Acer’s resolution. Shop filters on Electronics and Monitor.
Size, resolution and charging are part of Alex’s search text.

Once Lab 2's repair holds, Playground's Lab 2 request opens **How did the order change?**:
the combined order beside the reranked one, read from the search's saved receipt, with a line
from each final-eight product's combined position to its final one and the change in places.
Combined positions that did not reach the final eight read **Other monitor** (a run of them
reads **Three others**, one row per position); lower ones show only the products that did.
Following a monitor, by its row or its line, sends a marker along that line and shows its
position in each search and a sentence on what its listing specifies against the request,
or which figure falls short or stays unconfirmed; **See the
calculation** sets each search's `1 / (k + position)` beside the contribution Aurora saved,
with no equals sign, because during the lab the two can disagree. The reranker's score sits
apart, on its own scale. **Compare** sets the monitor beside the one that rose most, on the
requirements the request states, from each listing's typed specifications: a figure that meets
the request reads green, one that misses it amber, and one the listing does not state reads
**Unconfirmed**. The comparison ends with **What if Alex needs 100W?**, and the view
with **Check the 100W follow-up**; both open Ask Mosaic with Lab 3's follow-up question ready
to send, not sent. A receipt with a
missing or repeated position says it cannot draw the order instead of guessing. The view reads
the saved search and runs nothing.

**Lab 2 in depth** includes `uv run python labs/lab2_rank/rerank_off_on.py`. It runs
two independent searches with reranking off and then on.

Run the judged-query comparison and ask which setting to test next and what
measurement is still needed. It measures candidate admission without calling
the reranker or changing served settings. Final relevance, latency and actual
cost remain separate measurements. Lab 2 ends with
`uv run python scripts/lab_state.py advance --lab 2`: it repeats Alex's request
and the two Dell requests that must still work, saves the passing evidence,
then installs the Retrieval agent's starting code. Retries prove Lab 2 again and keep
Lab 3 edits. Weighted RRF is optional.

### Lab 3: build, deploy and use the Retrieval agent

Open `create_agent` inside `LAB3_EDIT` in
`labs/lab3_reason/agent.py`. Participants keep the supplied model, tools, source
rules and hooks; an instruction of their own is optional. Deploy using the guide.

The resource tour during the deployment wait is
optional. The deploy shows each of its five steps against its usual time, 1:11
to 1:35 in all, and says when a step is still working past it. Seek room support
after five minutes without completion; this is a support cue, not a deployment
timeout. `finish` and `skip-to` show the same: each step's usual time and how
long is left.

After the deploy, participants choose **Complete my setup** in **Ask Mosaic**.
For a terminal walkthrough, `uv run python scripts/ask_agent.py "..."` accepts
the same setup question. While they wait, one line redraws in
place with the stage, the running tool and the time waited, and each tool call
stays as its own line. A draft the answer checks refuse prints its reason at once,
then a line saying the agent is told why and drafts again. The answer then prints paragraph by paragraph as the API
delivers it, which it does only after the answer's checks pass, followed by the plan,
the tool trace with the search SQL Aurora ran, the products, each citation with the
record line closest to the claim (a cited figure in bold, and a note naming any figure the
record never states; Ask Mosaic and Playground quote and mark the same line), the outcome
and the **Run ID**, each under its own heading after a blank line, and
a closing `Next:` line. On a terminal the headings, the Run ID, each citation's `product_spec` or
`customer_review` and the `Next:` label are bold, so a participant finds them without reading
every line. After the setup answer it directs participants to check a
listing claim and a review claim in CITATIONS. It gives the 100W follow-up command if
that answer still needs to be saved, then the completion command. If the terminal loses either answer,
participants wait a minute and run the completion check. It can find the saved answer,
tell them to wait for a pending run, or name the question that still needs a current answer.
Ask Mosaic does the same for those two questions: a broken answer stream shows the
completion command and the run ID in place of **Ask again**.
They ask the 100W follow-up the same way;
each call is its own run.
To read a cited record whole, participants run
`uv run python scripts/read_citation.py NUMBER`. It reads the setup run completion grades
(`--run-id` reads another, and is needed before Lab 3 starts, when no run is graded), so a
later question from Ask Mosaic or Playground cannot take its place. It prints the answer's sentences that cite that number and the record the run saved,
with `»` on the answer check's saved supporting passage when the run saved one for that
citation, and on a suggested line to inspect (picked by shared figures and words) when it did
not. Neither means the rest of the record is irrelevant: a claim can rest on several lines.
It then repeats the sentences and the marked passage at the end, above `Next:`,
so a long listing never pushes them out of view. It asks nothing again.
Ctrl+C in any of these commands stops it with "Stopped before it finished.", the same
command to run again (never a connection string) and exit status 130.
In Labs 1 and 2, `status` reads SOLVED only once the saved repair runs in Aurora and its
live proof has passed, which the lab's `advance` saves: a repaired file Aurora does not
run yet reads `REPAIRED, NOT APPLIED`, and an applied repair before that proof reads
`APPLIED, NOT YET PROVED`, each with its next step. The proof counts for that lab attempt and
that saved SQL: restarting the lab or saving different SQL afterwards reads `APPLIED, NOT YET PROVED` again, and with
Lab 2 started before Lab 1 was proved, Lab 1's next step names the Lab 2 guide first. Once `status` reads Lab 3 SOLVED, an answer's `Next:` and a
`deploy_agentcore.py verify` recheck's name the guide's next step instead of the completion
check or the setup request; a new deploy makes Lab 3 unproved again, and an edit to the agent
after a pass reads `REPAIRED, NOT DEPLOYED` until it is deployed. A lab whose start record
cannot be read reads `START RECORD UNREADABLE`; a file the deploy check needs that was
added under `db/sql` or deleted reads `UNEXPECTED FILE` or `SHIPPED FILE DELETED` on Lab 3
(`SHIPPED FILES CHANGED` when Git cannot say which), with the `rm` or `git restore` that
fixes it; its `Next:` lines copy the lab file aside,
reset the lab, copy the file back and then apply or deploy it, so no edit is lost. One drafting call rewrites a draft its checks refuse up to
twice before the agent hears of it. When a call still ends refused, that
`synthesize_cited_answer` step reads `refused` in yellow, not `error`, with
`draft refused: <reason>` under it, wrapped to the terminal's width; the reason is the
check's own, such as a claim that no cited record supports. The agent is told the reason
and drafts again. On the 10 November test event the setup request had no refused draft
in 20 runs and the 100W follow-up had one in 3 of 20; all 40 ended grounded
([record](docs/evidence/lab3-refused-drafts-2026-11-10.md)). A model's drafts differ
from run to run, so a refused draft is the check working, not a failure. A step the model or the service failed prints
`draft step failed (<error>), not refused by a check` instead. `uv run python scripts/grade_setup_run.py` then checks the
newest run of the setup request since Lab 3 started that opened its own conversation,
and says which run it chose; `--run-id` selects a particular setup run. The same
completion check also requires the saved 100W follow-up, a new search, the monitor's
current specification, matching deployed code, and either a checked answer or a
relevant decline. A checked answer must give the charging wattage the monitor's listing
states, or name 100W as a shortfall the listing bears out, and must not take 100W from a
review; one that never addresses charging fails, and the participant asks again.
Grading does not generate replacement answers.

Until a participant deploys after Lab 3 starts, questions from the terminal, Playground
and Ask Mosaic wait for that deploy, and completion refuses a run without one: AgentCore
Runtime compares code digests, and the provisioned reference Retrieval agent has the
same digest as a pasted reference answer. Each deploy is recorded in
`.local/agentcore/deploys.json` once the Retrieval agent runtime is ready. Before
Lab 3 starts, the provisioned reference Retrieval agent answers those questions, and each
answer says so: a **Reference Retrieval agent** note in Ask Mosaic, the Playground and the
Memory page, and a `NOTE` line from `ask_agent.py`.
Ask Mosaic shows a missing deploy, or any other step left in the participant's own
agent code, as a **Finish setting up your Retrieval agent** card with the command to
copy; Gateway and Runtime faults still show as errors.

In Ask Mosaic, **Complete my setup** sends the same
request and passes completion only as the first message of a fresh chat (use
**New conversation**); its **Show tool calls** switch, on by default, shows the full run
ID, recorded steps and per-search ranks under each answer. When an answer has finished
arriving, the panel returns to the answer's start, with those steps below it.
**New conversation** clears the question box and puts the cursor there. You can
ask about headphones even if you just searched for monitors in Shop.
The suggested question runs on its own filters and shows "Shop filters
were cleared for this lab request." when it replaces filters a participant had
set. After the answer, the Ask Mosaic question box is empty and ready for a
follow-up. Shop shows the terminal command that checks that run, with its run ID filled in.
Inspect separate searches for the headphones, monitor and chair; all three in
the comparison and final shortlist; their supporting citations; and a ranking
explanation. Open the chair's listing and review: adjustable features and one
person's comfort experience make different claims. Check microphone evidence
separately from listening noise cancellation.

Ask the guide's changed 100W requirement against the monitor's 90W record.
The Retrieval agent must acknowledge the mismatch and any unknown compatibility.
Prove the **original setup run**, then invite participants to try their own question in Ask Mosaic. Completion
reuses the saved answer; a deployed endpoint alone is not a participant pass.
**What do the sources say?** (`/labs/sources`, the Playground's **Reason** view and the chair's
**Read the source** in Alex's room) rereads this browser's newest saved answer for the
headphones, monitor or chair beside the records it cites. It asks the agent nothing and
grades nothing, so it is safe to open while someone is short of time.

## Keep the architecture explanation short

Aurora owns products, vectors, eligibility filters, fusion, source evidence and
run records. Bedrock supplies embeddings, reranking and the answer model.
AgentCore Runtime hosts the Retrieval agent (built with Strands) and SQL tool service; AgentCore Gateway
connects them over MCP. Both are required for Lab 3 and provisioned by the workshop.

The application constrains tool calls and checks citations. Registering a source
allows its citation; it does not establish that every sentence follows from it.
After deterministic citation and measurement checks, a separate model review checks
every passage of the finished draft against its cited records. Unsupported claims,
missing decisions and fabricated quotations fail closed. That review adds a model
call and can still make judgment errors; it does not replace inspecting evidence.
Specifications, reviews and unknowns remain distinct. Catalog-read-only tools
still write search audit records.

Memory supplies optional conversation context, never current product facts.
Saving a message does not prove an extracted preference exists; wait for its
record. **New session** keeps the user, while **Start fresh** changes identity.
The guide includes current-request priority and isolation checks.

For deeper questions, use [architecture](docs/architecture.md),
[fusion and reranking](docs/fusion-rerank.md), [managed deployment](docs/agentcore-runtime.md),
[source checks](docs/security-boundaries.md) and [MCP integration](docs/mcp-interoperability.md).
Each search records the participant SQL Aurora ran it with, so `deploy_agentcore.py
verify` and `ask_agent.py` show that the Retrieval agent's searches through Gateway ran the
Lab 1 and Lab 2 files. The stack's `AgentObservability` parameter (default
`enabled`) traces Retrieval agent runs into CloudWatch's GenAI Observability pages; it never
decides whether Lab 3 runs, and `disabled` starts the runtimes untraced. Each saved run and
search records the trace ID it ran in, so a participant can open that run's trace. When a
participant's question fails with HTTP 503 from the Retrieval agent, its runtime's
CloudWatch log names the cause, such as Bedrock throttling.

## Help without erasing the exercise

- Inspect the saved result, lab state and diff first. Coding help starts with
  the current lab's **Stuck?** hint and stays within its exercise.
- Each lab's **Coach** tab holds two prompts for Claude Code: the first explains and
  gives a hint without editing, the second makes the change.
- Start resumes safely after interruption. Reset discards only the selected
  lab's edits. `finish --lab N`, under **Running behind**, installs the reference answer
  and runs the lab's checks; Lab 3 stops at deploy, so the participant still asks and completes.
- A file edit does not update Aurora or Runtime. If results are stale, use the
  guide's apply/deploy command, repeat the request and inspect the new record.
- `This search stopped: Amazon Bedrock's reranking call did not answer within 10 seconds,
  even after retrying.` (or `embedding call`) means Bedrock left every attempt of one search
  call unanswered, about a minute in all. The participant runs the same command again;
  nothing in the lab changed. Twice in a row is an environment failure.
- Environment failures go to room support with the failing command and redacted
  error. Use the facilitator runbook; do not improvise infrastructure at the table.
- Before the event, read every account's readiness record with
  `uv run scripts/event_readiness.py --accounts DIR` and Ops credentials; `--live`
  rechecks a box until its participant starts a lab. During the session, read records
  without `--live`. An AgentCore runtime that is not on platform V1 makes its account
  not ready; its line names the fix, the Lab 3 deploy command run before Lab 3. See
  [event readiness](docs/event-readiness.md).
- Preserve filters, retrieval settings, indexes, source checks and participant
  notes. Use Aurora only. Never substitute a facilitator's run for participant proof.

## Close on the evidence

Ask each participant to name one supported claim and one unresolved question
for each of Alex's three picks. Finish the guide's completion check before optional work.

> Find the missing candidates, make their positions count, then check the
> sources behind the answer.

Before the event expires, Wrap-up's **Take it home** downloads the agent skill from
**Use it in your own agent** in Playground, and optionally the SQL and guide; reusing the
tools over MCP is under **Keep exploring**. The skill guides a running backend; it does not host the
catalog or replace service permissions. Follow the
[adaptation guide](docs/use-in-your-app.md) for another domain.

Consult [READINESS.md](READINESS.md) for release evidence. Offline tests, live
development checks, a successful Studio build and a fresh-account rehearsal
prove different things. None substitutes for human timing or physical display checks.
