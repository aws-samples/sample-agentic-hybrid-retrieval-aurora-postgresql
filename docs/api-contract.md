# Mosaic API contract

## Access and admission control

Every route except `GET /api/health` requires the shared workshop origin
secret. In the deployed environment, CloudFront fronts nginx on the Code
Editor host; nginx forwards `X-Mosaic-Origin-Verify` to the API only for
requests that reached it through CloudFront's configured origin, and it
already 403s anything else at the nginx layer (`deploy/mosaic-bootstrap.sh`).
The API verifies the same header independently, with a constant-time
comparison, so a direct call to the backend port -- bypassing nginx -- or a
spoofed header performs no protected work even if nginx's own check is ever
skipped or misconfigured. This is a shared secret, not a participant
identity: every request that carries it is trusted equally, and this
deployment has no per-user accounting or tenancy.

`MOSAIC_REQUIRE_ORIGIN_VERIFICATION` (default `true`) and
`MOSAIC_ORIGIN_VERIFY_SECRET` govern this. Requiring verification with no
configured secret refuses to start serving traffic -- checked in the ASGI
lifespan, not merely when `service.config.Settings` is resolved, so a script
that only imports `service.main` to inspect its routes
(`scripts/checks/tool_contracts.py`) is not refused for a secret it never uses.
Setting `MOSAIC_REQUIRE_ORIGIN_VERIFICATION=false` is an explicit,
loopback-only development bypass: it serves only requests whose peer address
is the API process's own loopback interface, and refuses every other caller
regardless of any header. `deploy/mosaic-bootstrap.sh` always sets
`MOSAIC_REQUIRE_ORIGIN_VERIFICATION=true` with a generated
`MOSAIC_ORIGIN_VERIFY_SECRET` and never sets the bypass.

