"""节点接入控制面的凭证：由节点自己生成并保管。

定位与 SSH 主机的 host key 相同：节点第一次起来时生成一枚随机凭证，写到自己的数据
目录并收紧权限；此后每次报到都带上它。管理端批准这台节点的自注册申请时，装的就是
它报上来的这一份的哈希——**明文从头到尾只存在于节点上**，控制面只在批准那一刻登记
一个 SHA-256，之后线下也取不回。

为什么不让控制面发一张票、运维抄进节点环境变量（改造前就是那样）：那张票是「人抄过
去的一串字符」，节点换机、卷重挂、备份回滚之后必然丢失，而票丢了的表现是「节点起不
来 / 一直 401」，得回到管理端删记录重建。改成节点自持之后，重装只是一条新的待审批
申请，管理员点一下就行，不需要任何人在两台机器之间搬字符串。

环境变量 ``AWB_NODE_CREDENTIAL`` 仍然优先，且是**唯一**能盖掉本地文件的方式：已经有
部署把它写死在 env 里，这条路径不能动；同时它也是「我要临时换一枚凭证」的显式开关。
"""

from __future__ import annotations

from awb_common.fs_identity import root_only

import os
import secrets
from pathlib import Path

#: 数据目录下这份凭证的文件名。
CREDENTIAL_FILE_NAME = "node-credential"

#: 与 ``new_opaque_token`` 同形的前缀，方便在日志里一眼认出这是什么东西。
_CREDENTIAL_PREFIX = "ncred_"

#: 数据目录写不进盘时现生成的临时凭证，按 data_dir 记在进程内——保证同一进程里
#: 之后的每次调用（含 create=False 的只读路径）拿到的都是同一枚，而不是每次都
#: 现造一个新的、谁都对不上的值。
_ephemeral_credentials: dict[str, str] = {}


def credential_path(data_dir: Path | str) -> Path:
    return Path(data_dir) / CREDENTIAL_FILE_NAME


@root_only


def read_credential(data_dir: Path | str) -> str | None:
    """读本机已有凭证；没有或读不出来都返回 None。"""
    path = credential_path(data_dir)
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


@root_only


def load_or_create_credential(data_dir: Path | str, *, log: object | None = None) -> str:
    """取本机凭证，没有就现生成一枚并落盘。

    并发安全靠 ``O_EXCL``：同一台节点上偶然起了两个进程时，只有先到的那个能创建成功，
    后到的读它写下的那一份，不会各拿一枚互相顶掉。
    """
    existing = read_credential(data_dir)
    if existing:
        return existing

    cache_key = str(Path(data_dir))
    cached = _ephemeral_credentials.get(cache_key)
    if cached:
        return cached

    path = credential_path(data_dir)
    value = _CREDENTIAL_PREFIX + secrets.token_urlsafe(32)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        # 0600：这份凭证等价于这台节点的身份，operator 用户不该读到。
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        # 另一个进程刚好抢先建好了，用它那份。
        return read_credential(data_dir) or value
    except OSError:
        # 落不了盘（只读挂载等）也得能起来报到：用一枚进程内的凭证，代价是控制面
        # 那边每次重启都要重新批准一次。宁可这样，也不要因为写不进文件就整个起不来。
        # 缓存住它：同一进程之后再取（含 create=False 的只读路径），必须拿到同一枚，
        # 否则鉴权比对的目标值每次都不一样，等于谁都对不上。
        if log is not None:
            getattr(log, "warning", lambda *_a, **_k: None)(
                "node credential could not be persisted at %s; falling back to an ephemeral one",
                path,
            )
        _ephemeral_credentials[cache_key] = value
        return value
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(value + "\n")
    return value


@root_only


def resolve_credential(settings: object, *, log: object | None = None, create: bool = True) -> str:
    """本进程该用的凭证：env 优先，其余走本地文件。

    ``create=False`` 用于**只读**调用方（节点管理接口的鉴权、命令行自查）——那些路径
    不该有「读一次就凭空造出一枚凭证」的副作用，凭证的生成只属于节点进程启动那一刻。
    """
    configured = str(getattr(settings, "node_credential", "") or "").strip()
    if configured:
        return configured
    data_dir = getattr(settings, "data_dir", Path("./data"))
    if not create:
        return read_credential(data_dir) or _ephemeral_credentials.get(str(Path(data_dir))) or ""
    return load_or_create_credential(data_dir, log=log)
