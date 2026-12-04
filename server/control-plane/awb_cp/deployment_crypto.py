"""安装凭据只由执行器解密；控制面只保存密文。"""
from __future__ import annotations

import base64
import os
from typing import Any

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from awb_common import json_codec


CONTEXT = b"kwork-node-deployment-v1"


def public_key(key: X25519PrivateKey) -> str:
    return base64.b64encode(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode()


def _key(private: X25519PrivateKey, peer: str) -> bytes:
    return HKDF(algorithm=SHA256(), length=32, salt=None, info=CONTEXT).derive(
        private.exchange(X25519PublicKey.from_public_bytes(base64.b64decode(peer, validate=True)))
    )


def seal(recipient: str, value: Any) -> dict[str, str]:
    ephemeral = X25519PrivateKey.generate()
    nonce = os.urandom(12)
    ciphertext = AESGCM(_key(ephemeral, recipient)).encrypt(nonce, json_codec.dump_bytes(value), CONTEXT)
    return {"ephemeral": public_key(ephemeral), "nonce": base64.b64encode(nonce).decode(),
            "ciphertext": base64.b64encode(ciphertext).decode(), "recipient": recipient}


def unseal(private: X25519PrivateKey, envelope: dict[str, str]) -> Any:
    if envelope["recipient"] != public_key(private):
        raise ValueError("执行器密钥不匹配，请恢复执行器数据卷")
    data = AESGCM(_key(private, envelope["ephemeral"])).decrypt(
        base64.b64decode(envelope["nonce"], validate=True),
        base64.b64decode(envelope["ciphertext"], validate=True), CONTEXT,
    )
    return json_codec.loads(data)