The portable MCP adapter (`mcp-server/catalog_mcp/`) runs on the same host as
a trusted local process, calling the API directly over loopback rather than
through nginx. It reads the same `MOSAIC_ORIGIN_VERIFY_SECRET` from its
environment (the generated `.env` a participant's shell already sources) and
presents it like any other authorized caller; it is not a bypass.

### Admission control

`POST /api/search`, `POST /api/agent/answer` and `.../stream`,
`POST /api/retrieval/fusion-comparison`,
`POST /api/products/{product_id}/evidence`,
`POST /api/retrieval/events/{search_event_id}/plan` and `POST /api/hnsw/probe`
invoke a model, run an expensive
diagnostic, or spend a retrieval call. Each carries an admission-control
dependency (`service/access_control.py`) that checks a per-process rate
budget (`MOSAIC_MODEL_RATE_LIMIT_PER_MINUTE`, default 120) and then reserves
one of a bounded number of active-run slots
(`MOSAIC_MAX_CONCURRENT_MODEL_RUNS`, default 12, sized against
`DB_POOL_MAX_SIZE=16`) before any database or model call runs. Exceeding
either returns `429` with a `Retry-After` header and an actionable detail;
no protected work runs first. The slot is released in every exit path --
success, an exception, a timeout, or (for the streaming route, which holds
its slot for the life of the SSE generator rather than a route dependency's
own teardown) a client disconnect.

Both counters are this **one uvicorn process's own state**. The deployed
topology runs exactly one `mosaic-api` process per attendee stack with no
`--workers`, so today that is the whole deployment's quota; it is not
coordinated across multiple processes or instances, and running this service
with several workers would need a shared store (Redis or similar) this stack
does not have. nginx applies its own, independent limits in front of this at
`location /api/` (`limit_req_zone`/`limit_conn_zone` in
`deploy/mosaic-bootstrap.sh`): a per-client-IP budget and one aggregate
budget sized for a full workshop room, both ahead of and in addition to the
application's own admission control.

### Database deadlines

`service.db.connect()` issues `SET LOCAL statement_timeout` and `SET LOCAL
lock_timeout` immediately after every pooled-connection checkout
(`MOSAIC_DB_STATEMENT_TIMEOUT_MS`, default 30000; `MOSAIC_DB_LOCK_TIMEOUT_MS`,
default 5000). Both are transaction-scoped, so a connection the pool later
hands to a different caller never inherits this checkout's values -- each
checkout sets its own, fresh, every time. A caller running a long,
non-interactive operation (a bootstrap script, a multi-minute measurement
sweep) passes an explicit override rather than inheriting the bound sized for
one HTTP request.

### Agent turn deadline

One agent turn's model-and-tool loop is wrapped in an overall
`MOSAIC_AGENT_TURN_DEADLINE_SECONDS` budget (default 180, set from a measured
Lab 3 turn on reviews-2023-v2: 35.7 s of tool time including a 16.8 s
synthesis, while a turn that retried synthesis twice exceeded 90 s). Exceeding it skips
the fallback synthesis attempt entirely and reports failure immediately (503
on `POST /api/agent/answer`; an `agent_turn_deadline` SSE error on the
streaming route): the turn already spent its time budget, so it does not
spend one more model call trying to salvage an answer from it.

**What this deadline bounds, precisely.** It caps when the caller gets a
response and when the admission slot is released. It does not interrupt a
Bedrock call already executing: Strands runs each call through
`asyncio.to_thread`, and `asyncio.wait_for`/`asyncio.timeout` can cancel the
*awaiting* task but not a boto3 call already running in its worker thread. A
call in flight when the deadline fires keeps running, unobserved by the rest
of the application, for up to its own remaining
`BEDROCK_MAX_ATTEMPTS * (connect_timeout=5s + read_timeout=60s)` --
**325 seconds at the default `BEDROCK_MAX_ATTEMPTS=5`** -- plus whatever
additional delay botocore's adaptive-mode retry backoff adds between
attempts, which these settings do not bound. Only one Bedrock call is ever in
flight per turn (Strands's loop is sequential), so this is a per-turn ceiling
on background work, not one that accumulates across calls.

Those are the model calls' settings. A search's query embedding and reranking
calls wait `read_timeout=10s` per attempt instead (`SEARCH_READ_TIMEOUT_SECONDS`
in `service/bedrock.py`), with the same attempts and backoff. When no attempt
answers, the search fails closed: `POST /api/search` returns HTTP 503 with
`This search stopped: Amazon Bedrock's reranking call did not answer within 10
seconds, even after retrying. Nothing is wrong with your work. Run the same
command or search again.` (or `embedding call` for the query embedding), and the
lab commands print that sentence after `/api/search returned HTTP 503:`.

## Session and memory

`GET /api/session-memory/identity` initializes an opaque, HttpOnly browser cookie.
`GET /api/session-memory` returns the browser actor, its latest 12 Aurora sessions
(up to 20 turns each), active session, and the actual AgentCore resource and
strategy configuration. Responses are not cached. Earlier anonymous runs remain
unassigned.

`GET /api/session-memory/status` returns `memory_status` and the actual resource
`configuration` without reading or creating shopper history. It is not cached.

`GET /api/session-memory/events` with `session_id=UUID` reads up to 30 conversation events
from AgentCore for an owned session. `POST /api/session-memory/events` accepts
`text`, a UUID `request_id`, and optional owned `session_id`; it stores a USER
event, creates a session when necessary, and returns `session_id` and `event_id`.
It never invents an assistant reply. Extraction runs asynchronously.

`GET /api/session-memory/records` with `strategy_id=ID` and optional `session_id=UUID` reads up to 20
records per configured namespace, scoped to this browser actor. The optional
session selects session summaries and episodes; actor-level reflections remain
available. `has_more` identifies bounded reads. Callers cannot supply namespaces.

`POST /api/session-memory/recall` accepts `query` and returns relevant semantic
and user-preference records using AgentCore's RetrieveMemoryRecords API.
`POST /api/session-memory/new-session` clears the active conversation pointer
and returns 204. Actor-level memories remain available.
`POST /api/session-memory/reset` requires the initialized browser cookie, rotates
it to a fresh actor, and returns 204 with `Cache-Control: no-store`. It deletes
no sessions, events or long-term records. The next session read starts empty.

Browser-owned follow-ups require the owning cookie whether they name `session_id`
or `context.previous_agent_run_id`. Omitting the cookie does not bypass ownership.
Unowned headless lab turns retain their existing context checks. Inherited
recommendations must pass the current request's filters through Aurora's
`matches_filters` predicate before either synthesis path may recommend them.

Agent requests accept `use_memory` (false by default) and optional `session_id`.
An owned session restores Aurora's prior shortlist and, with memory enabled,
recent AgentCore events. Explicit follow-up context takes precedence over the
latest saved shortlist, and must belong to the supplied session when both are
present. A mismatched pair returns 409. Relevant facts and preferences enter the prompt as
untrusted context. They do not change filters in application code or authorize
products or citations. Completed opted-in turns write their actual messages as
an event. Aurora records the memory IDs read and event-write success or failure.
Agent responses include `session_id` and `memory`, containing the actual records,
event IDs read, connection state and event-write result. They omit the browser
cookie and private actor context.

Read errors return 503; retry or opt out. An event-write error does not discard a
completed cited answer, and its failed write stays visible in the saved run.
The Session & Memory page opts in. Ask Mosaic in Shop starts off and offers an
explicit **Use saved memories** control; its required lab route keeps memory off.
Canonical Hybrid retrieval and lab requests retain their existing behavior.
See [Session & Memory](session-memory.md).

## Portable skill download

`GET /api/skill-package`

Returns an `application/zip` attachment named `mosaic-hybrid-retrieval.zip`.
The archive contains the canonical `skills/mosaic-hybrid-retrieval/SKILL.md`
and its Markdown references under one folder, preserving relative links.
It does not query Aurora or invoke a model. A missing skill returns HTTP 503
with the directory to restore. References resolving outside the package are
excluded.

## Hybrid retrieval

`POST /api/search`

```json
{
  "query": "wireless noise-cancelling headphones under $200",
  "filters": {
    "domain": "consumer_electronics",
    "max_price_cents": 20000,
    "in_stock_only": true,
    "attributes": {"active_noise_cancellation": true}
  },
  "limit": 12,
  "include_diagnostics": true,
  "rerank": true
}
```

The response contains:

- `search_event_id`, original query, and normalized query;
- applied hard filters;
- source-attributed products;
- separate full-text, fuzzy, semantic, RRF, and rerank signals, including the
  model's rerank rank and any exact-SKU preservation applied to final order;
- `coverage`, the `service.coverage` result: per-term catalog presence and the
  rescue decision behind it, so a request naming something absent from the
  catalog is labelled rather than silently answered as if it were grounded;
- candidate counts, the configured retrieval profile, model IDs, stage timings,
  and total latency.

Search returns ranked evidence, not a natural-language answer.

## Fusion comparison

`POST /api/retrieval/fusion-comparison`

The comparison applies unweighted and weighted RRF to one candidate pool and
returns both orders with their ranking signals. It fails if the two functions
do not receive the same substrate; it does not change the production
`POST /api/search` path.

## Cited agent answer

`POST /api/agent/answer`

`POST /api/agent/answer/stream`

```json
{
  "question": "Compare quiet mechanical keyboards for shared-office calls under $200",
  "filters": {"domain": "home_office", "max_price_cents": 20000},
  "result_limit": 6
}
```

The Strands response contains:

- persisted `agent_run_id`;
- tool-generated retrieval plan;
- citation-bounded answer of record with deterministic product, numeric,
  availability, and mission-claim checks;
- source-backed product recommendations;
- numbered citations;
- `retrieved_evidence`, the source-record snapshots read during the run, including
  uncited records, with their product IDs, source types, text and revisions;
- bounded tool trace with retrieval run IDs;
- `outcome`, either `grounded` or `declined`;
- `decline_reason`, naming the unmatched query terms or a source-review reason
  on a declined answer and `null` on a grounded one.

Follow-ups preserve the saved answer's product order even when it differs from
the synthesis tool's input order. Product membership, identities and ranking
receipts must still agree with the persisted run. An invalid prior answer returns
HTTP 409 on the completed-response route, or an SSE `error` with
`code: conversation_context`, asking the visitor to start a new conversation.

### Declined answers

A run declines when it issued at least one search and every one of them came
back with `coverage.confidence` of `unanchored`, meaning every search named
something the catalog does not carry. The answer of record then states the
absence and names the terms, `recommendations` and `citations` are empty, and
`outcome` is `declined`.

A separate source review can also decline with `unsupported_requirements`,
`insufficient_evidence`, or `unrelated_request`. A run without a supported product
answer uses `no_supported_catalog_answer`. The interface explains each reason without
labeling it a missing catalog term. When the review names what the sources do not
establish (at most three short phrases, such as "90W laptop charging"), the declined
answer lists them. A yes/no question about a named product's capability is a
product-fact question: the answer reports what the sources state and says when the
asked-for capability is not stated.

**Budgets and stock on the original-listing catalog.** The catalog records no
current price, stock or availability. A price range is matched against
`historical_price_cents`, the price each source listing recorded when it was
collected; listings without one fall outside any budget. The search, the Shop
filter predicate and the lab checks apply the same rule, and the agent search adds
an "Applied to source prices" line to `diagnostics.warnings` and records the range
as `source_price_limits` in its trace arguments. No listing records stock, so
a direct search with `in_stock_only` or an `availability` value returns no rows;
the agent search instead runs without them, adds a "Not applied" warning and
records `unverified_limits`. The source review may not
decline because of either, and every answer of record for the turn, including a
declined one, ends with fixed sentences saying the budget was matched against
source listing prices, which are not current offers, or that stock could not be
checked. On a catalog that records offers, these filters apply as before. Informational questions about specs and
reviews may explain available facts and missing review excerpts; they must not
invent reviews or endorse an unproven requirement. Ratings and review counts do
not stand in for review text. Device compatibility still requires explicit
supporting evidence.

**A declined answer is HTTP 200.** It is an answer, not a failure: the pipeline
ran, retrieval returned its closest candidates, and the application decided
those candidates may not be presented as the answer. HTTP 503 remains the
fail-closed pipeline signal Lab 3 teaches, raised when retrieval or grounded
synthesis could not produce an answer of record at all. Reading a decline as a
503, or a 503 as a decline, inverts both diagnoses.

Coverage of `unavailable`, or no `coverage` at all, never causes a coverage decline. An unseeded
corpus vocabulary makes every term look absent, so refusing on it would turn one
skipped seed step into a total outage that presents as a working guardrail. That
fail-safe is deliberate and is exercised by `tests/test_agent_coverage_decline.py`.

Every search the run issued carries a verdict, including one whose ranked window
came back empty. That search still ran and still reported coverage, so a
grounded search cannot be lost by returning no eligible product.

The verdict is decided once. Once the declining answer of record is written, a
later grounded search in the same turn does not revoke it, because the answer of
record is written once per turn and the agent is instructed to call
`synthesize_cited_answer` exactly once.

In the telemetry timeline a declined run reports a `citation_validation` status
of `declined`, distinct from `failed`, and it is not counted as an authorization
denial.

The streaming route emits server-sent application stages and then the same
citation-bounded answer contract. It does not expose model reasoning or claim
general semantic entailment.

Controller fallback work streams partial tool receipts as they arrive and runs
blocking dependencies in a worker. If a persisted run fails, the terminal
`error` event includes `agent_run_id`, a `grounding_contract` or `agent_runtime`
code, and a safe `detail`. A `grounding_contract` error, on the streaming and the non-streaming path alike, also
carries a `cause`, decided by the type of the failure and never by its text:
`draft_refused` (the answer checks refused the drafts, including a draft cut off by
`max_tokens` or a lead-order refusal), `draft_stopped` (the draft stopped before it
finished: filtered or interrupted), `review_declined` (the answerability review found
the records do not support the request for the chosen products), `products_excluded`
(products from the earlier answer fail this request's filters), `step_incomplete` (a
step an answer with sources needs did not complete: `search_products`,
`compare_products`, `get_product_evidence` or `explain_retrieval`) and `unexpected`.
Each cause has its own plain `detail`. The streaming `error` event carries
`agent_run_id`; the non-streaming 503 `detail` ends with `Run ID: <id>.` when the run
is known. The browser can inspect that failed run without
retaining a completion verdict from an earlier attempt. Failures before a run
is persisted may have no run ID.

## Telemetry timeline

`GET /api/telemetry/agent-turns/{agent_turn_id}`

The response is the persisted `mosaic.telemetry.v1` contract:

- explicit agent-turn, search-event, trace, and span correlation;
- ordered Retrieve → Rank → Reason stages with status and measured duration;
- model IDs, token use, stop reason, synthesis latency, and turn latency;
- exact per-arm RRF contributions, rerank movement, and candidate disposition;
- evidence coverage, citation-validation outcome, and authorization outcomes.

The endpoint reads Aurora receipts and does not execute retrieval or a model.
It is a candidate-level workshop inspection surface. The optional AgentCore
adapter exports only aggregate counts and timings; see
[`telemetry-contract.md`](telemetry-contract.md).

## Saved support quotes

`GET /api/agent-turns/{agent_turn_id}/saved-support`

Returns `{"agent_run_id": "<uuid>", "citations": [{"number": 1, "quotes": ["..."]}]}`:
the quotes the answer check saved as support for each citation number of one run,
and nothing else the run holds (no answer, verdicts, reasons, model IDs or usage).
`agent_turn_id` is the response's `agent_run_id`. A quote counts under the terminal's
rule (`scripts/read_citation.py`): the saved review is bound to this exact answer, judged
the passage supported, and the passage cites that number. A run saved without a review,
or with another answer's review, returns an empty `citations` list. An unknown run is a
404 and a malformed ID a 422. Ask Mosaic reads it to tell the saved supporting passage
from a suggested line; the endpoint reads Aurora and invokes no model.

## Saved answers for Lab 3's sources page

`GET /api/labs/saved-answers`

Returns this browser's newest saved Ask Mosaic answer for each product of the reason
mission's `target_product_ids` (read from `data/evals/mosaic_labs_missions.json` on each
request):

- `products`: one `{"product_id", "agent_run_id"}` per target product, in manifest order;
  `agent_run_id` is null when no saved answer cites that product.
- `runs`: the distinct runs those choices name, newest first, each with `agent_run_id`,
  `question`, `answer`, `created_at`, `citations` (the answer's saved citations) and
  `products` (only the cited products, as the run saved them).

A run counts for a product only when its saved citations name that product, so the
monitor shows the setup run or the 100W follow-up, whichever is newer. The shopper is
resolved from the browser's `mosaic_shopper` cookie with
`resolve_or_issue_shopper_id(request, None)`: no cookie is issued, no
`mosaic.shopper_profile` row is created, and a browser with no cookie gets every product
with a null run and no `runs`, without a database read. A turn is tied to the browser by
`user_context->>'shopper_id'` on its `mosaic.agent_session`, which `attach_run` writes for
every request that carries the cookie, with AgentCore Memory connected or not (Ask Mosaic
reads `/api/session-memory/identity` first, so its requests carry it). The read is one
`SELECT` bounded to the 50 newest sessions and 60 turns. It invokes no model and grades
nothing.

## Catalog inspection

- `GET /api/catalog/source` reports the selected `dataset_id`, whether it is a
  real source catalog, and whether current offers are available. Shop uses this
  to show the matching category vocabulary and omit unsupported offer controls.
- `GET /api/catalog/summary`
- `GET /api/catalog/suggestions`
- `GET /api/catalog/products`
- `POST /api/catalog/counts`
- `GET /api/catalog/reviews/highlights`
- `GET /api/products/{product_id}`
- `GET /api/products/{product_id}/similar` returns up to four distinct, in-stock alternatives from the photographed selection, ordered by cosine distance to the stored product embedding within the same category (or monitor family). This bounded merchandising read does not run the search pipeline over the 553,911-product `reviews-2023-v2` catalog or assert accessory compatibility.
- `GET /api/evidence/{evidence_id}`
- `POST /api/products/{product_id}/evidence` requires `retrieval_scope_id`, the
  `search_event_id` of the retrieval that granted the product. A product the
  retrieval did not grant returns 404 with a generic detail. See
  `skills/mosaic-hybrid-retrieval/SKILL.md` for the scope rules.

The product-evidence route requires an `evidence_query` and returns
source-addressable specification and review records ranked for that question,
without invoking the agent. The evidence-ID route resolves a persisted
citation to its exact evidence row.

When `MOSAIC_CATALOG_DATASET` selects the verified real catalog, browsing,
product detail, suggestions, search and evidence use that selection. Public
product IDs occupy a separate range from historical synthetic records. Product
photos, listing links, titles, descriptions, features and ratings remain tied
to the exact source record. `price_cents`, `inventory_count` and `availability`
are null; any `historical_price_cents` is a source value, not a current offer.
A budget filter matches it without ever copying it into `price_cents`.
Similar products come from the same real category without claiming stock status.
Monitors, headphones and chairs also carry `specs`: typed values the listing
itself states (screen size, resolution, refresh rate and USB-C charging watts;
noise cancellation, microphone, wireless and fit; lumbar support, armrests,
headrest and weight capacity). Each spec names its source field
(`details.<key>`, `title`, `features[i]` or `description[i]`) and quotes the
exact text. `service/product_specs.py` derives them on read from the pinned
source record, so they never change the embedded text. A value the listing does
not state, or states two ways (a details screen size that contradicts the title
by more than an inch), is absent rather than guessed. The agent's product and
comparison tools return them.
If a multi-topic evidence query finds no reviews, the same bounded production
evidence function retries reviews with any query word, keeping the product and
review type fixed. Those results identify the broader word match in metadata;
the answer still has to cite text that supports each claim.

Review highlights back the storefront's "what others are saying" strip: at
most five verified customer-review excerpts from the photographed cohort, one
per distinct opening sentence and one per product. Each `quote` is the review
body's opening sentence verbatim, and each highlight carries the `source_uri`
of the evidence row it was excerpted from.

Catalog suggestions accept the shopper text in the `q` query parameter, require
at least two non-space characters, and return a bounded mix of matching product,
brand, and category identities. Product
matches use the existing full-text index over `mosaic_search.product_listing`;
the route does not create an embedding, invoke reranking, or call a model.

## Labs and replay

- `GET /api/retrieval/examples`
- `GET /api/retrieval/events/{search_event_id}`
- `GET /api/retrieval/events/{search_event_id}/response`
- `POST /api/retrieval/events/{search_event_id}/plan`
- `POST /api/retrieval/events/{search_event_id}/compare` requires two to five
  distinct `product_ids`, all granted by that retrieval's scope. A product the
  retrieval did not grant returns 404 with the same generic scope-denied
  detail as the evidence route. See `skills/mosaic-hybrid-retrieval/SKILL.md`
  for the scope rules.
- `POST /api/retrieval/events/{search_event_id}/products` returns catalog
  summaries, in the order asked, for `product_ids` that search recorded in its
  candidate pool. Shop's board and the Playground's race use it for each
  search's leaders that ranked below the returned page: one batch per search,
  with no detail page and no evidence registration. A product outside the pool
  returns 404 with a detail that names no product; a product no longer in the
  active catalog returns 409.
- `GET /api/benchmarks/projection`
- `GET /api/tools`

Retrieval-run inspection returns persisted request, diagnostics, and
candidate-level ranking signals plus source, dataset, model, SQL strategy,
Aurora, pgvector, and HNSW identity. Plan capture replays that event's exact
fusion call after applying `mosaic_search.configure_hnsw`, then persists
`EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON)`. It is explicit and
on-demand because `ANALYZE` executes the query. Benchmark projections remain
labeled simulated; `scripts/bench/benchmark_hnsw.py` persists measured Aurora runs to
`mosaic_bench`.

The `/response` route serves one persisted run in the `SearchResponse` shape
`POST /api/search` returns, so a run carried between surfaces renders the rows
that were actually served rather than the rows a second search would produce. It
re-executes nothing: the served window and its per-arm ranks come from
`mosaic.search_result_event` ordered by `result_rank`, the diagnostics come from
`mosaic.search_event`, and the products are hydrated by the same catalog loader
the compare route uses. No embedding, fusion, or reranking call is made. An
unknown event id returns 404.

`mosaic.search_result_event` records every candidate the run fused, while the
original response returned only the top `retrieval_profile.result_limit` of
them, so the route narrows the stored rows back to that window. A receipt whose
profile carries no `result_limit` is refused rather than served against today's
configured display limit.

What the receipt does not record is reported absent rather than filled in:
`coverage` is always `null` because term coverage is computed per request and
never persisted, and `diagnostics.embedding_dimensions` is `null` because the
receipt records the embedding model id but not the vector width. A run that
failed before its completion UPDATE returns `diagnostics: null` rather than a
partially assembled object.

The compare route is a projection over one retrieval's persisted receipt: it
hydrates the requested products and their ranking signals from
`mosaic.search_result_event` without issuing fusion, reranking, or any new
candidate generation, so it cannot return a set wider than what that
retrieval already granted.

`GET /api/tools` defaults to `surface=agent`; pass `surface=mcp` or
`surface=skill` for those explicit subsets. All three are projections of the
one canonical `db/config/agent_tool_contracts.json`, not independently
authored schemas, but each projection is scoped to that surface alone:
`output_schema` carries the transport-independent payload plus only the
envelope fields that surface declares, never a field another surface's
envelope adds. The canonical record still holds the full cross-surface union
for introspection; no served surface does.

`GET /api/catalog/products` browses the 200 installed product IDs in
`data/media/asset_labels_200.json`. `sort=featured` preserves manifest order;
facets and other sort modes stay bounded to that photographed edit. Search and
Ask Mosaic continue to retrieve across the full selected real catalog.

Browse filters use the same typed constraints as search. Pass `attributes` as a
JSON object encoded in the query string and repeat `brands` for each permitted
brand. Invalid values return HTTP 422 before querying Aurora; counts, facets,
and products retain the same filters.

`POST /api/catalog/counts` accepts a JSON array of 1–12 `CatalogFilters` objects
and returns a count array in the same order, including zero results. It reads
the same photographed cohort with production `matches_filters`. Like Shop,
browsing includes refurbished and sponsored products unless excluded explicitly.
The batch runs in one Aurora
round trip, without hydrating products or computing unused facets. No page
calls it at present.

## Runtime status

- `GET /api/health` reports the configured service and model IDs, plus `code_editor_url`: the tokenless Code Editor link the bootstrap discovered, or `null`. A configured value carrying an editor token is refused at startup, so Mosaic never serves one.
- `GET /api/readiness` verifies the product/vector counts, premium cohort,
  specification-evidence coverage, required retrieval indexes/functions,
  model-space compatibility, and the current process's AWS credential validity. It also returns a `source` block with the running `revision`, whether the worktree was dirty, and the `dataset_manifest_sha256`, so the Playground's readiness strip can show which build and corpus answered.
  The same response reports `exact_neighbor_ground_truth`, one of `seeded`, `missing`, or
  `unknown`, for the optional HNSW ground truth that `make db-seed-exact-neighbors`
  writes. It never gates `database_ready`, because none of the three labs depend on
  it. `unknown` means the read itself failed, and `exact_neighbor_ground_truth_detail`
  then carries that exception's type name; it is null in every other case.

## HNSW instrument

Five read-only routes behind `/mosaic-labs/hnsw`. Two are live reads, two replay
stored measurements, and one issues a real query. Which is which is the point: the
page labels them differently because they are different kinds of claim.

- `GET /api/hnsw/substrate` reads the cluster now: HNSW index size and definition,
  the heap/TOAST/index storage split, bytes per vector against the raw fp32
  payload, and the settings that explain those numbers (`work_mem`,
  `maintenance_work_mem`, `shared_buffers`, `effective_cache_size`,
  `max_parallel_workers_per_gather`). It deliberately does **not** count distinct
  vectors: deduplicating 500,000 `vector(1024)` values (on the earlier
  `reviews-2023-500k-v1` catalog) sorts roughly 2 GB against a 4 MB `work_mem` and
  terminated the Aurora backend when tried.

- `GET /api/hnsw/measured` serves `data/benchmarks/hnsw_measured.json` verbatim,
  written by `make benchmark-hnsw`. It carries its own provenance (source revision,
  dataset manifest sha256, database instance id, instance class, query-sample
  sha256) and is refused with HTTP 503 if its `kind` is not `measured`, so a
  projection cannot be served under a measured label.

- `GET /api/hnsw/anchors` lists the query anchors the instrument offers: the
  committed anchor set in `data/benchmarks/hnsw_anchors.json`, the lab products
  plus a deterministic category-stratified sample of the served catalog. Every
  `/api/hnsw` route first checks that the anchor set was selected from the
  served catalog and answers HTTP 409 otherwise, before any database access.

- `GET /api/hnsw/neighborhood/{anchor_product_id}`, with optional `preset` and `k`
  query parameters, returns the
  precomputed exact top-k from `mosaic_bench.exact_neighbor` with real cosine
  distances, plus the `band` those neighbours occupy. It runs no vector query.
  Ground truth is keyed by the corpus identity (a prepared catalog's restore
  receipt hash, or the legacy dataset manifest), the anchor-set hash and each
  preset's predicate hash; rows that belong to another corpus, anchor set or
  predicate never join, and a missing neighbourhood is HTTP 503 rather than a
  silent answer from another question.

- `POST /api/hnsw/probe` runs one real ANN query and reports what the server did.
  It runs the statement twice inside one transaction: once to fetch the actual
  rows, and once more wrapped in `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`
  purely for telemetry. Rows and recall come from the first run; every timing
  and buffer count comes from the second run, against a cache the first run
  already warmed, so `plan` is not an annotation of the run that produced the
  returned rows. Every probe response carries `plan.execution`, a sentence
  labelling the EXPLAIN run as that second execution with warmed buffers, next
  to the rest of `plan`: node, index name, server-side execution time, buffer
  counts, and planner estimate. Rows returned are compared against rows
  that exist, recall is reported, and missed product ids are named. Every HNSW
  setting is applied through the served catalog's `configure_hnsw`, the same
  function served retrieval calls, inside that same transaction, with a
  `statement_timeout`. `filter_preset` is a key into
  `service.hnsw_presets.FILTER_PRESETS`, never a predicate, so no request value
  reaches the SQL. Recall is computed against the precomputed ground truth, which
  is what bounds this endpoint's cost at a filtered HNSW scan instead of a
  2.4-second sequential scan.

  `scan_mem_multiplier` accepts 1, the pre-2026-08-17 default, so a participant can
  reproduce the silent candidate truncation it caused and then fix it.

## Lab state

- `GET /api/labs/state`
- `GET /api/labs/{lab_id}/searches`

Labs are proved in the terminal (`scripts/prove_lab.py`,
`scripts/grade_setup_run.py`) with the checks in `service/lab_checks.py` and
`service/lab_proof.py`; no browser route grades a lab.

State reports both places a lab can be broken, per lab: `source_state`
(`solved` or `broken`) reads the marker blocks the participant edits in the
lab's file under `labs/`, and `database_state`
(`applied`, `stale`, or `not_applicable`) reads what Aurora currently holds.
The two are separate questions. Editing the SQL file without re-applying it
leaves a repaired file in front of an unrepaired cluster, which reads as
`solved` plus `stale`; Lab 3's seam lives in the API process, so it is
`not_applicable`. The route runs no retrieval and can be polled while working.

The response also carries `applied_search_sql_sha256`, the participant SQL
digest Aurora recorded when the search functions were last applied, which every
search stores as `diagnostics.search_sql_sha256`. Shop and the Playground call a
saved search a verified repair only when its digest matches, it ran after the
lab's `started_at`, the lab's file is `solved` and `applied`, and the response
shows the repair. Lab 2's start applies both SQL files, which changes the digest
at Lab 1's hand-off, so each lab also reports `proved_search_sql_sha256`: the
digests the searches of its completion proof ran on, while that completion still
matches the lab's attempt and saved SQL. A search on one of those still counts as
the proved repair. A lab whose start record is cut off or hand-edited reports
`entry_state: "unreadable"` with a `detail` naming the record and its fix; the
other labs still answer.

`GET /api/labs/{lab_id}/searches` (labs 1 and 2) names the two searches the
Retrieve view compares: `before`, the failing request the lab's start saved, and
`after`, the participant's latest repeat of it (`scripts/lab_request.py send
--phase after`), each as `search_event_id`, `occurred_at` and
`search_sql_sha256`. `comparable` is true only when both are in Aurora with saved
results, the repeat ran after the lab's latest start and after the Before, and
both asked the lab's request with the same catalog, retrieval settings, models
and strategy (`RUN_FIELDS` in `scripts/investigate_lab.py`). Otherwise the
missing side is null, `detail` says why in plain words and `next_step` names the
command that saves it. The route reads only identity columns, never runs a
search and returns no product; the browser reads each search through
`GET /api/retrieval/events/{search_event_id}`.

Each lab's Aurora read runs inside its own transaction, so one lab's failure
cannot decide another's. Lab 1's read casts a function signature to
`regprocedure`, and a dropped or re-headed `mosaic_search.search_hybrid_rrf`
raises `UndefinedFunction`: that is reported as `database_state: "stale"` with
a `detail` naming the exception type and the re-apply command, and labs 2 and 3
still answer on the same connection. An unreachable cluster is the opposite
case and is not a lab verdict: `psycopg.OperationalError`, which pool
timeouts subclass, is a 503, with a generic detail that names no host, port,
or user.

`service.lab_proof.completion_proof(lab_id, agent_run_id=...)` returns a
`CompletionProofResponse`, which the terminal checks read:

- `lab_id`, `status` (`pass` or `fail`), `started_at`, `finished_at`,
  `duration_ms`;
- `source_state` and `database_state`, the same two facts the state route
  serves;
- `checks`, each `{name, passed, falsifier, detail}`. The falsifier is served
  next to the verdict because a green check is not evidence on its own: a
  reader has to be able to see what would have made it fail. With the current
  mission contract, Lab 1 ships 11 checks, Lab 2 ships 17, and Lab 3 ships 16;
- `evidence`: `{search_event_ids, agent_run_id, evidence_ids}`, so every
  verdict is replayable through `GET /api/retrieval/events/{search_event_id}`,
  `GET /api/telemetry/agent-turns/{agent_turn_id}`, and
  `GET /api/evidence/{evidence_id}`;
- `identity`: the attendee's own `source_revision`, `retrieval_fingerprint`,
  `retrieval_settings_sha256`, `embedding_model_id`, `rerank_model_id`, and
  `dataset_manifest_sha256`;
- `release_baseline`: `{measured_at, retrieval_fingerprint, attributed}` from
  the canonical scorecard artifact. Context, never the verdict. `attributed`
  is normally false mid-lab, because the participant edits a file the
  retrieval fingerprint covers.

`status` is the conjunction of three facts, not just the checks: every check
passed, **and** the source seam is repaired, **and** Aurora holds that repair.
A Lab 3 run persisted before its source was re-broken would otherwise grade
green on its own receipts.

Labs 1 and 2 re-run their mission's `query` and `filters` from
`data/evals/mosaic_labs_missions.json` through the same
`service.telemetry.search_with_telemetry` call `POST /api/search` makes, with
`include_diagnostics` and `rerank` on and the mission's own `top_k`. Lab 2 runs
it twice, because "the pre-rerank order is repeatable" is not answerable from
one run. Both labs also execute their required supporting controls from that
same manifest: G-001/G-012 for Retrieve and G-007/G-009 for Rank. Every candidate
in each control's persisted fused pool is checked through the production
`mosaic_search.matches_filters` predicate. The receipt API exposes this current
eligibility under the recorded filters as `candidates[].eligible`; it is not a
historical availability snapshot.

Lab 3 grades the persisted turn named by `agent_run_id` and spends no
agent turn: a missing or ungrounded run fails with a falsifier naming Reason,
the Reason stage that produces one. The two missing-run cases read differently,
because they have different next steps: submitting no `agent_run_id` at all,
and submitting one no turn was persisted under. An unknown `lab_id` is a 404.

The terminal check applies the canonical question, target, independent-search,
comparison, explanation, execution-origin, eligibility, and evidence predicates
to the saved turn. If its explained search has no saved EXPLAIN plan, the proof
captures and replays that plan; this can require embedding and database work.

Lab 3's `citation evidence resolves` check compares each persisted citation
against the evidence row it names on all five fields `GET /api/evidence/{id}`
serves for it: `evidence_id`, `product_id`, `source_uri`, `revision`, and the
citation's `quote` against the row's own `text`. A field missing from either
side is a mismatch, never a vacuous agreement. This is the same comparison
`scripts/prove_lab.py` makes over the HTTP response, so a fabricated quote
attached to a real product fails in every terminal command that runs the check.

The same checks back `scripts/prove_lab.py`; they live in
`service/lab_checks.py` so every terminal command reads one definition of
whether a lab is finished.

## Retrieval scorecard

- `GET /api/scorecard` backs the Playground's **Compare searches** table,
  saved results the maintainers measured that do not grade a participant's
  repairs (labs are proved in the terminal). It is a read-only render of
  `data/evals/canonical_scorecard.json`, `data/evals/canonical_queries.jsonl`, the
  `service.assertions` vocabulary, and the tool-contract registry. No DDL, no
  `eval_run` table; the response is computed fresh from those files on
  every request rather than persisted.

  Four sections, never conflated: `retrieval_quality` (population Recall@10, MRR,
  nDCG@10 over the 9 scored searches, gated on provenance), `regression_anchors`
  (compact PASS/total over the golden release checks), `eligibility_contracts` (hard
  eligibility/filter fixtures — not a relevance judgment, no Recall/MRR/nDCG),
  and `agent_contracts` (deterministic retrieval-scope, compare-boundary,
  evidence-authorization, citation-resolution, and tool-contract guarantees, backed
  by real `service.assertions` names and the live tool-contract count).

  `provenance.attributed` is the gate the UI renders on: true only when the
  artifact's recorded `retrieval_fingerprint`, embedding and rerank model ids,
  query-set hashes, methodology hash, and retrieval settings hash all match
  what the running service reports right now, **and** the artifact's own
  worktree was clean at measurement time. A plain revision-equality check can
  never hold here: the artifact is written before it is committed, so
  committing it always advances the repository one commit past what was
  measured, and that check would read "pending" forever. That is why
  `source_revision` is never part of the gate; it and the current server's own
  worktree cleanliness (`current_source_worktree_dirty`) stay display and
  audit evidence only. When `attributed` is false, `provenance.attribution_note`
  starts with the exact string `Search scores need measurements for this code version`.

  Five provenance fields describe how this artifact is served, not just what it
  measured:

  - `artifact_kind` is always the literal `release_baseline`: this is a maintainers'
    release artifact measured against Aurora at one revision, not a live proof of
    the attendee's own retrieval run.
  - `served_at` is the UTC time this response was assembled. It is always distinct
    from `measured_at`, the time the artifact itself was measured, so a baseline
    rendered months later does not read as a measurement taken now.
  - `retrieval_settings_sha256` is the hash of the resolved retrieval settings the
    artifact was measured with. It is absent (`null`) on artifacts written before
    this hash existed, and an absent hash fails the attribution gate closed rather
    than being read as agreement.
  - `current_retrieval_settings_sha256` is the same hash resolved by the running
    service right now, so a reader can compare both sides of the settings clause
    directly rather than trusting `attributed` alone.
  - `retrieval_fingerprint` is the fingerprint the artifact recorded for itself,
    which is the identity of this baseline. It is served as a field rather than
    left inside `attribution_note`'s prose so a surface can name the measurement
    it is showing without parsing a sentence. It is `null` on an artifact that
    recorded none, and it is never filled in from the running process.

## Production additions

- authenticated tenant/catalog scope;
- timeouts and partial-failure behavior by candidate source;
- query/event retention and PII policy;
- request and model versioning;
- inventory freshness policy;
- pagination and canonical-group diversity;
- deployment alarms and benchmark provenance.

## Builder exercise package

`GET /api/builder-package`

Downloads `mosaic-builder.zip` with the runnable tool reference, starting-code generator,
live API checker, build guide, adaptation map and selected canonical SQL/config
files. Run the exercise from the full Mosaic checkout. The package is an explicit
public-source allowlist and includes no environment files or participant work.
