<div align="center">

# Build agentic hybrid retrieval with Amazon Aurora PostgreSQL

**Full-text, fuzzy and semantic search fused in SQL, reranked with Amazon Bedrock, and a
Retrieval agent on Amazon Bedrock AgentCore that answers with sources.**

[![CI](https://img.shields.io/github/actions/workflow/status/aws-samples/sample-agentic-hybrid-retrieval-aurora-postgresql/ci.yml?branch=main&style=for-the-badge&label=CI&logo=githubactions&logoColor=white)](https://github.com/aws-samples/sample-agentic-hybrid-retrieval-aurora-postgresql/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/aws-samples/sample-agentic-hybrid-retrieval-aurora-postgresql/github-code-scanning%2Fcodeql?branch=main&style=for-the-badge&label=CodeQL&logo=github&logoColor=white)](https://github.com/aws-samples/sample-agentic-hybrid-retrieval-aurora-postgresql/actions/workflows/github-code-scanning/codeql)
[![License: MIT-0](https://img.shields.io/badge/license-MIT--0-0A7BBB?style=for-the-badge)](LICENSE)

[![Amazon Aurora PostgreSQL](https://img.shields.io/badge/Amazon%20Aurora-PostgreSQL-4169E1?style=for-the-badge&logo=postgresql&logoColor=white&labelColor=232F3E)](https://aws.amazon.com/rds/aurora/)
[![Claude in Amazon Bedrock](https://img.shields.io/badge/Amazon%20Bedrock-Claude-D97757?style=for-the-badge&logo=claude&logoColor=white&labelColor=232F3E)](https://aws.amazon.com/bedrock/anthropic/)
[![Cohere Embed and Rerank in Amazon Bedrock](https://img.shields.io/badge/Amazon%20Bedrock-Cohere%20Embed%20%C2%B7%20Rerank-39594D?style=for-the-badge&labelColor=232F3E)](https://aws.amazon.com/bedrock/cohere/)
[![Amazon Bedrock AgentCore](https://img.shields.io/badge/Amazon%20Bedrock-AgentCore-FF9900?style=for-the-badge&labelColor=232F3E)](https://aws.amazon.com/bedrock/agentcore/)
[![Strands Agents](https://img.shields.io/badge/Agent%20framework-Strands%20Agents-3F8624?style=for-the-badge&labelColor=232F3E)](https://strandsagents.com/)

[![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-009688?style=for-the-badge&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP tools through AgentCore Gateway](https://img.shields.io/badge/MCP-AgentCore%20Gateway-000000?style=for-the-badge&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)

[The scenario](#the-scenario) · [Labs](#what-you-build) · [Architecture](#architecture) ·
[How it works](#how-hybrid-retrieval-works) · [Run the workshop](#run-the-workshop) ·
[Use it in your project](#use-it-in-your-own-project) ·
[Production](#before-you-run-it-in-production)

</div>

This repository contains **Mosaic**, the sample product discovery application for the
workshop *Build agentic hybrid retrieval with Amazon Aurora PostgreSQL*. In three
hands-on labs you repair hybrid search in Amazon Aurora PostgreSQL, tune how its results
are ranked, and then build and deploy a Retrieval agent with Strands Agents on Amazon
Bedrock AgentCore that answers with sources.

The catalog holds **553,911 real products from the Amazon Reviews 2023 dataset**, with
saved Cohere Embed v4 embeddings. Alex, the shopper in the story, is fictional; every
search and answer runs against the real catalog and its source records.

> **Attending the workshop?** Your account, Aurora cluster, application and terminal are
> already prepared, so there is nothing to install. Follow your Workshop Studio guide and
> open [START_HERE.md](START_HERE.md) in Code Editor.

## The scenario

Alex is a software engineer setting up a home office. He has a desk and a laptop, and
needs headphones, a monitor and a chair, with sources behind each recommendation. Each
lab takes one part of that request and starts from a failure you can observe: a results
page that looks plausible but does not include the product Alex wanted, with no error
to explain why. Shop opens on the search beside Alex's home office, with a named pin on each
piece he still needs; a pin selects the same piece in the row of three under the room. Each
shows the product its lab works with, in that product's catalog photo, and opens the lab's view:
**Follow the search** and **Compare rankings** open the Playground's Lab 1 and Lab 2
examples, and **Read the source** opens **What do the sources say?**, which shows the newest
saved Ask Mosaic answer for each piece beside the records it cites.

## What you build

Each lab follows the same cycle: **Broken → Diagnose → Fix → Prove**. You trace the
failing request, repair the marked code, apply or deploy it, and prove the fix against
the same request. Your repairs carry forward from one lab to the next.

| Lab | Question to answer | Where you work |
|---|---|---|
| **Lab 1: Retrieve - Debug hybrid search** | Can search find Alex's Logitech Zone 900 headphones from a mistyped listing ID? | [`labs/lab1_retrieve/`](labs/lab1_retrieve/) |
| **Lab 2: Rank and rerank - Tune rank fusion and reranking** | Which candidates survive rank fusion, and how does reranking change their order? | [`labs/lab2_rank/`](labs/lab2_rank/) |
| **Lab 3: Reason - Build and deploy the Retrieval agent** | Can your Retrieval agent complete Alex's setup, support each choice with sources, and respond when his requirements change? | [`labs/lab3_reason/`](labs/lab3_reason/) |

In Labs 1 and 2, repair the SQL, apply it to Aurora and try Alex’s searches in
**Shop**. For Alex’s monitor, **Why this match** shows how reranking changed its position in that search.
In **Playground**, Lab 1's request switches between the saved Before and After of the same
request: where each search placed Alex's headphones, and the ID he typed against the listing's.
**What changed?** moves to the After, and **Inspect the match** shows the fuzzy match's fusion
arithmetic from that search's saved receipt.
Lab 2's request draws Aurora's combined order beside the reranked one, with a line for each
product that reached the final eight. Follow a monitor to see its position in each search, the
fusion arithmetic beside the values Aurora saved, the reranker's score, and what its listing
says against the request. **Retrieve** and **Rank** switch between the two views, and **Check
the 100W follow-up** opens Ask Mosaic with Lab 3's follow-up question ready to send.
In Lab 3, build the Retrieval agent in Python and deploy it to AgentCore
Runtime. In **Ask Mosaic**, select **Complete my setup** and check the sources
behind the chair recommendation. Select a citation number to see the marked passage
in the listing or review beside the answer, or below it on a phone. Check whether
the answer check saved that passage or Mosaic suggests it for inspection.
Choose **New conversation** for the 100W question.
It opens an empty question box and clears Shop filters for the new chat.
Grade both saved answers in the terminal. Then ask a shopping question of your own
and change one requirement in the same chat. Compare the new pick with the first one.
Optional exercises cover
a smaller and faster HNSW index for filtered semantic search, AgentCore Memory, building your
own retrieval tool and reviewing recorded results; **Lab 2 in depth** compares weighted and
standard rank fusion.

## Architecture

![Hybrid retrieval architecture with an Ask Mosaic path and a Shop path. Alex uses the Mosaic API on CloudFront and EC2. On the Ask Mosaic path, the Retrieval agent runs on AgentCore Runtime with Strands and Claude Sonnet 5.5 and calls MCP tools through AgentCore Gateway; the SQL tools, on a second AgentCore Runtime, embed and rerank with Cohere models in Amazon Bedrock and query hybrid SQL and evidence in Aurora PostgreSQL. AgentCore Memory is optional. On the Shop path, the Mosaic API runs the same search without the agent: Cohere Embed v4 and Cohere Rerank 3.5 in Amazon Bedrock, then Aurora. Only the agent uses Claude.](docs/images/architecture.png)

| Component | Role |
|---|---|
| **Amazon Aurora PostgreSQL** | Stores products, vectors, source records and saved searches. Runs full-text search, fuzzy matching and semantic search, and combines their rankings, all in SQL. |
| **Amazon Bedrock** | Provides Cohere Embed v4 for query embeddings, Cohere Rerank 3.5 for reranking, and Claude Sonnet 5.5 for the Retrieval agent. |
| **Amazon Bedrock AgentCore** | **Runtime** hosts the Retrieval agent and its SQL tools, **Gateway** exposes the tools over MCP, and **Memory** holds optional conversation context. Product facts always come from Aurora. |
| **[Strands Agents](https://strandsagents.com/)** | The Python framework the Retrieval agent is built with. |
| **Mosaic** | A FastAPI service and React interface. **Shop** runs the same search as the agent's SQL tools without asking the Retrieval agent, **Ask Mosaic** sends questions to the Retrieval agent, and **Playground** shows saved searches, rankings, tool calls and sources. |

## How hybrid retrieval works

![The four stages, left to right: Retrieve runs full-text search, fuzzy matching and semantic search in Aurora PostgreSQL; Rank combines the three lists with reciprocal rank fusion; Rerank uses Cohere on Amazon Bedrock to check fit; Reason uses a Strands agent on AgentCore Runtime to help Alex decide.](docs/images/retrieval-pipeline.png)

1. **Retrieve.** Under the same SQL filters, three searches each return a ranked list:
   PostgreSQL full-text search (`tsvector`) for terms and IDs, `pg_trgm` fuzzy matching
   for misspellings, and `pgvector` semantic search (HNSW) for meaning.
2. **Rank.** Reciprocal rank fusion (RRF) combines the lists by position, because each
   search scores on its own scale, and keeps a shortlist.
3. **Rerank.** Cohere Rerank 3.5 compares each shortlisted product with the request and
   reorders the shortlist. It cannot recover a product that never reached it.
4. **Reason.** The Retrieval agent chooses its searches, reads specifications and
   reviews, and answers with sources. A citation identifies a source but does not prove
   the claim, so the application checks every drafted answer: each citation must name a
   record the agent was given, and measurements must match the cited property and unit.
   A separate model review then checks the finished draft for unsupported claims,
   contradictions and compatibility assumptions, quoting its cited records. An
   incomplete or rejected review prevents delivery. This model check can still
   make mistakes; inspect the sources before relying on a recommendation.
   `scripts/read_citation.py NUMBER` prints the whole record behind one citation in your
   graded setup run, marking the passage the answer check saved as support, or a
   suggested line to read when it saved none. `--run-id` reads another run.

Everything search reads or runs lives in one schema, `mosaic_search`: the
`product_listing` table with one index per search, the `product_listing_view` that every
search reads, and the functions the labs repair. Run
`\sf mosaic_search.search_hybrid_rrf` in `psql` to print the SQL Aurora runs. Candidate
limits, the RRF constant and other settings are in
[`db/config/retrieval.yaml`](db/config/retrieval.yaml), and the
[architecture guide](docs/architecture.md) covers the design in depth.

## Run the workshop

The workshop runs in AWS Workshop Studio, which provisions the Aurora cluster, the
Mosaic application, Code Editor and model access for each participant.

1. Open **Getting started** in your Workshop Studio guide.
2. Open Code Editor beside the guide and follow [START_HERE.md](START_HERE.md).
3. Run the catalog readiness check, save Lab 1's failing search, and begin Lab 1 by
   opening `hybrid_search.sql` in Code Editor.

Claude Code in the prepared terminal acts as a coding coach. [AGENTS.md](AGENTS.md),
loaded through [CLAUDE.md](CLAUDE.md), gives it the lab map, validation commands and
exercise boundaries, so it offers hints before answers. The workshop's managed Claude Code settings start
it in auto mode: it edits files and runs commands without asking, and Claude Code blocks
actions it judges risky. Press **Shift+Tab** for manual mode, which asks first.

The commands you use most:

| Purpose | Command |
|---|---|
| See where each lab stands | `uv run python scripts/lab_state.py status` |
| Hand off Lab 1: prove it and prepare Lab 2 | `uv run python scripts/lab_state.py advance --lab 1` |
| Hand off Lab 2: prove it and prepare Lab 3 | `uv run python scripts/lab_state.py advance --lab 2` |
| Deploy your Retrieval agent (Lab 3) | `uv run python scripts/deploy_agentcore.py deploy` |
| Ask the deployed Retrieval agent from the terminal | `uv run python scripts/ask_agent.py "QUESTION"` |
| Grade Lab 3: your setup run and 100W answer | `uv run python scripts/grade_setup_run.py` |
| Catch up by installing a lab's reference answer | `uv run python scripts/lab_state.py finish --lab N` |

If the terminal disconnects during either required Lab 3 question, wait a minute and
run the grading command. It checks the saved runs before asking you to repeat a question.

A successful deploy or a plausible answer is not completion: each lab ends with the
guide's checks against the same request, run on the state you applied or deployed.
On a terminal each result is coloured: green for passed, red for failed and yellow for
needs attention, and the lines to read first are bold. The words always print, so a log
or pipe gets the same plain text. Each command ends with a blank line and a `Next:` line
naming the step after it.

A search can call Amazon Bedrock twice, for the query embedding and for reranking, and
waits 10 seconds for each attempt. If no attempt answers, the command stops with `This
search stopped: Amazon Bedrock's reranking call did not answer within 10 seconds, even after
retrying.` Run the same command again; nothing in your lab changed.

Facilitators check every event account before the event with
`uv run scripts/event_readiness.py --accounts DIR`, one Ops credential file per account.
Each box records its own readiness when bootstrap ends, including whether both AgentCore
runtimes run on platform V1; see [event readiness](docs/event-readiness.md).

### Run it in your own account

To run the labs outside an AWS event, in an account you own, follow
[Run Mosaic in your own account](docs/run-in-your-own-account.md). Read its first section
before you deploy:

- One CloudFormation stack creates a new Aurora PostgreSQL cluster (`db.r8g.2xlarge` by
  default), an EC2 host for Code Editor and the storefront, a VPC with a NAT gateway, two
  CloudFront distributions, Amazon Bedrock AgentCore Runtimes, a Gateway and Memory, Lambda
  functions and Secrets Manager secrets.
- The Aurora writer, the host and the NAT gateway bill by the hour until you delete the
  stack, whether or not you use the labs. Section 1 lists every resource's us-east-1 list
  price on 6 November 2026 and what makes it grow.
- You build the catalog yourself first, on a temporary builder host and staging database:
  7 hours 39 minutes in the proof run, and about $33 of Cohere Embed v4 input tokens at the
  rate that account was billed.
- The storefront is reachable without a login, and the Code Editor URL carries its access
  token. The sample is for one person in an account you control; see
  [security boundaries](docs/security-boundaries.md).
- [Tear down](docs/run-in-your-own-account.md#6-tear-down) deletes the stack and lists
  what outlives it.

## Use it in your own project

Connect your agent to the retrieval tools, then add the skill to guide its workflow. In
Mosaic, **Playground → Use it in your own agent** links to the MCP setup and HTTP
contracts, the agent skill, and the search SQL with its adaptation guide.

- [Adapt the implementation](docs/use-in-your-app.md) maps the schema, retrieval SQL,
  ranking, evaluations and citation checks to the files you change.
- The [agentic hybrid retrieval skill](skills/mosaic-hybrid-retrieval/SKILL.md) gives your
  agent instructions for finding products, comparing them and checking sources. Keep
  its reference files together and follow the
  [adaptation checklist](skills/mosaic-hybrid-retrieval/references/adapting.md).
- [MCP integration](docs/mcp-interoperability.md) connects another agent host to the
  catalog tools.
- [Build a retrieval tool](docs/build-retrieval-tool.md) is an optional extension for
  applying your own filtering rule.

The skill requires a running Mosaic service or compatible backend, configured with its
URL and authentication; a workshop endpoint expires with its event. The catalog tools
are read-only, although each search appends an audit record. MCP tool annotations and
skill instructions do not grant or restrict database access: the service validates
requests and the database role enforces privileges. See
[the access boundary](docs/mcp-interoperability.md#permissions-and-workflow-guidance).

## Before you run it in production

The workshop runs one app for one person. These measurements and us-east-1 list prices
(6 November 2026) help you size your own deployment.

- **Model cost.** A search never calls Claude. It makes at most two model calls, one to
  embed the request and one to rerank, about $2 to $4 per 1,000 searches, almost all of
  it reranking. Only the Retrieval agent uses Claude, billed by its tokens, and each run
  records its token counts.
  [Run Mosaic in your own account](docs/run-in-your-own-account.md#1-what-you-get-and-what-it-costs)
  lists every price.
- **Vector index size.** The full-precision HNSW index for 553,911 products is 4.5 GB. A
  `halfvec` index is a third of that and finds the same 98.63% of the true 10 nearest
  products. A binary index is 5% of it and reaches 99.2% when its nearest 100 are sorted
  again at full precision. See the
  [saved scale benchmarks](docs/current-scale-benchmarks.md#representations).
- **Memory and Optimized Reads.** Mosaic's working set (table, vectors and index) is
  13.0 GB, and a `db.r8g.2xlarge` gives its buffer cache 41.5 GiB. Aurora Optimized Reads
  (`db.r8gd`) adds an NVMe cache that helps only once the working set outgrows memory. At
  full memory it cost 13% more an hour for slightly fewer searches. With memory cut to
  2 GiB on purpose, it served 3.7 to 14 times as many. See the
  [instance comparison](docs/hardware-comparison-2026-09-26.md).
- **Storage and capacity.** Both Mosaic clusters use Aurora I/O-Optimized storage, and
  section 1 of the own-account guide explains when Standard costs less. Aurora
  serverless suits idle or spiky traffic: at $0.16 per ACU-hour it costs less than the
  `db.r8g.2xlarge` writer only while it averages under about 9 ACUs.
- **Agent cost.** Every round of tool calls resends the agent's instructions, tool
  definitions and earlier results. Mosaic turns on Bedrock prompt caching for the agent loop
  and the cited answer's fixed prompt, which cut input cost by 40% over six measured turns
  ([evidence](docs/evidence/agent-prompt-caching-2026-11-09.md)). Amazon Bedrock Model
  Distillation is not currently available for Anthropic models.
- **Security and operations.** Add sign-in, per-user quotas and a retention policy for
  search records and memory. See [security boundaries](docs/security-boundaries.md) and
  the [production checklist](docs/production-readiness.md).

## Repository layout

| Path | Contents |
|---|---|
| [`labs/`](labs/) | One folder per lab: the file you edit, a short README and the reference answer in `solution/` |
| [`db/`](db/) | Schema, search SQL in install order, indexes, retrieval settings and catalog contracts |
| [`service/`](service/) | The FastAPI service: retrieval, agent tools, evidence and citation checks |
| [`ui/`](ui/) | The React interface: Shop, Playground and Ask Mosaic |
| [`deploy/`](deploy/) | AgentCore Runtime entry points, the container image and the host bootstrap |
| [`mcp-server/`](mcp-server/) | The MCP adapter for the catalog tools |
| [`skills/mosaic-hybrid-retrieval/`](skills/mosaic-hybrid-retrieval/) | A portable agent skill for hybrid product retrieval |
| [`scripts/`](scripts/) | Participant commands at the top level; maintainer tooling in `catalog/`, `evals/`, `bench/` and `checks/` |
| [`data/`](data/) | Lab missions, evaluation cases and saved benchmark measurements |
| [`docs/`](docs/) | Architecture, operations and adaptation guides ([documentation map](docs/index.md)) |
| [`tests/`](tests/) | Offline tests and tests that run against Aurora |

## Develop and contribute

To run or change Mosaic outside a workshop event, follow
[docs/development.md](docs/development.md). There is no local database path: development
and tests use an Amazon Aurora PostgreSQL cluster with the Mosaic catalog loaded, and the
prepared catalog bundle is not stored in this repository. Read [AGENTS.md](AGENTS.md)
and the [house standards](docs/house-standards.md) before you change code, and see
[CONTRIBUTING.md](CONTRIBUTING.md) to propose a change.

Further reading:

- [Managed agent on AgentCore Runtime](docs/agentcore-runtime.md)
- [Session memory](docs/session-memory.md)
- [Documentation map](docs/index.md)

## Data and attribution

The catalog comes from **Amazon Reviews 2023** (McAuley Lab, UC San Diego). Cite it as
the publisher asks: Yupeng Hou, Jiacheng Li, Zhankui He, An Yan, Xiusi Chen, and Julian
McAuley. 2024. *Bridging Language and Items for Retrieval and Recommendation.*
[arXiv:2403.03952](https://arxiv.org/abs/2403.03952). [NOTICE.md](NOTICE.md) has the
BibTeX entry and the ESCI and WANDS citations and terms used by the evaluations. Product
names, brands and trademarks belong to their owners.

## Security

See [CONTRIBUTING.md](CONTRIBUTING.md#security-issue-notifications) for more
information. Please report a potential security issue through the
[AWS vulnerability reporting page](https://aws.amazon.com/security/vulnerability-reporting/),
not a public GitHub issue.

## License

This sample is licensed under the MIT-0 License. See the [LICENSE](LICENSE) file.
