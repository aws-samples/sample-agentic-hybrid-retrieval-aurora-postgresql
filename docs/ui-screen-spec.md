# UI route and component specification

## Shared shell

Participant-facing navigation exposes exactly Shop and Playground.
Product detail, retrieval inspection, and HNSW tuning are contextual deep
routes, not competing destinations. Mobile navigation collapses behind one menu
button.

## `/` and `/discover`

`/` opens Shop at `/catalog`. `/discover`, the address of the retired Discover
page, redirects to `/catalog#alex-profile`, Alex's brief on the Shop landing.

## `/catalog` - Shop

Purpose: establish Alex's scenario and use Mosaic as one integrated
product-discovery experience.

Landing, before a query or Ask Mosaic's picks:

- on a browser's first visit (not under automation), the guided tour: a dimmed page
  with a pulsing ring on one control at a time (search and examples, Browse all
  products, Ask Mosaic, Playground, Alex, Code Editor) and a card with Next and
  Skip the tour; the header's **Take the tour** compass replays it
  (`ui/src/tour.ts`, `ui/src/components/SpotlightTour.tsx`). The hole hugs what the
  control shows, in the control's own corner shape and inside the window, and the
  hole and card glide between stops on a critically damped spring, then hold the
  control exactly;

- centred headline, search composer, catalog scope line, and two labelled rows
  of example searches that stay in view after a search: **Lab searches** (the
  labs' requests, Lab 1 first) and **Explore**;
- Alex's room beside the headline and search (under them below 1081px and with Ask
  Mosaic open), with a Starting point / Full setup switch and three named pins;
