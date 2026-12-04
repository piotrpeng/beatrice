"""结构化提及（Multica util/mention.go），全模块共用。

格式 ``[@名字](mention://<employee|member|squad|issue|project|all>/<id>)``（任务、项目不带 @）；纯文本 ``@名字`` 不算提及。
任务、项目提及只是链接：不通知、不触发数字员工，评论照常按「回复谁 → 讨论里有谁 → 负责人」路由（照 Multica）。
引用块里的提及由客户端转义成 ``mention&#58;//``，不会被这里匹配。
代码里的提及是举例，不算提及（照 Multica ParseMentions）：围栏代码块（``` / ~~~，长围栏包短围栏，没闭合的围栏管到结尾）
和行内代码（同长度反引号配对，多反引号的也算）里的都跳过；引用块里的照常算。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

MENTION_RE = re.compile(r"\[@?(.+?)\]\(mention://(member|employee|squad|issue|project|all)/([0-9A-Za-z_\-]+)\)")
NOTE_RE = re.compile(r"^\s*/note(\s|$)", re.IGNORECASE)


@dataclass(frozen=True)
class Mention:
    type: str
    id: str
    label: str


# 围栏行：可带引用块 / 列表前缀（``> ``、``- ``、``1. ``）
_PREFIX = r"[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+[ \t>]*)?"
_FENCE_OPEN_RE = re.compile(_PREFIX + r"(`{3,}|~{3,})(.*)")
_FENCE_CLOSE_RE = re.compile(_PREFIX + r"(`{3,}|~{3,})[ \t]*")


def _fenced_spans(content: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    open_at, marker, pos = -1, "", 0
    for line in content.split("\n"):
        start, end = pos, min(pos + len(line) + 1, len(content))
        pos = end
        if open_at < 0:
            m = _FENCE_OPEN_RE.fullmatch(line.rstrip("\r"))
            # 反引号围栏的 info string 里不能再有反引号（否则是行内代码）
            if m and not (m.group(1)[0] == "`" and "`" in m.group(2)):
                open_at, marker = start, m.group(1)
        else:
            m = _FENCE_CLOSE_RE.fullmatch(line.rstrip("\r"))
            if m and m.group(1)[0] == marker[0] and len(m.group(1)) >= len(marker):
                spans.append((open_at, end))
                open_at = -1
    if open_at >= 0:
        spans.append((open_at, len(content)))
    return spans


def _inline_spans(text: str) -> list[tuple[int, int]]:
    """行内代码：同长度的反引号串配对（CommonMark），没配上的串是普通字符，转义的反引号不开。"""
    runs = [(m.start(), len(m.group())) for m in re.finditer(r"`+", text)]
    spans: list[tuple[int, int]] = []
    i = 0
    while i < len(runs):
        start, n = runs[i]
        if start > 0 and text[start - 1] == "\\":
            i += 1
            continue
        close = next((j for j in range(i + 1, len(runs)) if runs[j][1] == n), None)
        if close is None:
            i += 1
            continue
        spans.append((start, runs[close][0] + runs[close][1]))
        i = close + 1
    return spans


# ponytail: 缩进代码块不算代码（列表续行的缩进分不清），用到再补 CommonMark 块解析。
def code_spans(content: str) -> list[tuple[int, int]]:
    fenced = _fenced_spans(content)
    chars = list(content)
    for s, e in fenced:
        chars[s:e] = " " * (e - s)  # 围栏里的反引号不参与行内代码配对
    return fenced + _inline_spans("".join(chars))


def parse_mentions(content: str) -> list[Mention]:
    seen: set[tuple[str, str]] = set()
    out: list[Mention] = []
    text = content or ""
    code = code_spans(text)
    for match in MENTION_RE.finditer(text):
        if any(s < match.end() and match.start() < e for s, e in code):
            continue
        label, kind, ident = match.group(1), match.group(2), match.group(3)
        key = (kind, ident)
        if key in seen:
            continue
        seen.add(key)
        out.append(Mention(kind, ident, label))
    return out


def is_note(content: str) -> bool:
    """以 /note 开头（第一个词，大小写不敏感）不触发任何数字员工。"""
    return bool(NOTE_RE.match(content or ""))


def mention_markdown(kind: str, ident: str, label: str) -> str:
    return f"[@{label}](mention://{kind}/{ident})"
