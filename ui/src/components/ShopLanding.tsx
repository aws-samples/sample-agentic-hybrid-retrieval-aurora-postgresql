import { CircleHelp, Sparkles } from "lucide-react";
import { type ReactNode, useContext, useEffect } from "react";
import { alexBrief } from "../alexBrief";
import { StartTourContext } from "../tour";
import { AlexRoomNeeds, type AlexRoomState } from "./AlexRoom";
import { ShopEditorialBands } from "./ShopEditorialBands";

/**
 * The invitation to Ask Mosaic, as the landing's closing band. The header's pill
 * is the way in once there are results.
 */
function AskMosaicInvite({ returning, onOpen }: {
  /** An answered conversation exists, so the action resumes rather than starts. */
  returning: boolean;
  onOpen: () => void;
}) {
  return (
    <aside
      className="shop-band shop-ask-band"
      data-tone="grey"
      aria-label="What Ask Mosaic does"
    >
      <div className="shop-console-note-intro">
        <h2>{returning ? "Keep comparing your options." : "A little help choosing?"}</h2>
        <p>Tell Mosaic what matters. Get considered picks, with the details behind each one.</p>
      </div>
      <button
        className="mosaic-ask-button shop-console-note-action"
        type="button"
        aria-label="Ask Mosaic"
        aria-expanded={false}
        onClick={onOpen}
      >
        <Sparkles size={15} aria-hidden="true" />
        {returning ? "Return to Ask Mosaic" : "Ask Mosaic"}
      </button>
    </aside>
  );
}

/** Alex's profile header links here, so the brief has to take focus on arrival. */
function useProfileHash() {
  useEffect(() => {
    function focusProfile() {
      if (window.location.hash !== "#alex-profile") return;
      const profile = document.getElementById("alex-profile");
      profile?.focus({ preventScroll: true });
      profile?.scrollIntoView({ block: "start", behavior: "instant" });
    }
    const frame = window.requestAnimationFrame(focusProfile);
    window.addEventListener("hashchange", focusProfile);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", focusProfile);
    };
  }, []);
}

/**
 * Shop before a search, under the opening and its picture of Alex's room: his brief, then the product shelf, his three needs
 * in one band, then the invitation to Ask Mosaic. Every link lands on a Shop category or
 * a scoped search; lab instructions stay in the guide and the Playground.
 */
export function ShopLanding({ room, real, returning, onAsk, shelf = null }: {
  /** The room Shop's opening shows; its pins and these needs share one selection. */
  room: AlexRoomState;
  real: boolean;
  returning: boolean;
  onAsk: () => void;
  /** Shop's own product shelf, placed under Alex's home office. */
  shelf?: ReactNode;
}) {
  useProfileHash();
  const startTour = useContext(StartTourContext);
  return (
    <div className="shop-landing">
      <div className="shop-band shop-alex-band">
        <section
          id="alex-profile"
          className="shop-band-inner shop-alex-studio"
          aria-labelledby="alex-profile-title"
          tabIndex={-1}
        >
          <header className="shop-alex-head">
            <h2 id="alex-profile-title">Alex’s home office.</h2>
            <figure className="shop-alex-voice">
              <img src="/assets/images/mosaic/alex-shopper-v1.jpg" alt="Alex" width={56} height={56} />
              <blockquote>“{alexBrief.quote}”</blockquote>
            </figure>
          </header>
          <AlexRoomNeeds
            room={room}
            footer={startTour ? (
              <button className="shop-alex-tour" type="button" onClick={startTour}>
                How this works <CircleHelp size={17} aria-hidden="true" />
              </button>
            ) : null}
          />
        </section>
      </div>
      {shelf}
      <ShopEditorialBands real={real} />
      <AskMosaicInvite returning={returning} onOpen={onAsk} />
      <p className="shop-image-note">
        Alex is a fictional shopper. Workspace imagery is AI-generated and illustrative.
      </p>
    </div>
  );
}
