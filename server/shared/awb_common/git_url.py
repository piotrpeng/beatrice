"""Identity of a registered Git repository across clone URL formats."""

from __future__ import annotations

import re
from urllib.parse import unquote, urlsplit

_DEFAULT_PORTS = {"http": 80, "https": 443, "ssh": 22, "git": 9418}
_SCP_PATH = re.compile(r"(?:[^@/\s]+@)?(\[[0-9a-fA-F:]+\]|[^:/\s]+):(.+)")


def git_repository_identity(url: str) -> tuple[str, int | None, str] | None:
    value = url.strip()
    port = None
    scp = _SCP_PATH.fullmatch(value) if "://" not in value else None
    if scp:
        host, path = scp.groups()
        host = host.removeprefix("[").removesuffix("]")
    else:
        try:
            parts = urlsplit(value)
            host = parts.hostname
            if parts.scheme not in _DEFAULT_PORTS or not host or parts.query or parts.fragment:
                return None
            port = parts.port
            if port == _DEFAULT_PORTS[parts.scheme]:
                port = None
            path = unquote(parts.path, errors="strict")
        except (ValueError, UnicodeDecodeError):
            return None
    path = path.strip("/")
    if path.lower().endswith(".git"):
        path = path[:-4]
    return (host.lower(), port, path) if path else None


def same_git_repository(left: str, right: str) -> bool:
    if left.rstrip("/") == right.rstrip("/"):
        return True
    identity = git_repository_identity(left)
    return identity is not None and identity == git_repository_identity(right)
