from __future__ import annotations

import base64
import json
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from awb_common import json_codec


NODE_ACCESS_AUDIENCE = "node-access"
NODE_ADMIN_AUDIENCE = "node-admin"
#: 管理者代数字员工操作工位的票：只认文件和终端接口，见 ADR-0028。单独一个 audience，
#: 换票、登出和其它节点接口按 node-access 验票，天然不认它。
NODE_WORKSPACE_AUDIENCE = "node-workspace"
NODE_CHAT_FILES_AUDIENCE = "node-chat-files"
NODE_DESKTOP_HOST_FILE_AUDIENCE = "node-desktop-host-file"
TOKEN_ISSUER = "kwork-control-plane"
TOKEN_VERSION = 1


class NodeTokenError(ValueError):
    code = "node_token_invalid"


def _b64encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _b64decode(value: str) -> bytes:
    try:
        return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except (ValueError, TypeError) as exc:
        raise NodeTokenError("invalid base64 token segment") from exc


def generate_private_key_pem() -> bytes:
    key = Ed25519PrivateKey.generate()
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )


def load_or_create_private_key(path: Path) -> Ed25519PrivateKey:
    path = Path(path)
    if path.exists():
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise NodeTokenError("configured key is not an Ed25519 private key")
        return key
    path.parent.mkdir(parents=True, exist_ok=True)
    pem = generate_private_key_pem()
    try:
        path.write_bytes(pem)
        path.chmod(0o600)
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return serialization.load_pem_private_key(pem, password=None)


