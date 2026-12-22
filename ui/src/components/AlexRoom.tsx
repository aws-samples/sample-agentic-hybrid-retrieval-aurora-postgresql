import {
  Armchair, ArrowRight, Headphones, Laptop, Monitor, MousePointerClick, type LucideIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "wouter";
import { api } from "../api";
import { setupProducts, type SetupItem } from "../labMissions";
import { LAB_SOURCES_PATH, RETRIEVAL_SURFACE } from "../navigation";
import { playgroundSceneHref } from "../playgroundViews";
import "../alex-room.css";

const startingImage = "/assets/images/mosaic/alex-workspace-before.jpg";
const proposedImage = "/assets/images/mosaic/alex-workspace-after.jpg";
const startingAlt = "Alex’s starting point: a laptop on an oak standing desk, "
  + "ready for a chair, monitor and headphones";
const proposedAlt = "Alex’s full setup: the same desk with a mesh chair on wheels, "
  + "two monitors and headphones";
/** The full-setup photograph's own pixel grid; the pins share it. */
const ROOM_WIDTH = 1168;
const ROOM_HEIGHT = 784;

type Scene = "start" | "full";

type Need = {
  key: SetupItem;
  name: string;
  lab: string;
  icon: LucideIcon;
  /** What the lab asks of this item, in the shopper's words. */
  shot: string;
  action: string;
  href: string;
  /** The stage's colour, the same one its searches and charts use. */
  stage: "retrieve" | "rank" | "reason";
  /** On the item in the photograph, or beside it when the pin would cover it. */
  pin: { x: number; y: number };
  /** The pin's name sits on this side, clear of the item. */
  label: "left" | "right";
};

/** Workshop order: Retrieve, then Rank, then Reason. */
const needs: Need[] = [
  {
    key: "headphones", name: "Headphones", lab: "Lab 1 · Retrieve", icon: Headphones,
    shot: "Find the listing Alex meant, even with two letters swapped in the product ID.",
    action: "Follow the search", href: playgroundSceneHref("retrieve") ?? RETRIEVAL_SURFACE.path,
    stage: "retrieve",
    pin: { x: 771, y: 431 }, label: "right",
  },
  {
    key: "monitor", name: "Monitor", lab: "Lab 2 · Rank", icon: Monitor,
    shot: "Find a 27-inch 4K display that can charge a laptop at 90W over USB-C.",
    action: "Compare rankings", href: playgroundSceneHref("rank") ?? RETRIEVAL_SURFACE.path,
    stage: "rank",
    pin: { x: 786, y: 259 }, label: "right",
  },
  {
    key: "chair", name: "Chair", lab: "Lab 3 · Reason", icon: Armchair,
    shot: "Check what the listing says about adjustability and what Alex still needs to "
      + "try for himself.",
    action: "Read the source",
    href: `${LAB_SOURCES_PATH}?product=chair`,
    stage: "reason",
    pin: { x: 370, y: 423 }, label: "left",
  },
];

/**
 * Each item's own catalog photograph, linked from its listing rather than copied. An item
 * whose photo cannot be read keeps its icon: no other product stands in for it.
 */
export function useSetupPhotos(): Partial<Record<SetupItem, string>> {
  const [photos, setPhotos] = useState<Partial<Record<SetupItem, string>>>({});
  useEffect(() => {
    let active = true;
    for (const [key, id] of Object.entries(setupProducts()) as Array<[SetupItem, number]>) {
      api.product(id).then((detail) => {
        const url = detail.image_url;
        if (active && url?.startsWith("https://")) {
          setPhotos((current) => ({ ...current, [key]: url }));
        }
      }).catch(() => {
        // The row keeps the item's icon, which is all a failed lookup can honestly show.
      });
    }
    return () => { active = false; };
  }, []);
  return photos;
}

function revealNeed(key: SetupItem) {
  const need = document.getElementById(`alex-room-need-${key}`);
  need?.scrollIntoView?.({ block: "nearest" });
  need?.focus({ preventScroll: true });
}

export interface AlexRoomState {
  scene: Scene;
  setScene: (scene: Scene) => void;
  selected: SetupItem;
  setSelected: (key: SetupItem) => void;
}

/** One selection, shared by the pins in the photograph and the needs under it. */
export function useAlexRoom(): AlexRoomState {
  const [scene, setScene] = useState<Scene>("full");
  const [selected, setSelected] = useState<SetupItem>("monitor");
  return { scene, setScene, selected, setSelected };
}

/**
 * Alex’s room, the picture Shop opens on: the starting desk and the full setup, with his
 * three needs as named pins. The room is illustrative, and nothing waits on a timer.
 */
export function AlexRoomStage({ room }: { room: AlexRoomState }) {
  const { scene, setScene, selected, setSelected } = room;
  const full = scene === "full";

  function choosePin(key: SetupItem) {
    setSelected(key);
    // The needs sit below the picture, so a pin brings its own into view.
    revealNeed(key);
  }

  return (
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
      {full ? needs.map((need) => (
        <button
          key={need.key}
          type="button"
          className="alex-room-pin"
          style={{
            left: `${(need.pin.x / ROOM_WIDTH) * 100}%`,
            top: `${(need.pin.y / ROOM_HEIGHT) * 100}%`,
          }}
          data-stage={need.stage}
          data-label={need.label}
          aria-label={`${need.name} in the room`}
          aria-pressed={selected === need.key}
          onClick={() => choosePin(need.key)}
        >
          <i aria-hidden="true" />
          <span aria-hidden="true">{need.name}</span>
        </button>
      )) : null}
      <div className="alex-room-scene" role="group" aria-label="Room view">
        <button type="button" aria-pressed={!full} onClick={() => setScene("start")}>
          Starting point
        </button>
        <button type="button" aria-pressed={full} onClick={() => setScene("full")}>
          Full setup
        </button>
      </div>
    </div>
  );
}

/** The three needs in lab order, each with its lab's own product photo and view. */
export function AlexRoomNeeds({ room, footer }: {
  room: AlexRoomState;
  /** A control set beside the hint, under the needs. */
  footer?: ReactNode;
}) {
  const photos = useSetupPhotos();
  const full = room.scene === "full";
  return (
    <div className="alex-room">
      <ul className="alex-room-needs">
        {needs.map((need) => {
          const photo = photos[need.key];
          const Icon = need.icon;
          return (
            <li key={need.key} data-stage={need.stage} data-selected={room.selected === need.key}>
              <Link
                id={`alex-room-need-${need.key}`}
                className="alex-room-need"
                href={need.href}
                onFocus={() => room.setSelected(need.key)}
              >
                <span className="alex-room-thumb" aria-hidden="true">
                  {photo
                    ? <img src={photo} alt="" width={84} height={84} loading="lazy" />
                    : <Icon size={28} />}
                </span>
                <span className="alex-room-words">
                  <span className="alex-room-lab">{need.lab}</span>
                  <b>{need.name}</b>
                  <span className="alex-room-shot">{need.shot}</span>
                  <span className="alex-room-action">
                    {need.action}
                    <ArrowRight size={16} aria-hidden="true" />
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="alex-room-foot">
        <p className="alex-room-hint" aria-live="polite">
          {full ? <MousePointerClick size={17} aria-hidden="true" /> : <Laptop size={17} aria-hidden="true" />}
          <span>
            {full
              ? "Select an item in the room to explore Alex’s request."
              : "Alex already has a desk and laptop. Choose Full setup to see what he needs."}
          </span>
        </p>
        {footer}
      </div>
    </div>
  );
}
