import {
  Armchair, ArrowRight, Headphones, Minus, Monitor, Plus, type LucideIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "wouter";
import { editorialStories, storyHref } from "../shopStories";
import "../alex-room.css";

const startingImage = "/assets/images/mosaic/alex-workspace-before.jpg";
const proposedImage = "/assets/images/mosaic/alex-workspace-after.jpg";
const startingAlt = "Alex’s starting point: a laptop on an oak standing desk, "
  + "ready for a chair, monitor and headphones";
const proposedAlt = "Alex’s full setup: the same desk with a mesh chair on wheels, "
  + "two monitors and headphones";
/** The full-setup photograph's own pixel grid; pins and outlines share it. */
const ROOM_WIDTH = 1168;
const ROOM_HEIGHT = 784;

type Scene = "start" | "full";
type NeedKey = "headphones" | "monitor" | "chair";

type Outline =
  | { cx: number; cy: number; rx: number; ry: number }
  | { x: number; y: number; width: number; height: number; rx: number };

type Need = {
  key: NeedKey;
  /** The catalog story this need sends to, by its Shop topic. */
  topic: string;
  name: string;
  lab: string;
  icon: LucideIcon;
  thumbnail: string;
  title: string;
  detail: string;
  action: string;
  pin: { x: number; y: number };
  outline: Outline;
};

/** Workshop order: Retrieve, then Rank, then Reason. */
const needs: Need[] = [
  {
    key: "headphones", topic: "Headphones", name: "Headphones", lab: "Lab 1 · Retrieve",
    icon: Headphones,
    thumbnail: "/assets/images/mosaic/alex-focus-editorial-v4.webp",
    title: "Help him focus.",
    detail: "Home isn’t always quiet. Find headphones for focus, "
      + "then compare noise cancellation and comfort.",
    action: "Find headphones",
    pin: { x: 770, y: 361 },
    outline: { cx: 709, cy: 394, rx: 63, ry: 36 },
  },
  {
    key: "monitor", topic: "Monitors", name: "Monitor", lab: "Lab 2 · Rank", icon: Monitor,
    thumbnail: "/assets/images/mosaic/alex-screen-space-editorial-v2.webp",
    title: "Put code and docs side by side.",
    detail: "Find a monitor with room for both. "
      + "Ask Mosaic to explain the options using specifications and reviews.",
    action: "Explore monitors",
    pin: { x: 903, y: 214 },
    outline: { x: 543, y: 201, width: 363, height: 154, rx: 18 },
  },
  {
    key: "chair", topic: "Chairs", name: "Chair", lab: "Lab 3 · Reason", icon: Armchair,
    thumbnail: "/assets/images/mosaic/alex-comfort-editorial-v3.webp",
    title: "Make long days comfortable.",
    detail: "Compare chairs for the support Alex needs. "
      + "Open the details to see what makes one a better fit.",
    action: "Compare chairs",
    pin: { x: 532, y: 256 },
    outline: { x: 230, y: 243, width: 312, height: 506, rx: 28 },
  },
];

function OutlineShape({ shape }: { shape: Outline }) {
  return "cx" in shape ? <ellipse {...shape} /> : <rect {...shape} />;
}

function scrollRowIntoView(key: NeedKey) {
  const narrow = typeof window.matchMedia === "function"
    && window.matchMedia("(max-width: 760px)").matches;
  // Rows sit below the room on a narrow screen, so a pin would change something off screen.
  if (!narrow) return;
  document.getElementById(`alex-room-row-${key}`)?.scrollIntoView?.({ block: "nearest" });
}

/**
 * Alex’s room: the starting desk and the full setup, with his three needs as pins
 * and as rows. The pins and rows are two views of one selection, and nothing waits on a
 * timer. The room is illustrative, so no catalog product appears here.
 */
export function AlexRoom({ real, footer }: {
  real: boolean;
  /** A link set beside the hint, under the room. */
  footer?: ReactNode;
}) {
  const [scene, setScene] = useState<Scene>("full");
  const [selected, setSelected] = useState<NeedKey | null>(null);
  const full = scene === "full";

  function choosePin(key: NeedKey) {
    setSelected(key);
    scrollRowIntoView(key);
  }

  function chooseRow(key: NeedKey) {
    if (selected === key) {
      setSelected(null);
      return;
    }
    setScene("full");
    setSelected(key);
  }

  return (
    <div className="alex-room">
      <div id="alex-workspace-image" className="alex-room-stage" data-scene={scene}>
        <img
          src={startingImage}
          alt={startingAlt}
          aria-hidden={full}
          width={1712} height={1152} fetchPriority="high"
        />
        <img
          className="alex-room-proposed"
          src={proposedImage}
          alt={proposedAlt}
          aria-hidden={!full}
          width={ROOM_WIDTH} height={ROOM_HEIGHT} fetchPriority="low"
        />
        <svg
          className="alex-room-outlines"
          viewBox={`0 0 ${ROOM_WIDTH} ${ROOM_HEIGHT}`}
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        >
          {needs.map(need => (
            <g key={need.key} data-active={full && selected === need.key}>
              <OutlineShape shape={need.outline} />
            </g>
          ))}
        </svg>
        {full ? needs.map(need => {
          const Icon = selected === need.key ? need.icon : Plus;
          return (
            <button
              key={need.key}
              type="button"
              className="alex-room-pin"
              style={{
                left: `${(need.pin.x / ROOM_WIDTH) * 100}%`,
                top: `${(need.pin.y / ROOM_HEIGHT) * 100}%`,
              }}
              aria-label={`${need.name} in the room`}
              aria-pressed={selected === need.key}
              onClick={() => choosePin(need.key)}
            >
              <Icon size={18} aria-hidden="true" />
              <span aria-hidden="true">{need.name}</span>
            </button>
          );
        }) : null}
        <div className="alex-room-scene" role="group" aria-label="Room view">
          <button type="button" aria-pressed={!full} onClick={() => setScene("start")}>
            Starting point
          </button>
          <button type="button" aria-pressed={full} onClick={() => setScene("full")}>
            Full setup
          </button>
        </div>
      </div>
      <ul className="alex-room-needs">
        {needs.map(need => {
          const open = selected === need.key;
          const story = editorialStories.find(candidate => candidate.topic === need.topic);
          return (
            <li key={need.key} className="alex-room-need" data-selected={open}>
              <button
                id={`alex-room-row-${need.key}`}
                type="button"
                className="alex-room-row"
                aria-expanded={open}
                aria-controls={`alex-room-need-${need.key}`}
                onClick={() => chooseRow(need.key)}
              >
                <img src={need.thumbnail} alt="" width={64} height={64} loading="lazy" />
                <span className="alex-room-row-words">
                  <span className="alex-room-row-lab">{need.lab}</span>
                  <b>{need.name}</b>
                </span>
                <span className="alex-room-row-toggle" aria-hidden="true">
                  {open ? <Minus size={16} /> : <Plus size={16} />}
                </span>
              </button>
              <div id={`alex-room-need-${need.key}`} className="alex-room-panel" hidden={!open}>
                <h3>{need.title}</h3>
                <p>{need.detail}</p>
                {story ? (
                  <Link className="alex-room-action" href={storyHref(story, real)}>
                    {need.action} <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="alex-room-foot">
        <p className="alex-room-hint" aria-live="polite">
          {full
            ? "Select an item in the room, or a row, to see what Alex needs."
            : "Alex has a desk and a laptop. The items appear in the full setup."}
        </p>
        {footer}
      </div>
    </div>
  );
}