- Alex's home office (`#alex-profile`): his quote and his three needs in a row, one
  per lab under its stage colour. A pin selects its need and moves focus to it, the
  monitor selected first. Each need shows its product's listing photo, looked up from the mission manifest's
  targets (the item's icon until it loads, and if it cannot), and one action to
  its lab's view: **Follow the search** (the Playground's Lab 1 example),
  **Compare rankings** (Lab 2's) and **Read the source** (`/labs/sources?product=chair`,
  which offers Alex's setup question in Ask Mosaic until an answer is saved). Under the
  needs, the hint and **How this works**, which starts the Shop tour;
- **Shop the workspace.**: a horizontal product shelf, category links, **Browse all
  products** and a shortcut to Meet Alex;
- one band of three columns, one per need, each linking to its category and to
  its category-scoped search from the mission manifest;
- the Ask Mosaic invitation as the closing band, then the note that Alex is
  fictional and the workspace imagery is AI-generated;
The shelf supports touch, keyboard scrolling and previous/next controls. Category
links and **Browse all products** replace the story with the full browse grid,
its existing tabs, filters and pagination.

With a query the story is not rendered. The headline stays the page's h1 for
assistive technology only, and `Results for ...` is the display line. A search
shows, in order: one strip of chips for how it ran (each search's count on the
shortlist, Combined (RRF) · shortlist, Reranked with the shortlist's size, shown)
with a link to watch the ranking change in the Playground; **Each search's top
five**, one column per search plus Combined (RRF) and Reranked, each naming the
SQL function the guides call (`search_fts`, `search_fuzzy`, `search_semantic`,
`search_hybrid_rrf`). Each column lists that search's own top five on the
shortlist, read from the search's saved receipts: a search row gives its final
position, Combined and Reranked rows their ▲/▼ movement, and rows below the page
are faded. A column is empty only when its search put nothing on the shortlist.
Where the board itself is 520 to 1040px wide, as beside an open Ask Mosaic, one table
replaces the columns: the first eight products, each with its position in every search,
the combined order and its movement, and the lab's product added when it ranked lower.
Then the result grid, eight cards a
page, each with its path: the searches that found it with their ranks, then its
combined and final positions. **Compare positions** swaps the grid for the same
products in a table with each search's rank, the combined and reranked
positions and the change, where — means that search did not return it. Before Lab 2 is prepared, Lab 2's request shows only the
lab's next step. Browsing keeps the grid.

Components:

- domain, availability, and minimum-rating filters;
- featured, rating, price, and newest sorting;
- direct hybrid search in the product grid;
- an Ask Mosaic sidecar that is the only agent composer, opened from the Shop
  header, with suggested questions drawn from the eval set;
- stable product cards with complete 3:2 premium catalog photography;
- a run status line with a segment per phase and a finding for each finished one,
  counted from the actual plan, searches, comparisons and citations; a collapsed
  "How the tools work" fold once answered, opened by default on the Builder
  view (the "Show tool calls" switch): the full Retrieval agent record ID,
  recorded steps and each search's ranks;
- agent shortlist cards labelled by the searches that retrieved them, the searches
  and constraints behind the shortlist, evidence citations, rank explanation,
  and tool receipts;
- one compact receipt vocabulary across search and agent turns: filters,
  candidates by search, fused rank, rerank, evidence IDs, and latency;
- a side-by-side comparison of two to five ticked results, served by the
  scoped compare route rather than filtered from the rendered list, so it can
  print the searches that found each product, its rank before reranking, and the
  rank shown. Offered only once a search has run, because the retrieval's
  grant is what authorises it; a product outside that grant is refused with a
  detail that names no product;
- a coverage notice above the results naming the request words the catalog
  does not carry;
- pagination;
- compact mobile filter disclosure.

API: `GET /api/catalog/products`, `GET /api/retrieval/examples`, `POST
/api/search`, `POST /api/retrieval/events/{search_event_id}/compare`, and
`POST /api/agent/answer/stream`.

## `/products/:productId` - Product evidence

Purpose: inspect the source row behind a catalog or retrieval result.

Components:

- product title, image, description, price, rating, and availability;
- source URI and revision;
- structured category attributes;
- loaded review/evidence excerpts.

API: `GET /api/products/{product_id}`.

## `/labs/retrieval` - Hybrid retrieval

Purpose: show, on one screen, how a request moves from three searches to
Aurora's combined order to the reranked order and, when asked, to the Retrieval
agent's cited answer.

The search bar's button is a magnifying glass until a search's results are in,
then the arrow that asks the Retrieval agent; agent examples start the agent
directly. A request opened with `event=` (from Shop or the terminal) reads **Saved search**.
A run shows one row of chips (each search's count, the combined pool, reranking, or the
agent's tool calls), drawn by `StepChips`, the component Shop's strip above its results
uses too, the agent's answer when
there is one (its picks on the left from the first word, the prose read out
beside them, compact sources after), then **Watch the ranking change**: each
step's first eight on the search's saved shortlist racing from each search to
Combined (RRF) to Reranked, the shortlist products the search did not return
faded and not followable, as on Shop's board, with a journey line for the
followed product. On Reranked, a slope chart joins each product's combined position to
its row, with a dashed line where the page ends and a count of the products that came
from below it. Every step stays, even one that ranked nothing shown, and each
search's caption gives the count its chip shows and how many of those were
returned. One row of details opens beneath it, one
at a time: **Each search's top five**, **How Aurora combined them**, **Why this
position**, **Agent steps and sources**. **How Aurora combined them** is one
table: each search's `1 / (k + rank)` with the share the run reported, their sum
and the reported `rrf_score` (neutral, red only when it differs from the sum:
a sum of wrong shares still agrees), first five rows and the
followed product, then **Show all**. Before Lab 2 is prepared, Lab 2's request
shows only the lab's next step, and holds its results while the search runs and
the lab state is read. A first visit runs the Playground's own short tour. Two
one-time tips (`hint` mode of `SpotlightTour`: one card, Got it, the page stays
live) ring the bar's button when **Agent steps and sources** opens before the
agent has run, and **Agent steps and sources** after the first answer. Shop has
one more, on the link into the Playground after the first search. Tips are off
under automation, like the tours' first-visit start. **Use it in your own agent**
ends the page: what the downloads hold, three short lines on adapting it (your data,
your models, your agent, from `docs/use-in-your-app.md`), then **Download the SQL
and guide** (`/api/builder-package`), **Download the agent skill** and **Connect over MCP**.

Lab 1's request (`?scene=recover-headphones`) adds **Which search found it?** above the
board: a Before and After switch over the lab attempt's two saved searches of the same request
(`GET /api/labs/1/searches`), the intended headphones' position in each search, the combined
list and the first ten, or **Absent** with the count of fuzzy matches on the shortlist, and
the typed ID beside the listing's, broken after the brand ("Logitech / Zone 900") with the
product's catalog photo. It runs no search. The Before ends in **What changed?**, which switches
to the After and moves focus to its button. An After that found the headphones ends in
**Inspect the match**, a dialog (**How the match survived**) read from that search's receipt:
which searches returned the listing, each one's line `1 / (k + rank)` with the run's saved k,
joined to Aurora's saved contribution by an equals sign only when the two agree (otherwise
"Saved" and the value; a k that was not saved is said so), **Combined #n → Final #n**, whether
reranking ran over the shortlist, where the Before left the headphones, and **Inspect the
whole search**; it gives no date. A Before with no After, or an After still without the
headphones, links to its own saved search instead. A side that is not saved shows the route's
detail and, when there is one, the command that saves it. The footer reads **Saved searches ·
Headphones only · Listing ID unchanged**, from the request's category filter, followed by the
SQL note only when both searches recorded a SQL digest. **Follow the monitor** opens Lab 2's
request.
Beside the title, a **Retrieve** / **Rank** / **Reason** switch (a group named "Playground
saved examples", the current view marked `aria-current="page"`) links the two lab requests and
Lab 3's sources page (`/labs/sources`); the scene ids come from the lab manifest's Playground
requests.

Lab 2's request (`?scene=more-screen-space`) opens on Lab 2's newest saved search
(`GET /api/labs/2/searches`, the After when there is one), labelled **Lab 2’s saved search,
after the repair** or **before the repair**, and the run button waits until that read
answers; with none saved it waits for a new run. Once the lab gate is open it adds **How did the
order change?** above the board, drawn from the search's saved receipt
(`GET /api/retrieval/events/{id}`, shared with the board) and one batch of names
(`POST /api/retrieval/events/{id}/products`). Left, the combined order: its first eight, with
positions whose products did not reach the final eight shown unnamed (**Other monitor**, or a
collapsed run such as **#5–7 Three others** that keeps one row per position, so each line meets
its own rank), then only the lower positions of products that did, with no gap marker.
Right, the reranked first eight with the change in places (↑, ↓ or –, read as words), and a
**Follow a monitor** note under them. A line with a dot at each end joins each product's two
positions; a row or its line follows the product on click, lights on hover, and the arrow keys
move through a column. Following a product, or **Replay**, sends a marker once along its line
(none under reduced motion). The followed product (the mission's target by default) gets a
panel: its short name, combined and final position, each search's position or **No match**,
one sentence from its listing's typed specifications against the request (what it specifies,
the figure that falls short, or what stays unconfirmed; the move when the request states no
requirement), **See the
calculation** (each search's `1 / (k + position)` over the run's `k`, the saved contribution and
total, and the reranker's score on its own scale; a value the receipt lacks reads **not
saved**) and **Compare** with the final-eight product that rose most, named by brand when the
brands differ (**Compare ViewSonic and Acer**), on the requirements the request states: a
figure that meets one reads green, one that misses it amber, and an unstated one
**Unconfirmed**, with one summary sentence per listing and **What if Alex needs 100W?**
under them. A stated size and resolution read as one screen in its sentences ("a 27-inch 4K
screen"). The footer reads **Saved search · Same N candidates in both orders**
and **Check the 100W follow-up**; both 100W links open Ask Mosaic with the reason mission's
`changed_requirement.query` ready to send (`askMosaicPromptHref`), not sent. A missing or
repeated final or combined position in the window makes the view say the receipt is
incomplete. With reranking off, every change reads **No change**. At 1100 px and below the
panel stacks under the chart and **View details** under the note scrolls to it and focuses it;
at 760 px and below the combined column shows positions only.

The canonical example selector and the bar's button start the production agent.
The completed summary links each final choice to its recorded search. **Trace
all returned products** lists the actual search positions, successful comparisons,
registered evidence counts, and final inclusion; listing IDs distinguish similar
titles. Missing records remain visibly unavailable, and omission alone is not
presented as a rejection explanation.

The board and the details follow the selected search; after an agent run that
is the agent's first search, and the original search stays in the selector.
Each search column shows how that search read the request (lexemes, trigrams,
the vector) above what it found. The details hold the fusion arithmetic and
receipts, the saved candidate pool, and the activity log.

The older guided lab workbench is retired, and the browser grades nothing: `?view=lab`, `?run=` and bare
`?example=` links open this page. Labs are proved in the terminal; after Lab 3's
request, Shop shows `grade_setup_run.py --run-id` with that run's ID filled in; without
`--run-id` the command prefers the newest grounded setup answer since Lab 3 started.
If none is grounded, it checks the newest setup run that answered.

API: `POST /api/agent/answer/stream`,
`GET /api/retrieval/events/{search_event_id}/response`, `GET /api/labs/{lab_id}/searches`,
and linked evidence records.

## `/labs/sources` - What do the sources say?

Purpose: let a participant reread Lab 3's cited answer for each of Alex's three items
without asking the agent again.

The page reads this browser's saved Ask Mosaic answers only; it never asks a model, writes
an answer or grades the lab. The header carries the **Retrieve** / **Rank** / **Reason**
switch (Reason current) and a **Headphones** / **Monitor** / **Chair** switch
(`?product=`); with no product named it opens on the first, in that order, that has a saved
answer. The newest saved answer citing the chosen product shows under Alex's question as
**Recorded answer**, with its numbered citations; a number opens that record beside the
answer on a wide screen, or beneath it on a narrow one, as Ask Mosaic's source pane does.
The monitor's answer adds Ask Mosaic's 100W follow-up link. With no saved answer for the
product the page says so and links to Ask Mosaic with Alex's setup request typed, not
sent. A failed read says nothing was changed and offers a retry. The footer reads **Saved
records · Amazon Reviews 2023** and links back to the room.

API: `GET /api/labs/saved-answers`, scoped to the browser's shopper cookie (see
[API contract](api-contract.md)).

## `/mosaic-labs/hnsw` - Scale & HNSW

Purpose: teach HNSW as a measured workload rather than a checkbox. Every number
is a saved measurement from `GET /api/hnsw/measured`, beside the live index from
`GET /api/hnsw/substrate`; the page never runs a benchmark.

Sections, each one card with a heading and one sentence:

- **Recall against speed.** Recall and database time for each measured
  `ef_search`, the served setting marked. **Benchmarks & SQL** holds the sweep
  table, the exact-scan baseline and the iterative-scan SQL.
- **Keep looking after filters.** **Alex's filter** is a segmented control; the
  table compares Off, Strict and Relaxed scans at one search effort and memory.
- **A smaller index.** Full precision (`vector`), Half precision (`halfvec`) and
  Binary, then re-checked (`bit`, re-checked by cosine against the full vectors),
  each with index size (and how many times smaller than full precision), Recall@10
  and server time. **Binary: matches re-checked** is a segmented control over the
  measured shortlist sizes.

Times print at the three decimals `EXPLAIN ANALYZE` prints (`formatMs`) and sizes
in `pg_size_pretty` units (`formatBytes`), so both check against psql. Segmented
controls fill the chosen option with the action blue. `?view=bench` opens the
full benchmark workbench.

## `/mosaic-labs/memory` - Session & Memory

Purpose: explore AgentCore conversation events, memory strategies and recall.
The page starts with empty answer areas and reads actual stored records when
connected. New session keeps Alex’s identity; Start fresh begins a separate Alex.
Alex's card holds the session picker and **Refresh memories**. The four memory
types (Facts, Preferences, Summaries, Past outcomes) are a picker whose chosen
type is filled with the action blue; example messages and questions are pills,
and the memory switch uses the same blue.

The former `/mosaic-labs` and `/mosaic-labs/studio` routes redirect to Hybrid retrieval. The footer
and tab strip expose the same three current destinations in the same order.

**`/labs/examples` - Reviewed examples.** A page outside the tab strip, titled "Product
comparisons | Mosaic", with a "← Hybrid retrieval" link back. Its heading is "Look beyond the
first match." and it lets a reader pick one of Alex's three needs (headphones, chairs,
monitors) and then a reviewed case, chosen by the `case` query parameter. A case shows the
requirement and its requirements list, labelled "From the three labs" or "Optional
comparison", then one card per original product: the photo, a reviewed summary and assessment,
the supporting text quoted from the record behind "Read the supporting text", and a "Still to
check" note. A card whose product record has changed since the review says so and shows no saved
comparison. The reference comparison follows, and "Where these examples come from" explains the
ESCI and WANDS labels. The page compares evidence; it does not run a search or change a score.

## Ownership boundary

The React application renders API and lab contracts. It does not reproduce SQL
filtering, ranking, fusion, reranking, citation validation, or run persistence.
Those remain in the service and Aurora PostgreSQL. Ask Mosaic displays tool
receipts and evidence; it never exposes hidden model chain-of-thought.

### Lab 1's missing-product state

The outcome notice is text only. It names the requested listing as missing,
explains that the cards below are other returned products, and offers Search
again after the participant applies SQL. No product photo appears in the
notice, even after repair; product imagery belongs to actual result cards.
**Lab 1: request and evidence** discloses the typed/listing IDs and the saved
run's Playground link. The no-exact-ID coverage message stays available inside
the result's **Why this match**, rather than competing with the outcome.
