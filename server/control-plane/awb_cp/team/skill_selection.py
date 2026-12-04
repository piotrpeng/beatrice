"""Skills explicitly selected in the current member-authored Markdown."""

from __future__ import annotations

import re
from collections.abc import Mapping

from awb_cp.team.mentions import code_spans

SLASH_SKILL_RE = re.compile(r"\[/((?:[^\]\\\r\n]|\\[^\r\n])+)\]\(slash://skill/([\w-]{1,64})\)", re.ASCII)


def _active_matches(content: str) -> list[re.Match[str]]:
    if "slash://skill/" not in content:
        return []
    excluded = code_spans(content)
    offset, quoted = 0, False
    for line in content.splitlines(keepends=True):
        stripped = line.strip()
        if not stripped:
            quoted = False
        elif stripped.startswith(">"):
            quoted = True
        if quoted or line.startswith(("    ", "\t")):
            excluded.append((offset, offset + len(line)))
        offset += len(line)
    selected = []
    for match in SLASH_SKILL_RE.finditer(content):
        start = match.start()
        if any(left < match.end() and start < right for left, right in excluded):
            continue
        prefix = content[:start]
        if prefix.endswith("!") or (len(prefix) - len(prefix.rstrip("\\"))) % 2:
            continue
        selected.append(match)
    return selected


def explicit_skill_ids(content: str) -> list[str]:
    """Ignore examples in code, quoted replies, escaped links and images."""
    return list(dict.fromkeys(match[2] for match in _active_matches(content)))


def normalize_selected_skill_links(content: str, skill_names: Mapping[str, str]) -> str:
    """Use the installed name in context; a message consisting of selections has no arguments."""
    if not skill_names:
        return content
    parts: list[str] = []
    end, has_arguments = 0, False
    for match in _active_matches(content):
        if (name := skill_names.get(match[2])) is None:
            continue
        text = content[end:match.start()]
        has_arguments = has_arguments or bool(text.strip())
        parts.extend((text, f"/{name}"))
        end = match.end()
    tail = content[end:]
    if end and not has_arguments and not tail.strip():
        return ""
    return "".join([*parts, tail])
