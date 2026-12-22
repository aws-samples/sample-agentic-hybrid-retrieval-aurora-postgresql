"""The build check must reject broken participant code through the real callable."""

import io
import posixpath
import re
import sys
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from test_synthesis_claims import product

from examples import call_headphones
from scripts.check_builder_tool import BuilderCheckError, check_tool, load_example
from service import main
from service.builder_package import (
    BUILDER_FILES,
    REPOSITORY,
    build_package,
    published_links,
)
from service.models import SearchResponse


@pytest.fixture
def network(monkeypatch):
    posts = []
    reads = []
    receipts = {}

    def post(url, *, json, timeout, headers=None):
        posts.append(json)
        run_id = f"00000000-0000-4000-8000-{len(posts):012d}"
        response = SearchResponse(
            search_event_id=run_id,
            query=json["query"],
            normalized_query=json["query"],
            applied_filters=json["filters"],
            results=[
                product(
                    domain="consumer_electronics",
                    category_key="headphones",
                    brand=json["filters"].get("brand"),
                    price_cents=None,
                )
            ],
            diagnostics=None,
        ).model_dump(mode="json")
        receipts[run_id] = response
        return httpx.Response(200, json=response, request=httpx.Request("POST", url))

    def get(url, *, timeout, headers=None):
        reads.append(url)
        response = receipts[url.split("/events/")[1].split("/")[0]]
        return httpx.Response(200, json=response, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(httpx, "get", get)
    return posts, reads, receipts


def test_working_tool_uses_each_brand_and_replays_both_saved_searches(network):
    posts, reads, _ = network
    result = check_tool(call_headphones, ["Bose", "Sony"], "Headphones for calls")
    assert len(posts) == len(reads) == len(result) == 2
    assert [post["filters"]["brand"] for post in posts] == ["Bose", "Sony"]
    assert all(item["products_checked"] == 1 for item in result)
    # A different preference changes neither the enforced rule nor registration.
    check_tool(call_headphones, ["Bose", "Sony"], "Lightweight headphones")
    assert len(posts) == 4


def test_generated_starter_fails_until_both_implementation_points_are_completed(
    tmp_path, network
):
    destination = tmp_path / "participant.py"
    source = Path(call_headphones.__file__).read_bytes()
    call_headphones.write_starter(destination)
    starter = load_example(destination)
    with pytest.raises(BuilderCheckError, match="registered_tools"):
        check_tool(starter, ["Bose", "Sony"], "Calls")
    starter.registered_tools = lambda: [starter.search_call_headphones]
    with pytest.raises(NotImplementedError, match="Build the SearchFilters"):
        check_tool(starter, ["Bose", "Sony"], "Calls")
    starter.call_filters = call_headphones.call_filters
    assert len(check_tool(starter, ["Bose", "Sony"], "Calls")) == 2
    assert Path(call_headphones.__file__).read_bytes() == source
    with pytest.raises(FileExistsError):
        call_headphones.write_starter(destination)


def test_generated_starter_is_plain_ascii(tmp_path):
    """Code Editor boxes look-alike characters in yellow; the starter must show none.

    A 17 November walk opened the starter and saw the curly apostrophe in its
    NotImplementedError message highlighted on the line the participant replaces.
    """
    destination = tmp_path / "participant.py"
    call_headphones.write_starter(destination)
    starter = destination.read_text(encoding="utf-8")

    assert [
        (number, line)
        for number, line in enumerate(starter.splitlines(), start=1)
        if not line.isascii()
    ] == []


@pytest.mark.parametrize("fault", ["category", "brand"])
def test_missing_filter_and_hardcoded_brand_fail_with_the_wrong_value(
    monkeypatch, network, fault
):
    original = call_headphones.call_filters

    def broken(brand):
        filters = original(brand)
        if fault == "category":
            filters.category_key = None
        else:
            filters.brand = "Bose"
        return filters

    monkeypatch.setattr(call_headphones, "call_filters", broken)
    with pytest.raises(
        BuilderCheckError,
        match="category_key" if fault == "category" else "brand",
    ):
        check_tool(call_headphones, ["Bose", "Sony"], "Headphones")
    assert network[0], "the registered tool must have reached the HTTP boundary"


def test_empty_brand_list_cannot_report_a_vacuous_pass(network):
    with pytest.raises(BuilderCheckError, match="two distinct brands"):
        check_tool(call_headphones, [], "Headphones")
    assert network[0] == []


def test_download_contains_exact_reference_files_and_no_local_state():
    response = TestClient(main.app).get("/api/builder-package")
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        assert set(archive.namelist()) == {
            "mosaic-builder/README.md",
            *(f"mosaic-builder/{path}" for path in BUILDER_FILES),
        }
        assert "examples/call_headphones.py" in BUILDER_FILES
        # The kit is reference material, so it carries each lab's answer
        # rather than whatever state a participant's workspace copy is in.
        assert "labs/lab1_retrieve/solution/hybrid_search.sql" in BUILDER_FILES
        assert "labs/lab1_retrieve/hybrid_search.sql" not in BUILDER_FILES
        revision = main.get_settings().source_revision
        for path in BUILDER_FILES:
            source = (main.ROOT / path).read_bytes()
            if path.endswith(".md"):
                source = published_links(source.decode(), path, revision).encode()
            assert archive.read(f"mosaic-builder/{path}") == source
        assert not any(
            ".env" in name or ".local" in name for name in archive.namelist()
        )


def test_the_kit_carries_every_sql_file_its_documents_name():
    """A guide that maps a concept to a SQL file must ship that file."""
    named = set()
    for path in BUILDER_FILES:
        if path.endswith(".md"):
            named |= set(
                re.findall(r"db/sql/[\w.-]+\.sql", (main.ROOT / path).read_text())
            )
    assert named, "the kit's guides name no SQL file; this gate would be vacuous"
    missing = sorted(named - set(BUILDER_FILES))
    assert not missing, (
        f"Builder kit rule: its guides name {missing}, which the download leaves out; "
        "fix: add them to BUILDER_FILES in service/builder_package.py."
    )


def test_every_relative_markdown_link_in_the_download_resolves_inside_it():
    """A reader who opens the unzipped kit must not hit a dead relative link."""
    with zipfile.ZipFile(io.BytesIO(build_package(main.ROOT))) as archive:
        names = set(archive.namelist())
        markdown = sorted(name for name in names if name.endswith(".md"))
        assert len(markdown) > 1, "the kit holds no guides; this gate would be vacuous"
        dead = []
        for name in markdown:
            text = archive.read(name).decode()
            for target in re.findall(r"\[[^\]]*\]\(([^)\s]+)\)", text):
                if re.match(r"([a-z][a-z0-9+.-]*:|#)", target):
                    continue
                resolved = posixpath.normpath(
                    posixpath.join(posixpath.dirname(name), target.split("#")[0])
                )
                if resolved not in names:
                    dead.append(f"{name} -> {target}")
    assert not dead, (
        f"Builder kit rule: relative links that leave the download: {dead}; "
        "fix: link to the published repository page with an absolute URL, or add "
        "the target to BUILDER_FILES in service/builder_package.py."
    )


def test_a_link_that_leaves_the_kit_names_the_running_revision_or_main():
    commit = "f833c76a0b23c65cbac215a7ed6376fea517a0e2"
    text = (
        "[setup](development.md#set-up-the-application) "
        "[tools](mcp-interoperability.md) [skill](../skills/x/SKILL.md) "
        "[web](https://example.com/a.md) [here](#top)"
    )

    pinned = published_links(text, "docs/use-in-your-app.md", commit)
    unknown = published_links(text, "docs/use-in-your-app.md", "unknown")

    assert (
        f"({REPOSITORY}/blob/{commit}/docs/development.md#set-up-the-application)"
        in (pinned)
    )
    assert f"({REPOSITORY}/blob/{commit}/skills/x/SKILL.md)" in pinned
    assert "[tools](mcp-interoperability.md)" in pinned, "a file the kit carries"
    assert "(https://example.com/a.md)" in pinned and "(#top)" in pinned
    assert f"({REPOSITORY}/blob/main/docs/development.md" in unknown


def test_missing_download_files_name_the_restore_action(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "ROOT", tmp_path)
    response = TestClient(main.app).get("/api/builder-package")
    assert response.status_code == 503
    assert (
        "restore the files listed in service/builder_package.py"
        in response.json()["detail"]
    )


def test_the_agent_answer_ends_its_line(monkeypatch, capsys):
    """Strands streams the answer without a final newline; the shell prompt must not
    land on its last line."""
    monkeypatch.setattr(
        call_headphones, "create_agent", lambda: lambda _prompt: print("Bose", end="")
    )
    monkeypatch.setattr(
        "sys.argv",
        ["call_headphones", "--agent", "--query", "calls", "--brand", "Bose"],
    )
    call_headphones.main()
    assert capsys.readouterr().out == (
        "Bose\n\nNext: check that every title above is the brand you asked for, then go "
        "on to the guide's next optional exercise, Review examples.\n"
    )


# ---------------------------------------------------------------- progress, JSON and Next


def _run_checker(monkeypatch, argv, *, stdout=None, stderr=None):
    from scripts import check_builder_tool

    monkeypatch.setattr("sys.argv", ["check_builder_tool", *argv])
    if stdout is not None:
        monkeypatch.setattr("sys.stdout", stdout)
    if stderr is not None:
        monkeypatch.setattr("sys.stderr", stderr)
    return check_builder_tool.main()


def test_each_brand_search_is_a_step_with_the_time_waited_and_stdout_stays_json(
    network, monkeypatch, capsys
):
    import json

    _run_checker(monkeypatch, ["--module", str(call_headphones.__file__)])

    captured = capsys.readouterr()
    assert json.loads(captured.out)["status"] == "passed"
    steps = [line for line in captured.err.splitlines() if line.startswith("  - ")]
    assert steps == [
        "  - 1/2  Search Bose headphones and check the saved search",
        "  - 2/2  Search Sony headphones and check the saved search",
    ]
    assert "usually" not in captured.err


def test_the_checker_ends_with_the_agent_step_on_stderr_so_stdout_stays_json(
    network, monkeypatch, capsys
):
    from service.participant_commands import call_headphones_agent_command

    module = str(call_headphones.__file__)
    _run_checker(monkeypatch, ["--module", module])

    captured = capsys.readouterr()
    assert captured.out.rstrip("\n").endswith("}")
    assert "Next" not in captured.out
    assert captured.err.endswith(
        "\n\nNext: run the example agent in this terminal with your tool:\n"
        f"{call_headphones_agent_command(module)}\n"
    )


def test_status_passed_is_green_on_a_terminal_and_plain_when_piped(
    network, monkeypatch
):
    import io

    class Terminal(io.StringIO):
        encoding = "utf-8"

        def isatty(self):
            return True

    monkeypatch.setenv("TERM", "xterm-256color")
    monkeypatch.delenv("NO_COLOR", raising=False)
    module = str(call_headphones.__file__)
    painted, plain = Terminal(), io.StringIO()

    _run_checker(
        monkeypatch, ["--module", module], stdout=painted, stderr=io.StringIO()
    )
    _run_checker(monkeypatch, ["--module", module], stdout=plain, stderr=io.StringIO())

    assert '\033[1;32m"status": "passed"\033[0m' in painted.getvalue()
    assert '"status": "passed"' in plain.getvalue()
    assert "\033" not in plain.getvalue()


def test_a_failing_tool_ends_with_a_next_that_checks_it_again(
    network, monkeypatch, capsys, tmp_path
):
    from service.participant_commands import check_builder_tool_command

    starter = tmp_path / "participant.py"
    call_headphones.write_starter(starter)

    with pytest.raises(SystemExit):
        _run_checker(monkeypatch, ["--module", str(starter)])

    err = capsys.readouterr().err
    assert "\n\nNext: fix what the message above names, then run this again:\n" in err
    assert err.rstrip("\n").endswith(check_builder_tool_command(str(starter)))
    assert err.startswith("Build check failed: ")


def test_an_existing_starter_is_kept_and_said_so(tmp_path, monkeypatch, capsys):
    destination = tmp_path / "participant.py"
    destination.write_text("# my edits\n")
    monkeypatch.setattr(
        sys, "argv", ["call_headphones.py", "--starter", str(destination)]
    )

    call_headphones.main()

    assert destination.read_text() == "# my edits\n"
    out = capsys.readouterr().out
    assert "already exists, so it was kept" in out
    assert "FileExistsError" not in out and "Created" not in out


def _failure(monkeypatch, capsys, tmp_path, source: str) -> str:
    from service.participant_commands import check_builder_tool_command

    path = tmp_path / "participant.py"
    path.write_text(source, encoding="utf-8")
    with pytest.raises(SystemExit) as stopped:
        _run_checker(monkeypatch, ["--module", str(path)])
    err = capsys.readouterr().err
    assert stopped.value.code == 1
    assert "Traceback" not in err
    assert "\n\nNext: " in err
    assert err.rstrip("\n").endswith(check_builder_tool_command(str(path)))
    return err


def _reference() -> str:
    return Path(call_headphones.__file__).read_text(encoding="utf-8")


def _line_of(source: str, text: str) -> int:
    return next(n for n, line in enumerate(source.splitlines(), 1) if text in line)


def test_a_mis_indented_paste_names_the_file_and_line(
    network, monkeypatch, capsys, tmp_path
):
    """The 14 December walk pasted the filter block one space off and got a traceback."""
    source = _reference().replace(
        "    return SearchFilters(\n", "     return SearchFilters(\n"
    )

    err = _failure(monkeypatch, capsys, tmp_path, source)

    line = _line_of(source, "return SearchFilters(")
    assert f"participant.py, line {line} (unindent does not match" in err
    assert "'return SearchFilters('" in err
    assert network[0] == [], "nothing is searched before the file can be read"


def test_filters_that_are_built_but_not_returned_say_so(
    network, monkeypatch, capsys, tmp_path
):
    source = _reference().replace(
        "    return SearchFilters(\n", "    filters = SearchFilters(\n"
    )

    err = _failure(monkeypatch, capsys, tmp_path, source)

    assert "call_filters('Bose') returned None" in err
    assert "return the SearchFilters you build" in err
    assert "validation error" not in err


def test_a_misspelled_name_points_at_its_line(network, monkeypatch, capsys, tmp_path):
    source = _reference().replace(
        "    return SearchFilters(\n", "    return SearchFilter(\n"
    )

    err = _failure(monkeypatch, capsys, tmp_path, source)

    line = _line_of(source, "return SearchFilter(")
    assert f"participant.py, line {line} raised NameError" in err


def test_a_missing_file_is_named_without_a_traceback(
    network, monkeypatch, capsys, tmp_path
):
    with pytest.raises(SystemExit):
        _run_checker(monkeypatch, ["--module", str(tmp_path / "absent.py")])

    err = capsys.readouterr().err
    assert "absent.py" in err and "Traceback" not in err and "\n\nNext: " in err
