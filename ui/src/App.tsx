import { lazy, Suspense, useEffect, useRef } from "react";
import { Redirect, Route, Switch, useLocation, useSearch } from "wouter";
import { CommerceProvider } from "./commerce";
import { RetrievalEventsProvider } from "./retrievalEvents";
import { NotFoundState } from "./components/States";
import { RouteErrorBoundary } from "./components/RouteErrorBoundary";
import { Shell } from "./components/Shell";
import { LAB_SOURCES_PATH, PLAYGROUND_TABS, RETRIEVAL_SURFACE } from "./navigation";

const CatalogPage = lazy(() =>
  import("./pages/CatalogPage").then(({ CatalogPage: Page }) => ({ default: Page })),
);
const CatalogPreviewPage = import.meta.env.DEV ? lazy(() =>
  import("./pages/CatalogPreviewPage").then(({ CatalogPreviewPage: Page }) => ({ default: Page })),
) : null;
const StudioPrototypePage = import.meta.env.DEV ? lazy(() =>
  import("./pages/StudioPrototypePage").then(({ StudioPrototypePage: Page }) => ({ default: Page })),
) : null;
const TypographyPreview = import.meta.env.DEV ? lazy(() =>
  import("./components/TypographyPreview").then(({ TypographyPreview: Preview }) => ({ default: Preview })),
) : null;
const PerformancePage = lazy(() =>
  import("./pages/ScaleInspectorPage").then(({ ScaleInspectorPage: Page }) => ({ default: Page })),
);
const ProductPage = lazy(() =>
  import("./pages/ProductPage").then(({ ProductPage: Page }) => ({ default: Page })),
);
const PlaygroundPage = lazy(() =>
  import("./pages/PlaygroundPage").then(({ PlaygroundPage: Page }) => ({ default: Page })),
);
const ReviewedExamplesPage = lazy(() => import("./pages/ReviewedExamplesPage").then(({ ReviewedExamplesPage: Page }) => ({ default: Page })));
const LabSourcesPage = lazy(() =>
  import("./pages/LabSourcesPage").then(({ LabSourcesPage: Page }) => ({ default: Page })),
);
const SessionMemoryPage = lazy(() =>
  import("./pages/SessionMemoryPage").then(({ SessionMemoryPage: Page }) => ({ default: Page })),
);

function titleForPath(pathname: string): string {
  if (pathname === "/catalog") return "Shop | Mosaic";
  if (import.meta.env.DEV && pathname === "/catalog-preview") return "Catalog preview | Mosaic";
  if (import.meta.env.DEV && pathname === "/design-studio") return "Precision Studio prototype | Mosaic";
  if (pathname === LAB_SOURCES_PATH) return "What do the sources say? | Mosaic";
  if (pathname === "/labs/examples") return "Product comparisons | Mosaic";
  if (pathname.startsWith("/products/")) return "Product details | Mosaic";
  const tab = PLAYGROUND_TABS.find((item) => item.path === pathname);
  if (tab) return `${tab.label} | Mosaic`;
  return "Mosaic";
}

function RouteAlias({ to }: { to: string }) {
  const search = useSearch();
  return <Redirect to={`${to}${search ? `?${search}` : ""}${window.location.hash}`} replace />;
}

function RoutedSurface() {
  const [location] = useLocation();
  const pathname = location.split("?")[0];
  const previousPathname = useRef(pathname);

  useEffect(() => {
    document.title = titleForPath(pathname);
    if (previousPathname.current !== pathname) {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      document.getElementById("main-content")?.focus({ preventScroll: true });
    }
    previousPathname.current = pathname;
  }, [pathname]);

  return (
    <RouteErrorBoundary resetKey={pathname}>
      <Suspense
        fallback={<p className="route-loading" role="status">Loading Mosaic...</p>}
      >
        <Switch>
          {/* Shop is the storefront's front door. Discover's brief of Alex now
              opens Shop's landing, so its old address lands on that section. */}
          <Route path="/">
            <RouteAlias to="/catalog" />
          </Route>
          <Route path="/discover">
            <Redirect to="/catalog#alex-profile" replace />
          </Route>
          <Route path="/catalog" component={CatalogPage} />
          {CatalogPreviewPage ? <Route path="/catalog-preview" component={CatalogPreviewPage} /> : null}
          {StudioPrototypePage ? <Route path="/design-studio" component={StudioPrototypePage} /> : null}
          {/* Same reason as /playground below: the name in the navigation has to
              be typeable. /shop used to fall through to the catch-all with
              nothing said. The canonical path stays /catalog, which is what the
              workshop instructions deep-link to. */}
          <Route path="/shop">
            <RouteAlias to="/catalog" />
          </Route>
          <Route path="/mosaic-labs/hnsw" component={PerformancePage} />
          <Route path="/mosaic-labs/memory" component={SessionMemoryPage} />
          <Route path="/mosaic-labs/studio">
            <RouteAlias to={RETRIEVAL_SURFACE.path} />
          </Route>
          <Route path="/mosaic-labs">
            <RouteAlias to={RETRIEVAL_SURFACE.path} />
          </Route>
          <Route path="/inspiration">
            <RouteAlias to={RETRIEVAL_SURFACE.path} />
          </Route>
          <Route path="/products/:productId" component={ProductPage} />
          <Route path="/labs/retrieval" component={PlaygroundPage} />
          <Route path="/labs/examples" component={ReviewedExamplesPage} />
          <Route path={LAB_SOURCES_PATH} component={LabSourcesPage} />
          {/* The surface is named Playground in navigation, so the name is
              typeable. The canonical path stays /labs/retrieval, which is what
              the workshop instructions deep-link to. */}
          <Route path="/playground">
            <RouteAlias to={RETRIEVAL_SURFACE.path} />
          </Route>
          <Route path="/labs/performance">
            <RouteAlias to="/mosaic-labs/hnsw" />
          </Route>
          <Route>
            <div className="page">
              <NotFoundState
                title="Page not found"
                message="Mosaic has no page at this address."
              />
            </div>
          </Route>
        </Switch>
      </Suspense>
    </RouteErrorBoundary>
  );
}

/**
 * `autoStartTour` is set only by the browser entry point, so a test rendering the app
 * starts as a returning visitor rather than under the first-visit tour.
 */
export function App({ autoStartTour = false }: { autoStartTour?: boolean }) {
  return (
    <CommerceProvider>
      <RetrievalEventsProvider>
        <Shell autoStartTour={autoStartTour}>
          {/* Inside Shell so the header and cart survive a failed surface, and
              outside Suspense so a rejected lazy import lands here rather than
              leaving the fallback on screen forever. */}
          <RoutedSurface />
        </Shell>
      </RetrievalEventsProvider>
      {TypographyPreview ? <Suspense fallback={null}><TypographyPreview /></Suspense> : null}
    </CommerceProvider>
  );
}
