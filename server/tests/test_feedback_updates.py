from __future__ import annotations

from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs

from awb_cp import feedback_updates as feed
from awb_cp.team.vcs import GitLabHTTPError
from team_harness import TeamHarness

PROJECT = "kwork/feedback"
BASE = "https://git.example"
TOKEN = "test-feedback-token"
UNREAD = "/team/v1/feedback-updates"
CHANGED = "feedback_updates:changed"
EPOCH = datetime(2026, 11, 20, tzinfo=timezone.utc)


def settings(h: TeamHarness, **config) -> None:
    h.service.apply_platform_settings({
        "gitlab_base_url": BASE,
        "gitlab_project_path": PROJECT,
        "gitlab_token": TOKEN,
        **config,
    })


def unread(h: TeamHarness, account: dict) -> list[dict]:
    response = h.client.get(UNREAD, headers=account["headers"])
    assert response.status_code == 200
    return response.json()["result"]["events"]


def test_half_hour_job_fetches_only_changes_in_configured_project(monkeypatch) -> None:
    h = TeamHarness()
    calls = []
    monkeypatch.setattr(feed, "now_dt", lambda: EPOCH)
    monkeypatch.setattr(feed, "gitlab_request", lambda *args: calls.append(args) or [])
    feed.register_job(h.ctx)
    job = h.ctx.jobs._jobs["gitlab-feedback-sync"]
    assert job.interval == 1800 and job.threaded
    h.run_jobs()
    assert calls == []

    settings(h)
    h.run_jobs()
    assert len(calls) == 1
    base, token, method, url = calls[0]
    assert (base, token, method) == (BASE, TOKEN, "GET")
    path, _, query = url.partition("?")
    assert path == "/projects/kwork%2Ffeedback/issues"
    assert parse_qs(query)["updated_after"] == [EPOCH.isoformat(timespec="microseconds")]
    assert parse_qs(query)["scope"] == ["all"]
    assert "feedback_webhook_path" not in h.service.platform_settings()["gitlab"]
    assert h.client.post("/team/hooks/feedback", json={}).status_code == 404


def test_sync_retries_paginates_and_preserves_private_read_state(monkeypatch) -> None:
    h = TeamHarness()
    owner = h.add_user("reporter")
    other = h.add_user("other")
    settings(h)
    moment = EPOCH + timedelta(minutes=30)
    monkeypatch.setattr(feed, "now_dt", lambda: moment)
    monkeypatch.setattr(feed, "PAGE_SIZE", 2)
    calls = []
    unavailable = True
    labels = ["bug", f"awb-operator:{owner['id']}"]
    fields = {"created_at": (EPOCH + timedelta(minutes=5)).isoformat().replace("+00:00", "Z")}
    old_fields = {"created_at": (EPOCH - timedelta(days=1)).isoformat()}
    newer = {"created_at": (EPOCH + timedelta(minutes=29)).isoformat()}

    def request(base, token, method, url):
        nonlocal unavailable
        assert (base, token, method) == (BASE, TOKEN, "GET")
        path, _, query = url.partition("?")
        params = parse_qs(query)
        page = int(params["page"][0])
        calls.append((path, page, params))
        if path.endswith("/issues"):
            if page == 1:
                return [{"iid": 12, "labels": labels, "confidential": True}, {"iid": 8, "labels": ["bug"]}]
            return [{"iid": 42, "labels": labels}]
        if path.endswith("/notes"):
            assert params["sort"] == ["desc"]
            if page == 1:
                return [{"id": 22, "internal": True, **newer}, {"id": 21, "system": True, **newer}]
            if page == 2:
                return [{"id": 20, **newer}, {"id": 19, **old_fields}]
            raise AssertionError("notes older than the cursor should not be fetched")
        if unavailable:
            unavailable = False
            raise GitLabHTTPError("rate limited", 429)
        if page == 1:
            return [{"id": 17, "state": "closed", **fields},
                    {"id": 18, "state": "reopened", **newer}]
        return [{"id": 16, "state": "closed", **old_fields}]

    monkeypatch.setattr(feed, "gitlab_request", request)
    feed.sync(h.ctx, EPOCH)
    assert [e["noteId"] for e in unread(h, owner)] == [20]
    # Authentication and acknowledgement are independent of the importer.
    assert h.client.get(UNREAD).status_code == 401
    old_id = unread(h, owner)[0]["id"]
    assert h.client.post(UNREAD + "/read", headers=other["headers"], json={"ids": [old_id]}).status_code == 200
    assert len(unread(h, owner)) == 1
    assert h.client.post(UNREAD + "/read", headers=owner["headers"], json={"ids": [old_id]}).status_code == 200

    moment += timedelta(minutes=30)
    feed.sync(h.ctx, EPOCH)
    assert [e["kind"] for e in unread(h, owner)] == ["reopened", "closed"]
    assert not unread(h, other)
    assert not h.events_for(other, CHANGED)
    assert len(h.events_for(owner, CHANGED)) == 4
    # The failed run did not advance the cursor.
    issue_requests = [params for path, page, params in calls if path.endswith("/issues") and page == 1]
    assert [query["updated_after"] for query in issue_requests] == [[EPOCH.isoformat(timespec="microseconds")]] * 2

    # Restart or replay an overlapping window without re-creating acknowledged updates.
    moment += timedelta(minutes=30)
    feed.sync(h.ctx, moment)
    assert [e["kind"] for e in unread(h, owner)] == ["reopened", "closed"]
    issue_requests = [params for path, page, params in calls if path.endswith("/issues") and page == 1]
    assert issue_requests[-1]["updated_after"] == [(moment - timedelta(minutes=35)).isoformat(timespec="microseconds")]
    assert len(h.events_for(owner, CHANGED)) == 4

    settings(h, gitlab_project_path="kwork/another-project")
    assert not unread(h, owner)
