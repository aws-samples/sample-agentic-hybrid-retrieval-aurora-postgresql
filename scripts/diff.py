#!/usr/bin/env python3
"""Show which lines of your lab files differ from the reference answer, in plain words.

usage: uv run python scripts/diff.py [FILE] [--answer]

With no FILE, every lab file is checked and only the ones that differ are shown; a
lab you have not started still matches, so normally only your current lab appears.
Give a lab file's path or name, such as hybrid_search.sql, to check just that one.
Inside the marked blocks it names your lines that differ but hides the answer; add
--answer to see the reference answer's lines too. Outside the markers it compares
with the original file, so an edit that drifted outside them shows. Nothing is
changed.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.lab_state import LABS, REPO, comment_only_difference, lab_diff
from scripts.terminal_text import next_step, tidy, use_color
from service.agent_deploys import deploy_due
from service.participant_commands import APPLY_SQL, DEPLOY_AGENT, STATUS


def lab_for(name: str) -> int:
    """The lab whose exercise file a path or file name names."""
    wanted = Path(name)
    for lab, (relative_path, _blocks) in LABS.items():
        path = Path(relative_path)
        if wanted == path or wanted.name == path.name and len(wanted.parts) == 1:
            return lab
    files = ", ".join(path for path, _blocks in LABS.values())
    raise ValueError(
        f"Diff rule: {name} is not a lab file; fix: name one of {files}, or none"
    )


def report(
    name: str | None = None,
    *,
    repo: Path = REPO,
    color: bool = False,
    answer: bool = False,
) -> str:
    """The plain-words report for one lab file, or for every lab file that differs."""
    labs = [lab_for(name)] if name else sorted(LABS)
    sections = []
    for lab in labs:
        text, differs = lab_diff(lab, repo=repo, color=color, answer=answer)
        if differs or name:
            sections.append(text)
    if not sections:
        return "Every lab file matches the reference answer, inside and outside the markers."
    return "\n\n".join(sections)


def differing_lab(name: str | None, *, repo: Path = REPO) -> int | None:
    """Return the checked lab whose difference decides the next step, or None.

    A lab with different code comes before one where only comment lines differ, so an
    earlier lab's leftover TODO never hides a later lab's work.
    """
    labs = [lab_for(name)] if name else sorted(LABS)
    differing = [lab for lab in labs if lab_diff(lab, repo=repo)[1]]
    code = [lab for lab in differing if not comment_only_difference(lab, repo=repo)]
    return next(iter(code or differing), None)


def _next_after(lab: int | None, name: str | None = None) -> None:
    """Print what to do with the lines a report named: edit, save, then apply or deploy."""
    comments_only = lab is not None and comment_only_difference(lab)
    if name and lab_for(name) in (1, 2) and (lab is None or comments_only):
        next_step(
            "if you have not applied this SQL yet, run this at the shell prompt:",
            APPLY_SQL,
        )
    elif lab is None and deploy_due():
        next_step("nothing differs. Deploy your Retrieval agent:", DEPLOY_AGENT)
    elif lab is None:
        next_step("nothing differs. Check where your labs stand:", STATUS)
    elif comments_only:
        next_step(
            "only comment lines differ, so there is nothing to change. Check where "
            "your labs stand:",
            STATUS,
        )
    elif lab == 3:
        next_step(
            "edit the lines it names in Code Editor and save the file, then deploy:",
            DEPLOY_AGENT,
        )
    else:
        next_step(
            "edit the lines it names in Code Editor and save the file, then apply it "
            "(in psql, type \\! before the command):",
            APPLY_SQL,
        )


@tidy
def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "file", nargs="?", help="a lab file's path or name; default: every lab file"
    )
    parser.add_argument(
        "--answer", action="store_true", help="also print the reference answer's lines"
    )
    args = parser.parse_args()
    color = use_color(sys.stdout)
    try:
        print(report(args.file, color=color, answer=args.answer))
        lab = differing_lab(args.file)
    except ValueError as error:
        raise SystemExit(str(error)) from error
    _next_after(lab, args.file)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
