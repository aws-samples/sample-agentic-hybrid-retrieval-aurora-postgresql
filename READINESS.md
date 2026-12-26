# Mosaic release readiness

This is the release gate for **Build agentic hybrid retrieval with Amazon Aurora
PostgreSQL**. It is not a benchmark report and it does not convert an offline
test pass into deployment evidence.

The [7 November remediation checks](docs/evidence/remediation-2026-11-07.md)
record source changes, development Aurora checks and remaining release work.
The Shop count timeout is repaired and verified on development Aurora. The
canonical scorecard and stage comparison have been re-measured on committed
source. Deployment acceptance also requires Gateway/Runtime checks and a timed
participant rehearsal on the delivered Workshop Studio build; source tests do
not certify either. Build and event evidence lives in the workshop repository's
`release/` records.

## Fixed session contract

- exactly three required labs;
- `Retrieve -> Rank -> Rerank -> Reason`;
- 553,911 real source products and saved Cohere Embed v4 vectors in Aurora;
- no historical synthetic products, reviews or vocabulary in fresh workshops;
- 45 minutes of required hands-on work, including completion, inside a 60-minute session;
- HNSW tuning remains an optional Advanced Lab.

`data/evals/mosaic_labs_missions.json` owns the lab queries, assertions, and
timing. `db/config/retrieval.yaml` owns retrieval limits, RRF `k`, weights, and
fuzzy threshold.

## Repository gates

Run these against the release candidate:

```bash
make lint
make validate
make validate-db
make validate-config
make validate-release-workflow
uv run python scripts/checks/mission_contract.py --shape-only
PYTHONPATH=. uv run pytest -q
PYTHONPATH=. uv run --frozen --extra agentcore-observability pytest -q tests/test_observability_credentials.py
make mcp-install && make mcp-test && make mcp-wheel-smoke
cd ui && npm test && npm run build
make ui-audit
```

This list is the core of the offline job in `.github/workflows/ci.yml`, which runs on
every push to `main` and every pull request. That job also runs `uv pip check`, `cfn-lint`
on the CloudFormation templates in both Regions and `npx tsc --noEmit`. The Aurora and
model-backed jobs run only on a manual `workflow_dispatch` or a `v*` tag, on a
self-hosted runner, and the billed scorecard only on a manual run that asks for it.
[The development guide](docs/development.md) explains the common subset.
The offline pytest run covers the whole suite except the files marked `aurora`, which `tests/conftest.py` skips
without a `DATABASE_URL`. These gates prove source shape, deterministic
contracts, package integrity, and offline behavior. They do not prove Aurora
connectivity, Bedrock entitlement, asset transfer, or live-session timing.

## Aurora-backed gates

With `DATABASE_URL` pointing only at the intended Aurora cluster:

```bash
make test
MISSION_GATE_REQUIRE_DB=1 make validate-missions
make validate-evals
FUNCTION_CENSUS_REQUIRE_DB=1 make validate-functions
make db-verify-bootstrap
make score-evals
uv run python scripts/prove_lab.py --lab 1 --reference
uv run python scripts/prove_lab.py --lab 2 --reference
uv run python scripts/prove_lab.py --lab 3 --save-receipt .local/lab-3/maintainer-receipt.json
make check-shop-collection
make check-hnsw-anchors
make check-exact-neighbors
```

The last three compare committed selections with the served catalog: the Shop
shelf, the HNSW anchor set and that set's exact-neighbour ground truth. A
classification, catalog or lab-product change fails them until the selection is
regenerated with `make curate-shop-collection`, `make select-hnsw-anchors` and
`make db-seed-exact-neighbors`, and reviewed.

The canonical set contains ten real-catalog requests: nine product-retrieval
cases for Recall@10, MRR and nDCG@10, plus one agent-contract case checked
through Lab 3. Historical synthetic fixtures and their operator tooling have been retired.
Historical scores do not certify the real catalog. The committed real-catalog baseline over the
nine product-retrieval cases reads Recall@10 1.0,
MRR 0.759 and nDCG@10 0.803; both release checks passed and both eligibility
fixtures held. `data/evals/canonical_scorecard.json` records its measurement date
and source revision. The baseline and every later check search with the query
vectors recorded in `data/evals/canonical_query_vectors.json`, because Bedrock
returns a slightly different vector for the same query on each call.

