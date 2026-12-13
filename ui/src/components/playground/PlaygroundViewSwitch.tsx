import { Armchair, Headphones, Monitor, type LucideIcon } from "lucide-react";
import { Link } from "wouter";
import { LAB_SOURCES_PATH } from "../../navigation";
import { playgroundSceneHref } from "../../playgroundViews";
import "../../playground-views.css";

type View = "retrieve" | "rank" | "reason";

const VIEWS: { view: View; label: string; Icon: LucideIcon; href: () => string | undefined }[] = [
  { view: "retrieve", label: "Retrieve", Icon: Headphones, href: () => playgroundSceneHref("retrieve") },
  { view: "rank", label: "Rank", Icon: Monitor, href: () => playgroundSceneHref("rank") },
  { view: "reason", label: "Reason", Icon: Armchair, href: () => LAB_SOURCES_PATH },
];

/** Moves between the three labs' saved examples: Retrieve and Rank in the Playground, Reason's sources. */
export function PlaygroundViewSwitch({ current }: { current: View }) {
  return (
    <div className="pg-views" role="group" aria-label="Playground saved examples">
      {VIEWS.map(({ view, label, Icon, href }) => {
        const target = href();
        if (!target) return null;
        return (
          <Link key={view} href={target} aria-current={view === current ? "page" : undefined}>
            <Icon size={17} aria-hidden="true" />
            {label}
          </Link>
        );
      })}
    </div>
  );
}
