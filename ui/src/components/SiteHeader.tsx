import { Compass, Menu, Moon, ShoppingBag, Sparkles, Sun, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { api } from "../api";
import { ASK_MOSAIC_DEEP_LINK, requestAskMosaic } from "../askMosaicEntry";
import { useCommerce } from "../commerce";
import {
  LAB_SOURCES_PATH,
  RETRIEVAL_SURFACE,
  forwardedSearchEvent,
  forwardedSearchFilters,
  playgroundQueryHref,
  useSearchParams,
} from "../navigation";
import { CodeEditorLink } from "./CodeEditorLink";
import { AlexProfile } from "./AlexProfile";
import { ThemeToggle } from "./ThemeToggle";
import { useTheme } from "../theme";

/**
 * The one storefront header.
 *
 * Discover used to draw its own copy of this, and the two drifted: the landing
 * showed a serif title-case wordmark at 74px tall, every other surface showed an
 * uppercase sans wordmark at 72px. The reference boards carry one header across
 * all three panels, so there is one component and one rule block.
 */
/**
 * Shop and Playground: decide, then understand. Alex's brief opens Shop's
 * landing, so it needs no entry of its own.
 *
 * Two entries and nothing else: the Playground's used to print "Observatory"
 * with an "Optional" badge clipped to it, which spent the only spare line in the
 * header telling participants the surface did not matter.
 */
const navLinks = [
  { to: "/catalog", label: "Shop" },
  { to: RETRIEVAL_SURFACE.path, label: RETRIEVAL_SURFACE.label },
];

function isActive(pathname: string, to: string) {
  if (to === "/catalog") {
    return pathname.startsWith("/catalog") || pathname.startsWith("/products/");
  }
  // The Playground's other two lenses still live under their own paths, and the
  // nav entry has to stay lit on them or the header would report the participant
  // is nowhere.
  if (to === RETRIEVAL_SURFACE.path) {
    return (
      pathname.startsWith(to)
      || pathname.startsWith("/mosaic-labs")
      || pathname === LAB_SOURCES_PATH
    );
  }
  return pathname.startsWith(to);
}

export function SiteHeader(
  { inert = false, onStartTour }: { inert?: boolean; onStartTour?: () => void },
) {
  const [open, setOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const navigationRef = useRef<HTMLElement | null>(null);
  const { itemCount, openCart } = useCommerce();
  const [location, navigate] = useLocation();
  const [searchParams] = useSearchParams();
  const [codeEditorUrl, setCodeEditorUrl] = useState<string | null>(null);
  const pathname = location.split("?")[0];
  const close = () => setOpen(false);
  const askMosaic = () => {
    close();
    if (pathname.startsWith("/catalog")) requestAskMosaic();
    else navigate(ASK_MOSAIC_DEEP_LINK);
  };
  /**
   * The Playground entry carries the shopper's current Shop request with it.
   *
   * The only other way to hand a query over is a link inside Shop's collapsed
   * "Why these results" disclosure, so a participant who searched and then reached
   * for the header arrived at a Playground about a different query — three separate
   * demonstrations rather than one request travelling through the product. Nothing
   * is carried when Shop has no active search, and the Playground says out loud when
   * something was.
   *
   * The run Shop actually served travels too, on the `event` Shop records on its
   * own URL. Without it this path would re-run the query and mint a second
   * event, which is the one thing the hand-off exists to avoid.
   */
  const playgroundHref = useMemo(() => {
    // wouter's useLocation returns the path without the query string, so the search
    // has to come from its own hook.
    if (!pathname.startsWith("/catalog")) return RETRIEVAL_SURFACE.path;
    const query = searchParams.get("q")?.trim();
    if (!query) return RETRIEVAL_SURFACE.path;
    return playgroundQueryHref(
      query,
      forwardedSearchFilters(searchParams),
      forwardedSearchEvent(searchParams),
    );
  }, [pathname, searchParams]);

  /**
   * The Code Editor origin, read from `/api/health` rather than from readiness.
   *
   * Health answers from process configuration and never touches Aurora, so the
   * button is there on a workshop machine whose database is still seeding, which
   * is exactly when a participant needs to open a file.
   */
  useEffect(() => {
    let active = true;
    api.health().then(
      (health) => {
        if (active) setCodeEditorUrl(health.code_editor_url ?? null);
      },
      () => {
        if (active) setCodeEditorUrl(null);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const frame = window.requestAnimationFrame(() => {
      navigationRef.current?.querySelector<HTMLElement>("a")?.focus();
    });
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      menuButtonRef.current?.focus();
    };
    window.addEventListener("keydown", closeOnEscape);
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (navigationRef.current?.contains(event.target) || menuButtonRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", closeOutside);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("pointerdown", closeOutside);
    };
  }, [open]);

  return (
    <header
      className="site-header"
      inert={inert || undefined}
      aria-hidden={inert || undefined}
    >
      <Link className="site-brand" href="/" onClick={close} aria-label="Mosaic home">
        <strong>Mosaic</strong>
      </Link>

      <nav
        ref={navigationRef}
        id="storefront-navigation"
        className={open ? "site-nav open" : "site-nav"}
        aria-label="Storefront"
      >
        {navLinks.map(({ to, label }) => (
          <Link
            key={to}
            href={to === RETRIEVAL_SURFACE.path ? playgroundHref : to}
            className={isActive(pathname, to) ? "active" : ""}
            aria-current={isActive(pathname, to) ? "page" : undefined}
            data-tour={to === RETRIEVAL_SURFACE.path ? "playground" : undefined}
            onClick={close}
          >
            <span>{label}</span>
          </Link>
        ))}
        {/* On a phone the tour and theme icons move in here, leaving the header room for the wordmark. */}
        {onStartTour ? (
          <button
            className="site-nav-extra"
            type="button"
            onClick={() => {
              close();
              onStartTour();
            }}
          >
            <Compass size={16} aria-hidden="true" />Take the tour
          </button>
        ) : null}
        <button className="site-nav-extra" type="button" onClick={toggleTheme}>
          {theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
          {theme === "dark" ? "Light mode" : "Dark mode"}
        </button>
      </nav>

      <div className="site-actions">
        <button
          className="site-ask-mosaic"
          type="button"
          aria-label="Ask Mosaic"
          data-tour="ask"
          onClick={askMosaic}
        >
          <Sparkles size={15} aria-hidden="true" />
          <span>Ask Mosaic</span>
        </button>
        <CodeEditorLink href={codeEditorUrl} className="site-code-editor" tour="code-editor" />
        <AlexProfile key={`${pathname}:${inert}`} onOpen={close} />
        {onStartTour ? (
          <button
            className="site-icon site-tour"
            type="button"
            aria-label="Take the tour"
            title="Take the tour"
            onClick={() => {
              close();
              onStartTour();
            }}
          >
            <Compass size={17} aria-hidden="true" />
          </button>
        ) : null}
        <ThemeToggle theme={theme} onToggle={toggleTheme} />
        <button
          className="site-icon site-bag"
          type="button"
          aria-label={`Bag, ${itemCount} ${itemCount === 1 ? "item" : "items"}`}
          data-cart-target
          onClick={openCart}
        >
          <ShoppingBag size={17} />
          {itemCount ? (
            <span className="bag-count">{itemCount > 99 ? "99+" : itemCount}</span>
          ) : null}
        </button>
        <button
          ref={menuButtonRef}
          className="site-icon site-menu"
          type="button"
          aria-label={open ? "Close navigation" : "Open navigation"}
          aria-expanded={open}
          aria-controls="storefront-navigation"
          onClick={() => setOpen((current) => !current)}
        >
          {open ? <X size={18} /> : <Menu size={18} />}
        </button>
      </div>
    </header>
  );
}
