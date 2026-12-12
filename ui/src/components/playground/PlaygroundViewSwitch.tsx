import { Headphones, Monitor, type LucideIcon } from "lucide-react";
import { Link } from "wouter";
import { playgroundSceneHref } from "../../playgroundViews";
import "../../playground-views.css";

type View = "retrieve" | "rank";

const VIEWS: { view: View; label: string; Icon: LucideIcon }[] = [
  { view: "retrieve", label: "Retrieve", Icon: Headphones },
  { view: "rank", label: "Rank", Icon: Monitor },
];

/** Moves between Lab 1's and Lab 2's saved examples in the Playground. */
export function PlaygroundViewSwitch({ current }: { current: View }) {
  return (
    <div className="pg-views" role="group" aria-label="Playground saved examples">
      {VIEWS.map(({ view, label, Icon }) => {
        const href = playgroundSceneHref(view);
        if (!href) return null;
        return (
          <Link key={view} href={href} aria-current={view === current ? "page" : undefined}>
            <Icon size={17} aria-hidden="true" />
            {label}
          </Link>
        );
      })}
    </div>
  );
}
