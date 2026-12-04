"""Current project distribution and weekly progress for the tasks still in the project."""

from __future__ import annotations

from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import datetime, time, timedelta, timezone
from math import ceil

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import now_dt
from awb_cp.team.statuses import BUILTIN_CATEGORY, CATEGORY_CLOSED, CATEGORY_DONE, CATEGORY_STARTED

HISTORY_WEEKS = 52
FORECAST_DAYS = 28
MAX_FORECAST_DAYS = 3 * 365


def project_progress(session: Session, project: tm.TeamProject) -> dict:
    issue, link, activity = tm.TeamIssue, tm.TeamIssueLabel, tm.TeamActivity
    in_project = (issue.space_id == project.space_id, issue.project_id == project.id)
    issues = session.execute(select(issue.id, issue.status, issue.assignee_type, issue.assignee_id,
                                  issue.created_at).where(*in_project)).all()
    categories = dict(session.execute(select(tm.TeamStatus.key, tm.TeamStatus.category)
                                     .where(tm.TeamStatus.space_id == project.space_id)).tuples().all())
    categories.update(BUILTIN_CATEGORY)

    labels_by_issue: dict[str, list[str]] = defaultdict(list)
    for issue_id, label_id in session.execute(select(link.issue_id, link.label_id)
                                              .join(issue, issue.id == link.issue_id).where(*in_project)):
        labels_by_issue[issue_id].append(label_id)

    counts: Counter[str | None] = Counter()
    assignees: Counter[str] = Counter()
    labels: Counter[str] = Counter()
    completed_by_assignee: Counter[str] = Counter()
    completed_by_label: Counter[str] = Counter()
    for row in issues:
        category = categories.get(row.status)
        counts[category] += 1
        if category == CATEGORY_CLOSED:
            continue
        assignee = f"{row.assignee_type}:{row.assignee_id}" if row.assignee_type and row.assignee_id else "none"
        issue_labels = labels_by_issue.get(row.id) or ["none"]
        assignees[assignee] += 1
        labels.update(issue_labels)
        if category == CATEGORY_DONE:
            completed_by_assignee[assignee] += 1
            completed_by_label.update(issue_labels)

    now = now_dt()
    today = now.date()
    first_day = min(today, max(datetime.fromisoformat(project.created_at).date(),
                               today - timedelta(weeks=HISTORY_WEEKS)))
    first_time = first_day.isoformat()
    changes: dict[str, list[tuple[datetime, str | None]]] = defaultdict(list)
    joined: dict[str, datetime] = {}
    for issue_id, action, details, timestamp in session.execute(
        select(activity.issue_id, activity.action, activity.details_json, activity.created_at)
        .join(issue, issue.id == activity.issue_id)
        .where(*in_project, activity.space_id == project.space_id, activity.created_at >= first_time,
               activity.action.in_(("status_changed", "duplicate_marked", "duplicate_unmarked", "project_changed")))
        .order_by(activity.created_at, activity.id)
    ):
        details = details or {}
        occurred_at = datetime.fromisoformat(timestamp)
        if action == "project_changed":
            if details.get("to") == project.id:
                joined[issue_id] = max(occurred_at, joined.get(issue_id, occurred_at))
        elif action != "duplicate_unmarked" or details.get("to"):
            previous = details.get("from")
            # Older duplicate events did not persist the previous state.
            changes[issue_id].append((occurred_at, previous if isinstance(previous, str) else None))

    for events in changes.values():
        events.sort(key=lambda event: event[0])
    entered = {}
    for row in issues:
        created = datetime.fromisoformat(row.created_at)
        entered[row.id] = max(created, joined.get(row.id, created))

    def category_at(row, at: datetime) -> str | None:
        events = changes.get(row.id, [])
        next_event = bisect_right(events, at, key=lambda event: event[0])
        status = events[next_event][1] if next_event < len(events) else row.status
        return categories.get(status)

    def snapshot(at: datetime) -> tuple[int, int, int] | None:
        scope = completed = started = 0
        for row in issues:
            if entered[row.id] > at:
                continue
            category = category_at(row, at)
            if category is None:
                return None
            if category != CATEGORY_CLOSED:
                scope += 1
                completed += category == CATEGORY_DONE
                started += category == CATEGORY_STARTED
        return scope, completed, started

    history = []
    for offset in range(0, (today - first_day).days, 7):
        day = first_day + timedelta(days=offset)
        point = snapshot(datetime.combine(day, time.max, tzinfo=timezone.utc))
        if point is not None:
            scope, completed, started = point
            history.append({"date": day.isoformat(), "scope": scope, "completed": completed, "started": started})

    cancelled = counts[CATEGORY_CLOSED]
    scope = len(issues) - cancelled
    completed = counts[CATEGORY_DONE]
    started = counts[CATEGORY_STARTED]
    history.append({"date": today.isoformat(), "scope": scope, "completed": completed, "started": started})

    forecast = None
    forecast_start = now - timedelta(days=FORECAST_DAYS)
    if forecast_start.date() >= first_day and scope > completed:
        baseline = snapshot(forecast_start)
        if baseline is not None:
            # Moving or creating an already completed task changes the stock, not completion velocity.
            entry_categories = [
                category_at(row, entered[row.id])
                for row in issues
                if entered[row.id] > forecast_start and categories.get(row.status) == CATEGORY_DONE
            ]
            net_completed = completed - baseline[1] - entry_categories.count(CATEGORY_DONE)
            if net_completed > 0 and None not in entry_categories:
                days_remaining = ceil((scope - completed) * FORECAST_DAYS / net_completed)
                if days_remaining <= MAX_FORECAST_DAYS:
                    forecast = (today + timedelta(days=days_remaining)).isoformat()

    def breakdown(totals: Counter[str], finished: Counter[str]) -> list[dict[str, str | int]]:
        return [{"key": key, "count": count, "completed": finished[key]}
                for key, count in sorted(totals.items(), key=lambda item: (-item[1], item[0]))]

    return {
        "scope": scope, "completed": completed, "started": started, "cancelled": cancelled,
        "history": history, "completion_date": forecast,
        "assignees": breakdown(assignees, completed_by_assignee),
        "labels": breakdown(labels, completed_by_label),
    }
