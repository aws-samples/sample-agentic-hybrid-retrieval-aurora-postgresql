# Managed Retrieval agent

Mosaic runs the Retrieval agent, built with Strands, in Amazon Bedrock AgentCore
Runtime. It calls three SQL capabilities through an IAM-authenticated AgentCore Gateway:

- `mosaic___search_products`: hybrid search, rank fusion and reranking.
- `mosaic___get_product_evidence`: source records for a retrieved product.
- `mosaic___explain_retrieval`: saved search and ranking details.

Gateway forwards MCP requests to a separate tools Runtime. Both runtimes use
private VPC access to Aurora and read their database credential from Secrets
Manager. The browser reaches Mosaic through CloudFront; the API invokes Runtime
with IAM credentials. The browser never receives AWS credentials.

Aurora remains the authority for products, evidence, search runs and citations.
Strands chooses tools; application code enforces retrieval scope, product
ownership, the tool budget and citation checks. Amazon Bedrock supplies Cohere
Embed v4, Cohere Rerank 3.5 and Claude Sonnet 5.5. AgentCore Memory provides semantic
facts, preferences, summaries and episodes. See [conversation memory](session-memory.md).

## Gateway authentication and tracing

`service/gateway_tools.py` sends MCP JSON-RPC calls signed with botocore SigV4
and refreshed execution-role credentials. The supplied Strands tool adapters
preserve retrieval scope and validate the deployed source digest. Mosaic does
not need an additional proxy process to authenticate these calls.

For a generic Strands MCP client, the official
[Strands IAM transport](https://strandsagents.com/docs/user-guide/sdk/tools/mcp-tools/)
uses `mcp-proxy-for-aws`. Adopting that transport here would require preserving
Mosaic's source, evidence and authorization checks; it is not a participant
installation step or a fix for unsupported VPC zones.

Every search records the participant SQL Aurora ran it with
(`search_sql_sha256`, read from the record `scripts/apply_search_functions.py`
writes on `search_hybrid_rrf`). A search through Gateway therefore names the
Lab 1 and Lab 2 files that produced it: `deploy_agentcore.py verify` fails unless
its own search through Gateway ran the workspace's SQL, and `scripts/ask_agent.py`
prints each catalog tool's route and, under each search, whether Aurora ran the
lab files in Code Editor. Ask Mosaic tags the same route and SQL on each step.

## Observability

When the stack sets `MOSAIC_OBSERVABILITY=on`, both runtimes start their server
under the AWS Distro for OpenTelemetry launcher (`deploy/agentcore/entrypoint.py`;
the image installs the `agentcore-observability` extra). Anything else, including
unset, starts them untraced, so the image behaves as before on an older stack, and
a missing launcher starts the server untraced with the reason in the runtime log:
tracing never decides whether Lab 3 runs. Runtime sets
`AGENT_OBSERVABILITY_ENABLED`, which sends the agent's Strands spans (model calls
and each tool call) and the tools runtime's spans (`mcp tools/call`, the Cohere
embedding and rerank calls) to X-Ray. X-Ray accepts them only once CloudWatch
Transaction Search is on; before that the exporter logs `400 Bad Request` and the
agent is unaffected. Each runtime keeps its spans in its own log group, in the
`spans` stream. The trace context crosses Gateway: on a Workshop Studio test event
on 13 October one trace held the agent's `execute_tool search_products`, its call
to Gateway, and the tools runtime's `mcp tools/call search_products` with its
embedding and rerank spans. Gateway's own spans need Gateway trace delivery,
which the stack does not configure. The image sets
`AWS_GENAI_CONTENT_EXTRACTION_OPT_OUT=true`, which keeps prompt and answer text on
the spans the agent trace view reads.