def load_private_key_pem(pem: str | bytes) -> Ed25519PrivateKey:
    raw = pem.encode("utf-8") if isinstance(pem, str) else pem
    key = serialization.load_pem_private_key(raw, password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise NodeTokenError("configured key is not an Ed25519 private key")
    return key


@dataclass(frozen=True)
class NodeTokenSigner:
    private_key: Ed25519PrivateKey
    issuer: str = TOKEN_ISSUER

    @property
    def public_key_pem(self) -> str:
        return self.private_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("ascii")

    @property
    def verifier(self) -> "NodeTokenVerifier":
        """同一把密钥的验签侧。

        控制面自己签票又自己验票（换票、登出），没有理由再走一遍公钥文件——
        直接拿手里这把私钥派生的公钥建一个 verifier，省掉一处「公钥文件配错了」
        的可能。
        """
        return NodeTokenVerifier(self.private_key.public_key(), issuer=self.issuer)

    def issue_access_token(
        self,
        *,
        user_id: str,
        node_id: str,
        ttl_seconds: int,
        assignment_revision: int = 1,
        session_epoch: int = 1,
        now: int | None = None,
    ) -> tuple[str, int]:
        if assignment_revision < 1:
            raise ValueError("assignment_revision must be positive")
        if session_epoch < 1:
            raise ValueError("session_epoch must be positive")
        return self._issue(
            audience=NODE_ACCESS_AUDIENCE,
            subject=user_id,
            node_id=node_id,
            extra_claims={
                "assignment_revision": assignment_revision,
                "session_epoch": session_epoch,
            },
            ttl_seconds=ttl_seconds,
            now=now,
        )

    def issue_workspace_token(
        self,
        *,
        user_id: str,
        actor_id: str,
        node_id: str,
        ttl_seconds: int,
        assignment_revision: int,
        session_epoch: int,
        now: int | None = None,
    ) -> tuple[str, int]:
        """``user_id`` 是数字员工，``actor_id`` 是拿着这张票操作它工位的人。"""
        if not actor_id:
            raise ValueError("actor_id required")
        if assignment_revision < 1:
            raise ValueError("assignment_revision must be positive")
        if session_epoch < 1:
            raise ValueError("session_epoch must be positive")
        return self._issue(
            audience=NODE_WORKSPACE_AUDIENCE,
            subject=user_id,
            node_id=node_id,
            extra_claims={
                "actor": actor_id,
                "assignment_revision": assignment_revision,
                "session_epoch": session_epoch,
            },
            ttl_seconds=ttl_seconds,
            now=now,
        )

    def issue_chat_files_token(
        self, *, user_id: str, actor_id: str, node_id: str, chat_id: str, root: str,
        ttl_seconds: int, assignment_revision: int, session_epoch: int, now: int | None = None,
    ) -> tuple[str, int]:
        import posixpath
        if not actor_id or not chat_id or not user_id:
            raise ValueError("user_id, actor_id and chat_id required")
        if (not root.startswith("/") or posixpath.normpath(root) != root
                or not root.endswith("/tmp/chats/" + chat_id)):
            raise ValueError("invalid chat files root")
        if assignment_revision < 1 or session_epoch < 1:
            raise ValueError("assignment_revision and session_epoch must be positive")
        return self._issue(
            audience=NODE_CHAT_FILES_AUDIENCE, subject=user_id, node_id=node_id,
            extra_claims={"actor": actor_id, "chat_id": chat_id, "root": root, "scope": "chat_files",
                          "assignment_revision": assignment_revision, "session_epoch": session_epoch},
            ttl_seconds=ttl_seconds, now=now,
        )

    def issue_desktop_host_file_token(
        self, *, user_id: str, node_id: str, run_id: str, call_id: str, path: str, mode: str,
        overwrite: bool, ttl_seconds: int,
    ) -> tuple[str, int]:
        return self._issue(
            audience=NODE_DESKTOP_HOST_FILE_AUDIENCE, subject=user_id, node_id=node_id,
            extra_claims={"run_id": run_id, "call_id": call_id, "path": path, "mode": mode, "overwrite": overwrite},
            ttl_seconds=ttl_seconds,
            now=None,
        )

    def issue_admin_token(self, *, node_id: str, ttl_seconds: int, now: int | None = None) -> tuple[str, int]:
        return self._issue(
            audience=NODE_ADMIN_AUDIENCE,
            subject="control-plane",
            node_id=node_id,
            extra_claims=None,
            ttl_seconds=ttl_seconds,
            now=now,
        )

    def _issue(
        self,
        *,
        audience: str,
        subject: str,
        node_id: str,
        extra_claims: dict[str, Any] | None,
        ttl_seconds: int,
        now: int | None,
    ) -> tuple[str, int]:
        if ttl_seconds <= 0:
            raise ValueError("ttl_seconds must be positive")
        issued_at = int(time.time() if now is None else now)
        expires_at = issued_at + int(ttl_seconds)
        header = {"alg": "EdDSA", "typ": "BNT", "v": TOKEN_VERSION}
        claims = {
            "iss": self.issuer,
            "aud": audience,
            "sub": subject,
            "node_id": node_id,
            "iat": issued_at,
            "exp": expires_at,
            "jti": uuid.uuid4().hex,
        }
        if extra_claims:
            claims.update(extra_claims)
        encoded_header = _b64encode(json.dumps(header, sort_keys=True, separators=(",", ":")).encode("utf-8"))
        encoded_claims = _b64encode(json.dumps(claims, sort_keys=True, separators=(",", ":")).encode("utf-8"))
        signing_input = f"{encoded_header}.{encoded_claims}".encode("ascii")
        signature = _b64encode(self.private_key.sign(signing_input))
        return f"{encoded_header}.{encoded_claims}.{signature}", expires_at


@dataclass(frozen=True)
class NodeTokenVerifier:
    public_key: Ed25519PublicKey
    issuer: str = TOKEN_ISSUER
    clock_skew_seconds: int = 30

    @classmethod
    def from_pem(cls, pem: str | bytes, **kwargs: Any) -> "NodeTokenVerifier":
        raw = pem.encode("utf-8") if isinstance(pem, str) else pem
        key = serialization.load_pem_public_key(raw)
        if not isinstance(key, Ed25519PublicKey):
            raise NodeTokenError("configured key is not an Ed25519 public key")
        return cls(key, **kwargs)

    def verify_access_token(self, token: str, *, node_id: str, now: int | None = None) -> dict[str, Any]:
        """节点侧验票：额外钉住 ``node_id``——票只对签发时绑的那台节点有效。"""
        claims = self._verify(token, audience=NODE_ACCESS_AUDIENCE, node_id=node_id, now=now)
        self._require_access_claims(claims)
        return claims

    def verify_workspace_token(self, token: str, *, node_id: str, now: int | None = None) -> dict[str, Any]:
        claims = self._verify(token, audience=NODE_WORKSPACE_AUDIENCE, node_id=node_id, now=now)
        self._require_access_claims(claims)
        if not isinstance(claims.get("actor"), str) or not claims["actor"]:
            raise NodeTokenError("workspace token has no actor")
        return claims

    def verify_chat_files_token(self, token: str, *, node_id: str, now: int | None = None) -> dict[str, Any]:
        import posixpath
        claims = self._verify(token, audience=NODE_CHAT_FILES_AUDIENCE, node_id=node_id, now=now)
        self._require_access_claims(claims)
        if any(not isinstance(claims.get(k), str) or not claims[k] for k in ("actor", "chat_id", "root", "sub")):
            raise NodeTokenError("chat files token has missing claims")
        root = claims["root"]
        if (claims.get("scope") != "chat_files" or not root.startswith("/")
                or posixpath.normpath(root) != root or not root.endswith("/tmp/chats/" + claims["chat_id"])):
            raise NodeTokenError("chat files token has invalid scope or root")
        return claims

    def verify_desktop_host_file_token(self, token: str, *, node_id: str, mode: str) -> dict[str, Any]:
        claims = self._verify(token, audience=NODE_DESKTOP_HOST_FILE_AUDIENCE, node_id=node_id, now=None)
        if claims.get("mode") != mode or any(
            not isinstance(claims.get(key), str) or not claims[key] for key in ("sub", "run_id", "call_id", "path")
        ):
            raise NodeTokenError("invalid desktop host file permission")
        return claims

    def verify_user_token(
        self,
        token: str,
        *,
        now: int | None = None,
        allow_expired_seconds: int = 0,
    ) -> dict[str, Any]:
        """控制面侧验票（换票 / 登出）：只认签名与声明，**不绑 node_id**。

        跨节点迁移后客户端手里那枚票还绑在旧节点上，而它要换的是新节点的票；
        换票这一步要是按 ``node_id`` 卡，每次迁移都会退化成「要求重新登录」。
        所以这里只验签名、签发方、audience 与有效期，续期宽限交给调用方。
        """
        claims = self._verify(
            token,
            audience=NODE_ACCESS_AUDIENCE,
            node_id=None,
            now=now,
            allow_expired_seconds=allow_expired_seconds,
        )
        self._require_access_claims(claims)
        return claims

    def verify_admin_token(self, token: str, *, node_id: str, now: int | None = None) -> dict[str, Any]:
        return self._verify(token, audience=NODE_ADMIN_AUDIENCE, node_id=node_id, now=now)

    @staticmethod
    def _require_access_claims(claims: dict[str, Any]) -> None:
        if not isinstance(claims.get("assignment_revision"), int) or claims["assignment_revision"] < 1:
            raise NodeTokenError("node access token has invalid assignment revision")
        if not isinstance(claims.get("session_epoch"), int) or claims["session_epoch"] < 1:
            raise NodeTokenError("node access token has invalid session epoch")

    def _verify(
        self,
        token: str,
        *,
        audience: str,
        node_id: str | None,
        now: int | None,
        allow_expired_seconds: int = 0,
    ) -> dict[str, Any]:
        parts = token.split(".")
        if len(parts) != 3:
            raise NodeTokenError("malformed node token")
        encoded_header, encoded_claims, encoded_signature = parts
        try:
            header = json_codec.loads(_b64decode(encoded_header))
            claims = json_codec.loads(_b64decode(encoded_claims))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise NodeTokenError("invalid node token JSON") from exc
        if header != {"alg": "EdDSA", "typ": "BNT", "v": TOKEN_VERSION}:
            raise NodeTokenError("unsupported node token header")
        try:
            self.public_key.verify(
                _b64decode(encoded_signature),
                f"{encoded_header}.{encoded_claims}".encode("ascii"),
            )
        except InvalidSignature as exc:
            raise NodeTokenError("invalid node token signature") from exc
        required = {"iss", "aud", "sub", "node_id", "iat", "exp", "jti"}
        if not isinstance(claims, dict) or not required.issubset(claims):
            raise NodeTokenError("node token is missing required claims")
        current = int(time.time() if now is None else now)
        if claims["iss"] != self.issuer or claims["aud"] != audience:
            raise NodeTokenError("node token issuer or audience mismatch")
        if node_id is not None and claims["node_id"] != node_id:
            raise NodeTokenError("node token is bound to another node")
        if not isinstance(claims["iat"], int) or not isinstance(claims["exp"], int):
            raise NodeTokenError("node token timestamps must be integers")
        if claims["iat"] > current + self.clock_skew_seconds:
            raise NodeTokenError("node token is not active yet")
        if claims["exp"] <= current - self.clock_skew_seconds - max(0, allow_expired_seconds):
            raise NodeTokenError("node token has expired")
        return claims
