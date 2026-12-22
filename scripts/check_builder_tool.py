"""Exercise the participant's registered tool against Mosaic's real API."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import traceback
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
from strands.tools.registry import ToolRegistry

from scripts.progress import Progress
from scripts.terminal_text import (
    GREEN,
    RED,
    next_step,
    separate_next,
    tidy,
    tint,
    verdict,
)
from service.config import get_settings
from service.models import SearchFilters, SearchResponse
from service.participant_commands import (
    call_headphones_agent_command,
    check_builder_tool_command,
)

ROOT = Path(__file__).resolve().parents[1]


class BuilderCheckError(RuntimeError):
    pass


def require(condition: bool, found: Any, fix: str) -> None:
    if not condition:
        raise BuilderCheckError(f"Build check failed: found {found!r}; fix: {fix}")


def load_example(path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location("mosaic_participant_tool", path)
    if spec is None or spec.loader is None:
        raise BuilderCheckError(
            f"Cannot load {path}; fix: pass the Python file created with --starter"
        )
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except SyntaxError as error:
        raise BuilderCheckError(
            f"Build check failed: Python cannot read {path}, line {error.lineno} "
            f"({error.msg}): {(error.text or '').strip()!r}; fix: match that line's "
            "indentation and brackets to the lines around it, then save the file"
        ) from error
    return module


def code_error(error: Exception, path: Path) -> BuilderCheckError:
    """An error the participant's code raised, naming its file, line and cause."""
    lines = [
        frame.lineno
        for frame in traceback.extract_tb(error.__traceback__)
        if Path(frame.filename).resolve() == path.resolve()
    ]
    where = f"{path}, line {lines[-1]}" if lines else str(path)
    return BuilderCheckError(
        f"Build check failed: {where} raised {type(error).__name__}: {error}; "
        "fix: correct that line, then save the file"
    )


def require_filters(module: ModuleType, brand: str) -> None:
    """Refuse a `call_filters` that hands the search something other than filters."""
    filters = module.call_filters(brand)
    if not isinstance(filters, SearchFilters):
        raise BuilderCheckError(
            f"Build check failed: call_filters({brand!r}) returned {filters!r}; fix: "
            "return the SearchFilters you build between BUILD_FILTERS_START and "
            "BUILD_FILTERS_END"
        )


def check_tool(
    module: ModuleType,
    brands: list[str],
    query: str,
    progress: Progress | None = None,
) -> list[dict[str, Any]]:
    """Run the registered callable and replay the service's own saved responses.

    Args:
        module: The participant's file, which registers `search_call_headphones`.
        brands: Two or more distinct brands to search for.
        query: The shopper query sent for every brand.
        progress: Told when each brand's search starts, so the wait shows which one runs.
    """
    require(
        all(isinstance(brand, str) and brand.strip() for brand in brands)
        and len({brand.strip().casefold() for brand in brands}) >= 2,
        brands,
        "provide at least two distinct brands so the caller's constraint is exercised",
    )
    registry = ToolRegistry()
    registry.process_tools(module.registered_tools())
    tools = registry.registry
    require(
        "search_call_headphones" in tools,
        list(tools),
        "return [search_call_headphones] from registered_tools",
    )
    registered = tools["search_call_headphones"]
    require(
        registered is module.search_call_headphones,
        registered.tool_name,
        "register the tool implemented in this exercise",
    )
    reports = []
    endpoint = os.environ.get("MOSAIC_API_URL", "http://127.0.0.1:8000").rstrip("/")
    if progress is not None:
        progress.count(len(brands))
    for brand in brands:
        if progress is not None:
            progress.begin(
                f"Search {brand.strip()} headphones and check the saved search",
                done=f"Checked the {brand.strip()} search",
            )
        require_filters(module, brand)
        # The same decorated callable the agent invokes, never a second search implementation.
        response = SearchResponse.model_validate(registered(query=query, brand=brand))
        origin_secret = get_settings().origin_verify_secret
        receipt = httpx.get(
            f"{endpoint}/api/retrieval/events/{response.search_event_id}/response",
            headers=(
                {"X-Mosaic-Origin-Verify": origin_secret} if origin_secret else None
            ),
            timeout=90,
        )
        receipt.raise_for_status()
        saved = SearchResponse.model_validate(receipt.json())
        require(
            saved.query == query, saved.query, "forward the shopper query unchanged"
        )
        filters = saved.applied_filters
        for key, expected in {
            "domain": "consumer_electronics",
            "category_key": "headphones",
            "brand": brand.strip(),
        }.items():
            require(
                filters.get(key) == expected,
                {key: filters.get(key)},
                f"set {key} to {expected!r} in call_filters",
            )
        require(
            bool(saved.results),
            len(saved.results),
            "use the Clearer calls request with a brand present in the prepared catalog",
        )
        require(
            [p.product_id for p in response.results]
            == [p.product_id for p in saved.results],
            "returned products differ from the saved search",
            "return the API response without inserting or removing products",
        )
        for product in saved.results:
            require(
                product.domain == "consumer_electronics"
                and product.category_key == "headphones"
                and (product.brand or "").casefold() == brand.strip().casefold(),
                product.product_id,
                "keep the domain, headphone category and caller's brand in the SQL filter request",
            )
        reports.append(
            {
                "brand": brand.strip(),
                "products_checked": len(saved.results),
                "search_event_id": str(saved.search_event_id),
                "playground": f"/labs/retrieval?event={saved.search_event_id}",
            }
        )
    require(
        len({item["search_event_id"] for item in reports}) == len(brands),
        reports,
        "issue a fresh search for each brand",
    )
    return reports


@tidy
def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--module", type=Path, required=True)
    parser.add_argument("--api-url")
    parser.add_argument("--brands", nargs="+", default=["Bose", "Sony"])
    args = parser.parse_args()
    if args.api_url:
        os.environ["MOSAIC_API_URL"] = args.api_url
    request = next(
        item
        for item in json.loads(
            (ROOT / "data/evals/mosaic_labs_missions.json").read_text()
        )["playground"]["requests"]
        if item["id"] == "focus-at-home"
    )
    # Progress goes to stderr: stdout carries only the JSON result, which a pipe may parse.
    progress = Progress("Checking your tool", stream=sys.stderr)
    rerun = check_builder_tool_command(str(args.module))
    try:
        try:
            reports = check_tool(
                load_example(args.module), args.brands, request["query"], progress
            )
        except (AttributeError, ImportError, NameError, OSError, TypeError) as error:
            raise code_error(error, args.module) from error
    except (
        BuilderCheckError,
        NotImplementedError,
        ValueError,
        httpx.HTTPError,
    ) as error:
        progress.fail()
        failure = verdict(
            separate_next(str(error), rerun, stream=sys.stderr),
            sys.stderr,
            words={"Build check failed": RED},
        )
        parser.exit(1, f"{failure}\n")
    progress.finish()
    result = json.dumps({"status": "passed", "runs": reports}, indent=2)
    print(result.replace('"status": "passed"', tint('"status": "passed"', GREEN), 1))
    next_step(
        "run the example agent in this terminal with your tool:",
        call_headphones_agent_command(str(args.module)),
        stream=sys.stderr,
    )


if __name__ == "__main__":
    raise SystemExit(main())