## Participant completion proof

The canonical scorecard above is a maintainers' release artifact. It is served
with `artifact_kind = release_baseline` and is attributed to the running
service only when its retrieval fingerprint, models, query-set hashes,
methodology hash, and live retrieval-settings hash all match. It never proves
an attendee's repairs.

Attendees prove each lab in the Code Editor terminal with the guide's commands;
the browser shows requests and results but grades nothing. For Labs 1 and 2,
`uv run python scripts/lab_request.py send --lab N --phase after` repeats the
saved request against the applied repair, and
`uv run python scripts/prove_lab.py --lab N` runs the mission request through
the production search path, checks it and records the new `search_event_id`s.
`lab_state.py advance --lab 1` and `--lab 2` run the same checks before they
prepare the next lab. Lab 3 grades the attendee's own persisted agent run:
`uv run python scripts/grade_setup_run.py` selects the newest grounded setup answer
since Lab 3 started, or the newest answered setup run if none is grounded.
`--run-id` selects a specific setup run. It checks that run and the newest 100W
answer without generating a new answer. It verifies whether the
application deployed now and the SQL Aurora runs now are the ones that made it, and
whether a deploy the attendee made since Lab 3 started produced it. Completion also
checks the saved 100W follow-up for a fresh search, current monitor specification,
matching deployment, and a checked answer or relevant decline. The setup answer must
carry its finished-draft support review. Each check carries its falsifier.

State inspection is separate and proves no result:
`uv run python scripts/lab_state.py validate --lab N --database-url "$DATABASE_URL"`
and `GET /api/labs/state` report the saved source and the SQL Aurora last applied,
per lab. The offline suite covers the checks (`tests/test_lab_checks.py`,
`tests/test_lab_proof.py`, `tests/test_prove_lab.py`). Against Aurora, a
maintainer checks the answers a clean checkout ships, as the release workflow
does: `scripts/prove_lab.py --lab 1 --reference`, `--lab 2 --reference` and
`--lab 3 --save-receipt PATH`. A reference check records no completion.

## Optional Vector index at scale lens

The committed HNSW anchors and measurements now describe the selected real
`reviews-2023-v2` catalog. The service checks corpus and artifact compatibility
before serving the instrument. These measurements cover the recorded anchor set
and conditions; they do not establish relevance quality or a performance promise
for another Aurora instance. See [the methodology](docs/benchmark-methodology.md).

## Optional exercise beats

None of these sits on the required participant path. AgentCore Memory is
provisioned and connected by the workshop stack; its exercise remains optional.
Runtime and Gateway are required by Lab 3; observability export and the
extensions below do not add a required lab.

- **AgentCore Memory** uses four built-in strategies: semantic facts, user
  preferences, session summaries and episodes with actor-scoped reflections.
  All four can supply agent context. Readiness requires the expected active
  strategies and namespaces. Bootstrap's `scripts/checks/verify_session_memory.py`
  checks event storage, strategy reads, recall and actor isolation through the
  runtime API. The [29 September rehearsal](docs/evidence/fresh-account-2026-09-29.md)
  verified extraction and a cited answer in a new session, with an earlier
  grounding refusal retained in the evidence.
- **Gateway documentation** in `docs/mcp-interoperability.md` explains why
  transport authentication does not replace the application authorization boundary.
  `scripts/checks/tool_contracts.py --check` checks local contracts;
  `make verify-agent` exercises the deployed Gateway and Aurora tools.
