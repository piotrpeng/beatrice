"""Resolve attachment URLs in task descriptions without reserializing Markdown."""

from __future__ import annotations

import mimetypes
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import TeamError
from awb_cp.team.mentions import code_spans

_URL = r"attachment://(?P<id>[a-zA-Z0-9_-]+)"
_LINK_OPEN = r"""(?<!\\)(?P<image>!)?\[(?:\\.|[^\[\]\r\n\\]|\[[^\[\]\r\n]*\])*\]\([ \t\n]*"""
_LINK_CLOSE = r"""(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t\n]*\)"""
_DIRECT = re.compile(_LINK_OPEN + _URL + _LINK_CLOSE)
_ANGLED = re.compile(_LINK_OPEN + "<" + _URL + ">" + _LINK_CLOSE)
_OTHER_LINK = re.compile(_LINK_OPEN + r"(?!<?attachment://)(?:<[^<>\n]*>|[^\s()]+)" + _LINK_CLOSE)
_HTML = re.compile(r"""<img\b(?:"[^"]*"|'[^']*'|[^"'<>])*?\s+src\s*=\s*(?:["']?)"""
                   + _URL + r"""(?=[\s"'/>])""", re.IGNORECASE)
_DEFINITION = re.compile(r"^ {0,3}\[(?P<label>[^\]\n]+)\]:[^\S\n]*(?P<url>[^\n]+)", re.MULTILINE)
_DEFINITION_URL = re.compile(r"(?P<angle><)?" + _URL + r"(?(angle)>)(?=\s|$)")
_REFERENCE_USE = re.compile(r"(?<!\\)(?P<image>!)?\[(?P<alt>[^\[\]\n]*)\](?:\[(?P<label>[^\[\]\n]*)\])?(?![(:\[])")
_LITERAL = re.compile(r"<!--(?:[\s\S]*?-->|[\s\S]*\Z)|"
                      r"<(?P<tag>pre|code)\b[^>]*>[\s\S]*?</(?P=tag)\s*>|"
                      r"(?:\A|(?<=\n)[ \t]*\n)(?:(?: {4}|\t)[^\n]*(?:\n|\Z))+",
                      re.IGNORECASE)


def _label_key(label: str) -> str:
    return " ".join(label.split()).casefold()


@dataclass(frozen=True)
class Reference:
    start: int
    end: int
    id: str
    image: bool


def _references(description: str) -> list[Reference]:
    if "attachment://" not in description:
        return []
    spans = code_spans(description)
    spans.extend(match.span() for match in _LITERAL.finditer(description))
    spans.extend(match.span() for match in _OTHER_LINK.finditer(description))

    def outside_literal(span: tuple[int, int]) -> bool:
        return not any(left < span[1] and span[0] < right for left, right in spans)

    uses: dict[str, bool] = {}
    for match in _REFERENCE_USE.finditer(description):
        if outside_literal(match.span()):
            key = _label_key(match["label"] or match["alt"])
            uses[key] = uses.get(key, False) or bool(match["image"])
    refs = []
    for regex in (_DIRECT, _ANGLED, _HTML):
        for match in regex.finditer(description):
            if outside_literal(match.span("id")):
                refs.append(Reference(*match.span("id"), match["id"], regex is _HTML or bool(match["image"])))
    defined = set()
    for match in _DEFINITION.finditer(description):
        key = _label_key(match["label"])
        if key not in uses or key in defined or not outside_literal(match.span()):
            continue
        defined.add(key)
        if (destination := _DEFINITION_URL.match(match["url"])) is not None:
            start, end = destination.span("id")
            offset = match.start("url")
            refs.append(Reference(offset + start, offset + end, destination["id"], uses[key]))
    return sorted(refs, key=lambda ref: ref.start)


def _rewrite(description: str, references: list[Reference], resolve: Callable[[Reference], str]) -> str:
    parts = []
    offset = 0
    for ref in references:
        if ref.start < offset:
            continue
        parts.extend((description[offset:ref.start], resolve(ref)))
        offset = ref.end
    parts.append(description[offset:])
    return "".join(parts)


def _is_image(blob: tm.TeamBlob) -> bool:
    guessed, _ = mimetypes.guess_type(blob.filename)
    return blob.content_type.strip().lower().startswith("image/") or (guessed or "").startswith("image/")


def _resolve_blob(session: Session, issue: tm.TeamIssue, ident: str) -> tm.TeamBlob | None:
    if ident.startswith("tatt_"):
        row = session.get(tm.TeamAttachment, ident)
        if row is None or row.issue_id != issue.id or row.space_id != issue.space_id:
            return None
        ident = row.blob_id
    blob = session.get(tm.TeamBlob, ident)
    return blob if blob is not None and blob.space_id == issue.space_id else None


def _private_source(session: Session, issue: tm.TeamIssue, blob: tm.TeamBlob) -> bool:
    return any(project_id != issue.project_id
               and (project := session.get(tm.TeamProject, project_id)) is not None
               and project.visibility == access.PRIVATE
               for project_id in access.blob_projects(session, blob))


def validate_description_attachments(session: Session, issue: tm.TeamIssue, principals: access.Principals,
                                     previous: str = "") -> str:
    description = issue.description or ""
    references = _references(description)
    if not references:
        return description
    resolved: dict[str, tm.TeamBlob] = {}
    carried = Counter((ref.id, ref.image) for ref in _references(previous))

    def resolve(ref: Reference) -> str:
        key = (ref.id, ref.image)
        carried[key] -= 1
        inherited = carried[key] >= 0
        blob = resolved.get(ref.id)
        if blob is None:
            blob = _resolve_blob(session, issue, ref.id)
            if blob is None or not access.allows_blob(session, blob, principals) or _private_source(session, issue, blob):
                if inherited:
                    return ref.id
                raise TeamError(f"Task description attachment {ref.id} is unavailable",
                                "team_attachment_not_found", status=400)
            resolved[ref.id] = blob
        if ref.image and not _is_image(blob):
            if inherited:
                return ref.id
            raise TeamError(f"Task description attachment {ref.id} is not an image",
                            "team_attachment_not_image", status=400)
        return blob.id

    return _rewrite(description, references, resolve)


def repair_description_attachment_ids(session: Session) -> int:
    """Repair only legacy record IDs that resolve to an attachment on the same issue."""
    candidates = session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.description.contains("attachment://tatt_", autoescape=True)))
    count = 0
    for issue in candidates:
        def resolve(ref: Reference) -> str:
            blob = _resolve_blob(session, issue, ref.id)
            if blob is None or (ref.image and not _is_image(blob)) or _private_source(session, issue, blob):
                return ref.id
            return blob.id

        references = [ref for ref in _references(issue.description) if ref.id.startswith("tatt_")]
        description = _rewrite(issue.description, references, resolve)
        if description != issue.description:
            issue.description = description
            issue.revision += 1
            count += 1
    return count
