"""Private updates for feedback submitted through Kwork."""
from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Iterator, Literal
from urllib.parse import quote, urlencode

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from awb_cp.models import FeedbackUpdate, User
from awb_cp.team.core import TeamContext, TeamError, iso, now_dt, ok, user_dependency
from awb_cp.team.vcs import GitLabHTTPError, gitlab_request, normalize_instance_url

log = logging.getLogger(__name__)

SYNC_INTERVAL_SECONDS = 30 * 60
SYNC_OVERLAP = timedelta(minutes=5)
PAGE_SIZE = 100
CHANGED_EVENT = "feedback_updates:changed"
OWNER_LABEL = re.compile(r"awb-operator:([\w.-]{1,64})", re.ASCII | re.IGNORECASE)
EventID = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]


class ReadBody(BaseModel):
    ids: list[EventID] = Field(min_length=1, max_length=100)


@dataclass(frozen=True)
class IncomingUpdate:
    owner_id: str
    issue_number: int
    kind: Literal["reply", "closed", "reopened"]
    note_id: int | None
    occurred_at: str
    event_key: str


def _fields(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _positive_id(value: Any) -> int | None:
    # JSON numbers in the desktop API must survive a round trip without rounding.
    return value if type(value) is int and 0 < value <= 9_007_199_254_740_991 else None


def _owner(issue: dict[str, Any]) -> str | None:
    labels = issue.get("labels")
    if not isinstance(labels, list):
        return None
    owners = set()
    for label in labels:
        title = label if isinstance(label, str) else _fields(label).get("title")
        if isinstance(title, str) and (match := OWNER_LABEL.fullmatch(title)):
            owners.add(match[1])
    return next(iter(owners)) if len(owners) == 1 else None


def _timestamp(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        parsed = datetime.fromisoformat(value.removesuffix(" UTC").replace("Z", "+00:00"))
        utc = parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None
    return utc.isoformat(timespec="microseconds")


def _pages(base: str, token: str, path: str, **params: str) -> Iterator[list[dict[str, Any]]]:
    page = 1
    while True:
        query = urlencode({**params, "per_page": PAGE_SIZE, "page": page})
        data = gitlab_request(base, token, "GET", f"{path}?{query}")
        if not isinstance(data, list) or any(not isinstance(row, dict) for row in data):
            raise TeamError("invalid GitLab feedback response", "invalid_gitlab_feedback")
        yield data
        if len(data) < PAGE_SIZE:
            return
        page += 1


def _issue_updates(
    base: str, token: str, path: str, owner_id: str, number: int, since: str,
) -> Iterator[IncomingUpdate]:
    for notes in _pages(base, token, path + "/notes", sort="desc", order_by="created_at"):
        older_notes = False
        for note in notes:
            stamp = _timestamp(note.get("created_at"))
            if stamp is None:
                continue
            if stamp < since:
                older_notes = True
                continue
            note_id = _positive_id(note.get("id"))
            if note_id is not None and not (note.get("system") or note.get("internal") or note.get("confidential")):
                yield IncomingUpdate(owner_id, number, "reply", note_id, stamp, f"note:{note_id}")
        if older_notes:
            break

    for states in _pages(base, token, path + "/resource_state_events"):
        for event in states:
            stamp = _timestamp(event.get("created_at"))
            event_id = _positive_id(event.get("id"))
            state = event.get("state")
            if stamp and stamp >= since and event_id is not None:
                if state == "closed":
                    yield IncomingUpdate(owner_id, number, "closed", None, stamp, f"state:{event_id}")
                elif state == "reopened":
                    yield IncomingUpdate(owner_id, number, "reopened", None, stamp, f"state:{event_id}")


def _publish(ctx: TeamContext, user_id: str) -> None:
    ctx.hub.deliver([{"type": CHANGED_EVENT, "user_id": user_id, "created_at": iso()}])


@dataclass(frozen=True)
class FeedbackProject:
    base: str
    path: str

    @property
    def url(self) -> str:
        return f"{self.base}/{self.path}/-/issues" if self.base and self.path else ""

    @classmethod
    def from_settings(cls, settings: dict[str, Any]) -> FeedbackProject:
        return cls(
            (settings.get("gitlab_base_url") or "").rstrip("/"),
            (settings.get("gitlab_project_path") or "").strip("/"),
        )


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _record(ctx: TeamContext, project_url: str, event: IncomingUpdate) -> None:
    project_key = _hash(project_url)
    event_id = _hash(f"{project_key}:{event.issue_number}:{event.event_key}")
    with ctx.store._session() as session:
        user = session.get(User, event.owner_id)
        if user is None or user.id != event.owner_id or user.kind != "human" or not user.active:
            return
        try:
            with session.begin_nested():
                session.add(FeedbackUpdate(
                    id=event_id, user_id=user.id, project_key=project_key, issue_number=event.issue_number,
                    kind=event.kind, note_id=event.note_id, occurred_at=event.occurred_at,
                ))
        except IntegrityError:
            if session.get(FeedbackUpdate, event_id, with_for_update=True) is None:
                raise
            return
    _publish(ctx, event.owner_id)


def sync(ctx: TeamContext, enabled_since: datetime) -> None:
    settings = ctx.service.runtime_config()["settings"]
    project = FeedbackProject.from_settings(settings)
    token = settings.get("gitlab_token")
    if not project.url or not isinstance(token, str) or not token:
        return

    cursor_key = f"gitlab.feedback_sync.{_hash(project.url)}"
    started = now_dt()
    through = started.isoformat(timespec="microseconds")
    cursor = ctx.store.get_platform_setting(cursor_key)
    if cursor is None:
        # Include feedback received between enabling the sync and its first run.
        initial = max(enabled_since, started - timedelta(seconds=SYNC_INTERVAL_SECONDS))
        stamp = initial.isoformat(timespec="microseconds")
        cursor = {"since": stamp, "through": stamp}
        ctx.store.set_platform_setting(cursor_key, cursor)

    # The overlap covers timestamps near the scan boundary. Stored GitLab IDs make replay safe.
    overlap = datetime.fromisoformat(cursor["through"]) - SYNC_OVERLAP
    since = max(cursor["since"], overlap.isoformat(timespec="microseconds"))
    path = f"/projects/{quote(project.path, safe='')}/issues"
    try:
        base = normalize_instance_url(project.base)
        pages = _pages(
            base, token, path, updated_after=since, scope="all", state="all",
            order_by="created_at", sort="asc",
        )
        for issues in pages:
            for issue in issues:
                owner_id, number = _owner(issue), _positive_id(issue.get("iid"))
                if not owner_id or number is None or issue.get("confidential"):
                    continue
                try:
                    for event in _issue_updates(base, token, f"{path}/{number}", owner_id, number, since):
                        _record(ctx, project.url, event)
                except GitLabHTTPError as error:
                    # The issue can be deleted or made private between listing and reading it.
                    if error.http_status != 404:
                        raise
    except TeamError as error:
        # Keep the cursor until the whole scan succeeds. The scheduler retries on the next run.
        log.warning("GitLab feedback sync failed (code=%s, upstream_status=%s)",
                    error.code, getattr(error, "http_status", None))
        return
    ctx.store.set_platform_setting(cursor_key, {"since": cursor["since"], "through": through})


def register_job(ctx: TeamContext) -> None:
    enabled_since = now_dt()
    ctx.jobs.add("gitlab-feedback-sync", SYNC_INTERVAL_SECONDS, lambda: sync(ctx, enabled_since), threaded=True)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/feedback-updates")
    def unread_feedback(user: dict = Depends(current_user)) -> dict:
        project_url = FeedbackProject.from_settings(ctx.service.runtime_config()["settings"]).url
        with ctx.store._session() as session:
            events = session.scalars(select(FeedbackUpdate).where(
                FeedbackUpdate.user_id == user["id"],
                FeedbackUpdate.project_key == _hash(project_url),
                FeedbackUpdate.read_at.is_(None),
            ).order_by(FeedbackUpdate.occurred_at.desc(), FeedbackUpdate.id.desc())).all()
            return ok({
                "projectUrl": project_url,
                "events": [
                    {"id": event.id, "number": event.issue_number, "kind": event.kind,
                     "noteId": event.note_id, "occurredAt": event.occurred_at}
                    for event in events
                ],
            })

    @router.post("/v1/feedback-updates/read")
    def read_feedback(body: ReadBody, user: dict = Depends(current_user)) -> dict:
        project_url = FeedbackProject.from_settings(ctx.service.runtime_config()["settings"]).url
        with ctx.store._session() as session:
            result = session.execute(update(FeedbackUpdate).where(
                FeedbackUpdate.user_id == user["id"],
                FeedbackUpdate.project_key == _hash(project_url),
                FeedbackUpdate.read_at.is_(None),
                FeedbackUpdate.id.in_(body.ids),
            ).values(read_at=iso()))
            changed = result.rowcount > 0
        if changed:
            _publish(ctx, user["id"])
        return ok({})
