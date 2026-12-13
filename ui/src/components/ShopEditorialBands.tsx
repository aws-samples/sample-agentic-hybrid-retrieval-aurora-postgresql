import { Link } from "wouter";
import { categoryHref, editorialStories, storyHref } from "../shopStories";

/**
 * Alex's three needs side by side in one band, so the landing reads as one row of
 * choices rather than three full-width stories. Each column links to its category and
 * to the scoped search for the same need, the request the room above also sends.
 */
const needs = [
  {
    topic: "Headphones",
    image: "/assets/images/mosaic/alex-focus-editorial-v4.webp",
    width: 1600,
    height: 1200,
    alt: "Graphite headphones beside a laptop on Alex’s desk",
    title: "Find his focus.",
    description: "Headphones for quiet focus and deep work.",
  },
  {
    topic: "Monitors",
    image: "/assets/images/mosaic/alex-screen-space-editorial-v2.webp",
    width: 1600,
    height: 1200,
    alt: "A monitor with room for code and documentation on Alex’s desk",
    title: "Make room for his work.",
    description: "Compare screen resolution and USB-C laptop charging.",
  },
  {
    topic: "Chairs",
    image: "/assets/images/mosaic/alex-workspace-editorial-v4.webp",
    width: 1600,
    height: 1200,
    alt: "Alex’s finished workspace: a mesh chair at an oak standing desk with two monitors and headphones",
    title: "Bring his workspace together.",
    description: "Complete the setup with headphones, a monitor and a chair, and sources for every choice.",
  },
] as const;

export function ShopEditorialBands({ real }: { real: boolean }) {
  return (
    <div id="alexs-brief" className="shop-journey shop-bands">
      <div className="shop-band" data-layout="columns">
        <div className="shop-band-inner">
          {needs.map((need) => {
            const story = editorialStories.find((candidate) => candidate.topic === need.topic);
            const id = `shop-band-${need.topic.toLowerCase()}`;
            return (
              <section key={need.topic} className="shop-need" aria-labelledby={id}>
                <img
                  className="shop-band-image"
                  src={need.image}
                  alt={need.alt}
                  width={need.width}
                  height={need.height}
                  loading="lazy"
                  decoding="async"
                />
                <div className="shop-band-copy">
                  <h2 id={id}>{need.title}</h2>
                  <p className="shop-band-sub">{need.description}</p>
                  {story ? (
                    <p className="shop-band-links">
                      <Link href={categoryHref(story, real)}>
                        Shop {need.topic.toLowerCase()}
                      </Link>
                      <Link href={storyHref(story, real)}>
                        Find {need.topic.toLowerCase()} for Alex
                      </Link>
                    </p>
                  ) : null}
                </div>
                {story ? (
                  <div className="shop-band-notes">
                    <p>{story.situation}</p>
                    <p><strong>What matters.</strong> {story.considerations}</p>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