- **AgentCore Observability** (`service/telemetry.py`,
  `service/telemetry_contract.py`, `docs/telemetry-contract.md`) is off unless
  an operator installs the optional `agentcore-observability` extra and sets
  `MOSAIC_AGENTCORE_OBSERVABILITY=true`. `tests/test_telemetry_contract.py`
  covers the projection's shape, its default-off behavior, and its content
  exclusions offline. Spans reaching CloudWatch as a participant is **VERIFIED**
  by the 15 November 2026 test event (build 6400f30b, host upgraded in place to
  source f3bd45c8): at 16:35 UTC, signed in as the workshop participant role,
  CloudWatch GenAI Observability showed the Retrieval agent and the tools
  Runtime, and trace 6af9d58d... for Alex's setup request held 35 agent spans,
  the Gateway `search_products` and `explain_retrieval` tool calls, and no
  errors. Whether spans arrive in an operator's own collector is **PENDING
  RUNTIME VERIFICATION**; that validation stays open until an operator runs it
  against their collector.
- **Managed Runtime and Gateway** are required, provisioned resources for Lab 3,
  documented in `docs/agentcore-runtime.md`. The 26 September test event restored
  Aurora successfully but its tools Runtime failed in an unsupported physical AZ.
  The [29 September deployment](docs/evidence/fresh-account-2026-09-29.md) passed
  provisioning and managed-agent rehearsal. Its subsequent cache/bootstrap
  correction still needs pristine provisioning under its new release pin.
- **Postgres 18 facts** (`docs/postgres-18.md`) records the engine and
  extension versions the connected cluster reports and what this pipeline uses.
  It makes no version-to-version performance claim, and none may be added until
  one is measured on this corpus.

## Release measurement checks

The committed canonical scorecard and stage ablation record their measurement
dates and immutable source revisions. The running service checks their retrieval, methodology,
model, query-set, and configuration identities before attributing them.
The 17 September audit concerned the historical catalog. Its scorecard and
HNSW attribution do not certify the current catalog or participant repairs.

Run `make score-evals` from the clean release candidate to detect live quality
regressions. If a covered source or configuration change invalidates the
baseline, review the new ranked results before using `--write-baseline`, then
re-measure the stage ablation. Re-measure the HNSW artifact when its corpus or
measurement conditions change.

## Clean-account acceptance test

Release readiness requires one recorded Workshop Studio rehearsal:

1. deploy the nested templates in a clean environment;
2. synchronize the three `real-catalog/real-catalog.tar.gz.part-*` objects;
3. join and verify them with `scripts/catalog/real_catalog_cache.py join`;
4. confirm the joined archive's SHA-256 matches `db/config/real-catalog-cache.json`;
5. run `make db-bootstrap-schema` (shared schemas and lab tables, no synthetic rows);
6. save `build/bootstrap-timings.tsv` and restore with
   `--report build/real-catalog-restore.json` to record schema, restore and index times;
7. run `make db-verify-bootstrap` to verify the pinned 553,911 real products and
   saved vectors, required full-text, fuzzy matching and HNSW indexes, real vocabulary and receipts,
   with zero historical products, brands or search documents;
8. rehearse Labs 1, 2, and 3, including independent reset and solution paths;
9. rehearse Cohere reranking and Ask Mosaic cold starts, recording prior model
   canaries or requests; warmed probes cannot support a cold-start claim;
10. record deployment, transfer, bootstrap, index, first-query, reranker, and
   agent timing;
11. verify laptop, tablet, mobile, and projector layouts.

The [26 September fresh-account record](docs/evidence/fresh-account-2026-09-26.md)
verifies deployment, real-only restore, repeated lab repairs, access controls,
bounded load and browser checks for its recorded source revision. The broader
rehearsal remains incomplete: physical projector checks, human completion timing,
controlled UI race checks, cold-start timings and reviewed relevance measurements
are still owed.
Later source revisions need their own acceptance evidence.

## Release rule

A release candidate is ready only when:

- source and Workshop Studio pin the same immutable source revision;
- Workshop Studio validators and CloudFormation lint pass;
- the three approved Bedrock model IDs match infrastructure, IAM, runtime, and
  intake records;
- all repository and Aurora-backed gates pass;
- the clean-account acceptance record contains real measurements and no
  unresolved participant-path blocker.
