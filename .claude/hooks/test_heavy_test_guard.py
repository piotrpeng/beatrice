import pytest

from heavy_test_guard import reason

BLOCKED = [
    "cd server && python -m pytest -q -p no:cacheprovider",
    "cd server && python -m pytest -q tests/",
    "pytest -q",
    "sh -c 'pip install -q pytest httpx && python -m pytest -q -p no:cacheprovider'",
    "cd client && bun run test:all",
    "cd client && bun run test:unit",
    "cd client && bun run --filter '*' --if-present typecheck",
    "cd client && bun run --filter desktop typecheck",
    "cd client/apps/desktop && bun run typecheck",
    "bunx tsc --noEmit -p client/apps/desktop/tsconfig.json",
    "ACC_WEEKLY=1 ACC_CASE=D-75 bash acceptance/desktop_test.sh acceptance/desktop/x.spec.ts",
    "bash acceptance/ci/desktop_test.sh acceptance/desktop/x.spec.ts",
]

ALLOWED = [
    "cd server && python -m pytest -q -p no:cacheprovider tests/test_team_goals.py",
    "python -m pytest -q tests/team/",
    "python -m pytest -q scripts/test_upstream_gate.py",
    "python -m pytest 'tests/test_x.py::test_y'",
    "cd client && bun run --filter @cindy/maker-shared --if-present typecheck",
    "cd client/packages/maker-shared && bun run typecheck",
    "cd client/packages/maker-shared && bun run test:unit",
    "cd client && bunx vitest run apps/desktop/src/main/awb/ipc.test.ts",
    "ACC_CASE=D-12 bash acceptance/ci/desktop_test.sh acceptance/desktop/x.spec.ts",
    "grep -n pytest AGENTS.md",
    "ALLOW_FULL=1 sh -c 'cd server && python -m pytest -q -p no:cacheprovider'",
    "cd client && ALLOW_FULL=1 bun run --filter '*' --if-present typecheck",
]


@pytest.mark.parametrize("command", BLOCKED)
def test_blocked(command):
    assert reason(command, "/repo") is not None


@pytest.mark.parametrize("command", ALLOWED)
def test_allowed(command):
    assert reason(command, "/repo") is None


def test_typecheck_without_filter_in_client_cwd_is_blocked():
    assert reason("bun run typecheck", "/repo/client") is not None
