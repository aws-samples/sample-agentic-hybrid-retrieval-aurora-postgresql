import type { workspaceRequests } from "../../labMissions";
import type { SetupItem } from "../../labMissions";
import type { SearchFilters } from "../../types";
import { useSetupPhotos } from "../AlexRoom";

type WorkspaceRequest = ReturnType<typeof workspaceRequests>[number];

/**
 * One plain line per starter: what the request shows in its lab. Kept here, not
 * in the mission manifest, because the manifest feeds the retrieval fingerprint
 * and this is panel copy. A request with no line shows its title and clue only.
 */
const STARTER_LESSONS: Record<string, string> = {
  "plan-workspace": "Lab 3: three needs, one cited answer.",
  "focus-at-home": "One pair of headphones through every step.",
  "recover-headphones": "Lab 1: fuzzy matching finds a mistyped ID.",
  "comfortable-days": "Adjustable support, followed from search to comparison.",
  "more-screen-space": "Lab 2: fusion keeps the right monitor in play.",
  "check-focus-picks": "Two picks, one question: will teammates hear him?",
  "check-sources": "Every claim needs a source that supports it.",
};

/** The stage a request teaches and the setup items it is about, for its rule and photos. */
const STARTER_LOOK: Record<string, { stage: "retrieve" | "rank" | "reason"; items: SetupItem[] }> = {
  "plan-workspace": { stage: "reason", items: ["headphones", "monitor", "chair"] },
  "recover-headphones": { stage: "retrieve", items: ["headphones"] },
  "more-screen-space": { stage: "rank", items: ["monitor"] },
};

/**
 * Where a conversation can start: each manifest request under its stage's rule, with
 * a short title, what it shows, the request itself as a quoted clue, and the items it
 * is about. An item whose photo cannot be read shows nothing. The
 * lesson line is the card's description, not part of its name, so a screen
 * reader hears the title first.
 */
export function StarterCards({ suggestions, onRun }: {
  suggestions: WorkspaceRequest[];
  onRun: (query: string, filters?: SearchFilters, replaceShopFilters?: boolean) => void;
}) {
  const photos = useSetupPhotos();
  return (
    <section className="ask-start">
      <img className="ask-start-alex" src="/assets/images/mosaic/alex-shopper-v1.jpg" alt="" width={52} height={52} />
      <h3>What can I help you find?</h3>
      {suggestions.length ? (
        <ul aria-label="Example questions">
          {suggestions.map((suggestion) => {
            const labelId = `ask-starter-${suggestion.id}-label`;
            const lessonId = `ask-starter-${suggestion.id}`;
            const lesson = STARTER_LESSONS[suggestion.id];
            const look = STARTER_LOOK[suggestion.id];
            const shown = (look?.items ?? []).flatMap((item) => photos[item] ?? []);
            return (
              <li key={suggestion.id} data-stage={look?.stage}>
                <button
                  type="button"
                  aria-labelledby={labelId}
                  aria-describedby={lesson ? lessonId : undefined}
                  onClick={() => onRun(suggestion.query, suggestion.filters, Boolean(suggestion.mission_id))}
                >
                  <span className="ask-start-words">
                    {lesson ? <span className="ask-start-lesson" id={lessonId}>{lesson}</span> : null}
                    <span className="ask-start-label" id={labelId}>{suggestion.shop_label}</span>
                    <q className="ask-start-clue">{suggestion.query}</q>
                  </span>
                  {shown.length ? (
                    <span className="ask-start-photos" aria-hidden="true">
                      {shown.map((src) => <img key={src} src={src} alt="" width={60} height={60} loading="lazy" />)}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>Tell me what matters to you. I’ll help you compare the options.</p>
      )}
    </section>
  );
}
