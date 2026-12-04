"""账号口令的哈希与校验（scrypt，绝不落明文）。

控制面的 `users` 和执行节点都要用，所以放在最底层：**不得** import
`awb_common.store.*` 或 `awb_cp.*`。
"""

from __future__ import annotations

import hashlib
import hmac
import secrets

_SCRYPT_N = 2 ** 14
_SCRYPT_R = 8
_SCRYPT_P = 1


def hash_password(plaintext: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(
        plaintext.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${dk.hex()}"


def verify_password_hash(stored: str, plaintext: str) -> bool:
    try:
        scheme, n_s, r_s, p_s, salt_hex, hash_hex = stored.split("$", 5)
    except ValueError:
        return False
    if scheme != "scrypt":
        return False
    try:
        n, r, p = int(n_s), int(r_s), int(p_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
    except ValueError:
        return False
    try:
        dk = hashlib.scrypt(
            plaintext.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(dk, expected)


def new_initial_password() -> str:
    """建号/重置时系统生成的一次性初始密码（~16 字符，只展示一次）。"""
    return secrets.token_urlsafe(12)