The image pins ADOT 0.22.0 to recover when a metadata credential lookup returns
no credentials. Earlier versions cached that result and kept sending unsigned
exports, producing `Failed to load AWS Credentials` followed by `403 Forbidden`.
The [upstream fix](https://github.com/aws-observability/aws-otel-python-instrumentation/pull/941)
retries credential resolution on the next export. CI tests that recovery with the
runtime extra installed. A successful agent answer or an error-free trace summary
does not establish trace completeness. Compare the saved tool calls with the
downstream MCP spans and inspect both runtime log groups for export failures.

The workshop stack's `AgentObservability` parameter (default `enabled`) sets the
switch. When enabled, a custom resource turns on Transaction Search unless the
account already has it, and reports any problem without failing the stack, since
Lab 3 needs no traces. Both runtime roles may write X-Ray spans and
`bedrock-agentcore` metrics, and the participant role carries the AWS managed
`CloudWatchReadOnlyAccess`. A participant opens the CloudWatch console's **GenAI Observability**
page, then **Agent Observability** (earlier named **Bedrock AgentCore**), and finds their run under the Retrieval agent runtime's
sessions.

Runtime returns only a status to the caller when the Retrieval agent fails, never its
explanation, so it logs the cause (`Agent request failed with HTTP 503:
ThrottlingException`, for example) to its runtime log group, and the participant's
message names the status and points there. See
[the telemetry contract](telemetry-contract.md) for the Aurora receipts that prove
lab behavior.

## Workshop deployment

The Workshop Studio stack creates an immutable, KMS-encrypted ECR repository, two runtimes, Gateway target,
execution roles, encrypted logs and Memory. Bootstrap builds and pushes the ARM64
container image first, so CloudFormation creates the runtimes, Gateway and CloudFront
while it restores the real catalog with its saved vectors. It then connects the managed
resources and proves a search through Gateway before declaring the application ready.
The optional Scale & HNSW page's exact neighbours and quantized indexes build afterwards,
in the `mosaic-hnsw-prepare` unit.

Participants build `create_agent` in [labs/lab3_reason/agent.py](../labs/lab3_reason/agent.py).
The SQL they repaired in Labs 1 and 2 travels with the tools image.

```sh
uv run python scripts/deploy_agentcore.py tools
uv run python scripts/deploy_agentcore.py deploy
uv run python scripts/deploy_agentcore.py verify
```

Deployment updates both runtimes, waits until the DEFAULT endpoints serve the
new versions, synchronizes Gateway and exercises real Aurora search and scoped
evidence. A deployment receipt records the source digest, runtime and search ID.
The image is built from the locked dependencies and an explicit list of
application files; credentials, local caches and symlinks are excluded. Both
runtimes use the same image, with `MOSAIC_RUNTIME_MODE` selecting HTTP agent or
MCP tools. Bootstrap publishes `bootstrap-<SourceRevision>` before releasing
CloudFormation; participant deployments use a content-derived immutable tag and
update both runtimes by ECR digest. Repeating a completed build reuses its image.
Docker and registry permissions are prepared on the Code Editor host. Its push
permissions are scoped to this repository; runtime roles have pull access only.
Registry login credentials exist only in a private temporary directory and are
removed after the command. ECR scans images on push. Only untagged images expire;
tagged images and the repository are retained for explicit event cleanup.

Both runtimes set `PlatformVersion: V1`, and every deploy update names V1 too, so a
runtime found on another platform moves back in place. They stay on V1 until AWS
retires it. AgentCore Runtime makes V2 the default for runtimes created from 12 November
2026; V2 restores each instance from a snapshot taken once per version, so an update
takes minutes to reach READY rather than seconds, and Lab 3's deploy times, like every
event proof, were measured on V1. Only the facilitator's
[readiness record](event-readiness.md#agentcore-runtime-platform) judges the platform;
setup and a participant's deploy never fail on it.

Runtime packaging creates no S3 buckets and requires no access-logging
suppression. The separately published workshop catalog remains in Studio S3
assets. Fresh-account acceptance must verify image publication, both protocols,
Gateway discovery and the participant's deploy command.

## Runtime boundary

The HTTP runtime entry point is `deploy/agentcore/run.py` on port 8080; the MCP
tools entry point is `deploy/agentcore/run_tools.py` on port 8000. The HTTP adapter
supports health, source/readiness status, answers and streamed answers. It uses
the same agent and citation path as the Mosaic API.

Each invocation binds the workspace source digest. Stale deployed code is
rejected with a command to redeploy. A fresh Runtime session is used per
invocation; Mosaic's Aurora session records retain the conversation. Only the
opaque browser capability is forwarded for shopper ownership. A supplied actor
ID or untrusted browser header cannot select another shopper.

The adapter closes the upstream stream and releases its admission slot on
completion, client disconnect or cancellation. AWS invocation failures produce
an actionable participant message; sensitive SDK details stay out of responses.

## Configuration

Bootstrap supplies these values; participants do not copy credentials:

| Setting | Purpose |
|---|---|
| `MOSAIC_AGENTCORE_RUNTIME_ARN` | Retrieval agent endpoint invoked by the Mosaic API |
| `MOSAIC_AGENTCORE_TOOLS_RUNTIME_ARN` | SQL tools runtime updated by deployment |
| `MOSAIC_AGENTCORE_GATEWAY_URL` | Signed MCP destination |
| `MOSAIC_AGENTCORE_GATEWAY_ID`, `MOSAIC_AGENTCORE_GATEWAY_TARGET_ID` | Tool synchronization |
| `MOSAIC_RUNTIME_IMAGE_REPOSITORY` | This account's ECR repository URI |
| `MOSAIC_RUNTIME_MODE` | `agent` or `tools`, set by each native Runtime |
| `MOSAIC_EDITOR_STACK` | Native resource discovery |
| `MOSAIC_DATABASE_SECRET_ARN` | Runtime's least-privilege Aurora credential |
| `MOSAIC_CATALOG_DATASET` | Selected manifest-backed real catalog |
| `MOSAIC_AGENTCORE_MEMORY_ID` | Preconfigured conversation memory |

Retrieval settings remain in `db/config/retrieval.yaml`. The runtime environment
selects the same model IDs and catalog as the API. Product evidence is read fresh
from Aurora even when Memory recalls a preference.

## Shared service settings

The stack sets the model and catalog values; the database secret supplies the
connection. These settings also apply to the HTTP service and container path:

| Setting | Runtime source and behavior |
|---|---|
| `DATABASE_URL` | Read from Secrets Manager when `MOSAIC_DATABASE_SECRET_ARN` is set; never put it in the package |
| `BEDROCK_REGION` | Deployment region; defaults to the AWS region |
| `BEDROCK_EMBED_MODEL_ID`, `BEDROCK_RERANK_MODEL_ID`, `BEDROCK_CHAT_MODEL_ID` | Pinned stack model IDs; embedding, reranking and agent/answer model respectively |
| `EMBEDDING_PROVIDER`, `RERANK_PROVIDER`, `RERANK_REQUIRED` | Stack selects Bedrock and requires reranking |
| `ALLOW_DEVELOPMENT_EMBEDDINGS` | False in the workshop; saved source vectors and Bedrock query vectors are required |
| `MOSAIC_SOURCE_REVISION`, `AURORA_INSTANCE_CLASS` | Stack revision and database class recorded with results |
| `MOSAIC_DB_STATEMENT_TIMEOUT_MS`, `MOSAIC_DB_LOCK_TIMEOUT_MS` | Bound Aurora statement and lock waits; defaults come from service configuration |
| `MOSAIC_AGENT_TURN_DEADLINE_SECONDS` | Bounds the model/tool loop |
| `MOSAIC_MAX_CONCURRENT_MODEL_RUNS`, `MOSAIC_MODEL_RATE_LIMIT_PER_MINUTE` | API admission limits; Runtime also has managed scaling controls |
| `CORS_ORIGINS`, `MOSAIC_CODE_EDITOR_URL` | Browser API origin and editor link; not agent tool credentials |
| `MOSAIC_REQUIRE_ORIGIN_VERIFICATION`, `MOSAIC_ORIGIN_VERIFY_SECRET` | CloudFront/API ingress protection; the Runtime invocation is protected by IAM and does not receive this secret |
| `MOSAIC_AGENTCORE_OBSERVABILITY`, `MOSAIC_AGENTCORE_CAPTURE_CONTENT` | Service-side flags for Mosaic's own spans, separate from the launcher switch `MOSAIC_OBSERVABILITY` above. Disabled unless the operator configures an exporter and explicitly opts into content capture. With them off, each saved run and search still records the trace ID of the launcher's request trace |

## Release acceptance

Offline contracts are necessary but do not establish a working managed service.
Before release, deploy the exact source and verify Gateway discovery, Aurora
search and evidence, an actual cited agent answer, a changed-requirement follow-up,
streaming, shopper isolation and Memory. A stale workspace must fail before it
can receive credit for a deployed reference implementation. Record the account,
source revision, source digest and live run IDs in the release evidence.
