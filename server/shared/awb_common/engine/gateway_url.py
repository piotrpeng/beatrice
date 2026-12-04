"""Resolve platform gateway endpoints using the configured path prefix."""

from urllib.parse import SplitResult, urlsplit, urlunsplit


def gateway_request_target(base: SplitResult, endpoint: str) -> str:
    path, _, query = endpoint.partition("?")
    prefix = base.path.rstrip("/")
    if prefix.endswith("/v1") and (path == "/v1" or path.startswith("/v1/")):
        prefix = prefix.removesuffix("/v1")
    path = f"{prefix}/{path.lstrip('/')}"
    query = "&".join(part for part in (base.query, query) if part)
    return f"{path}?{query}" if query else path


def gateway_endpoint(base_url: str, endpoint: str) -> str:
    base = urlsplit(base_url)
    path, _, query = gateway_request_target(base, endpoint).partition("?")
    return urlunsplit((base.scheme, base.netloc, path, query, ""))
