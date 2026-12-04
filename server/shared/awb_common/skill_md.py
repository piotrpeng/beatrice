"""``SKILL.md`` 的头（YAML frontmatter）：读 name / description，补齐 Codex 加载 skill 要的字段。

控制面（团队 Skills 下发、打包）和执行节点（技能面板、SkillHub 装进个人目录）共用这一份：
Codex 遇到缺 description、description 为空或没有头的 SKILL.md 会报 ``missing field `description``` 并跳过它，
缺 name 时改用目录名（Codex 0.166 实测）。
"""

from __future__ import annotations

import json
import re
from typing import Any

_FRONTMATTER_RE = re.compile(r"\A---\r?\n(.*?\r?\n)---[ \t]*(?:\r?\n|\Z)", re.S)


def _frontmatter(content: str) -> tuple[dict[str, Any] | None, re.Match[str] | None]:
    m = _FRONTMATTER_RE.match(content or "")
    if m is None:
        return None, None
    try:
        import yaml  # uvicorn[standard] 自带

        data = yaml.safe_load(m.group(1))
    except Exception:  # noqa: BLE001 - 不合法的 YAML 当没有
        data = None
    return (data if isinstance(data, dict) else None), m


def parse_frontmatter(content: str) -> tuple[str, str]:
    """``SKILL.md`` 头里的 name / description（照 Multica ParseSkillFrontmatter，去首尾空白）。"""
    data, _ = _frontmatter(content)
    if not data:
        return "", ""

    def text(value: Any) -> str:
        if value is None:
            return ""
        return (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)).strip()

    return text(data.get("name")), text(data.get("description"))


def ensure_frontmatter(content: str, name: str, description: str) -> str:
    """补齐 Codex 加载 skill 要的 name / description（照 Multica normalizeUserCodexSkillContent）。

    description 缺失、为空或不是字符串 → 补上（没有可用的描述时写 "Instructions for the <name> skill."）；
    name 不是字符串 → 换成 name。只缺键时在头里插行、其余原样保留；已有的键不合法时重写整个头（语义保留）。
    没有头或头不是合法 YAML → 合成一个头，正文保留。
    """
    import yaml  # uvicorn[standard] 自带

    desc = " ".join((description or "").split()) or f"Instructions for the {name} skill."
    data, m = _frontmatter(content)
    if m is None or data is None:
        body = content[m.end():] if m is not None else content
        return f"---\nname: {name}\ndescription: {json.dumps(desc, ensure_ascii=False)}\n---\n\n{body}"
    desc_bad = "description" in data and not (isinstance(data["description"], str) and data["description"].strip())
    name_bad = data.get("name") is not None and not isinstance(data["name"], str)  # 缺失或留空交给 Codex 用目录名
    if desc_bad or name_bad:
        fixed = dict(data)
        if desc_bad:
            fixed["description"] = desc
        if name_bad:
            fixed["name"] = name
        head = yaml.safe_dump(fixed, allow_unicode=True, sort_keys=False)
        return f"---\n{head}---\n{content[m.end():]}"
    extra = ""
    if "name" not in data:
        extra += f"name: {name}\n"
    if "description" not in data:
        extra += f"description: {json.dumps(desc, ensure_ascii=False)}\n"
    if not extra:
        return content
    start = content.index("\n") + 1
    return content[:start] + extra + content[start:]
