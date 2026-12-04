"""LDAP / AD 认证：查人、验密码、列目录。

配置存在控制面自己的 ``platform_settings``（键 ``auth.ldap``），不进 ``runtime.config``：
后者会下发到每台执行节点，绑定密码不该跟着走。
"""

from __future__ import annotations

from typing import Any, Callable

import ldap3
from ldap3.core.exceptions import LDAPException
from ldap3.utils.conv import escape_filter_chars
from ldap3.utils.dn import parse_dn

SETTINGS_KEY = "auth.ldap"
#: 定时同步的结果和「哪些账号是同步停用的」（AD 里恢复后只自动启用这些，不碰管理员手动停的）
SYNC_STATE_KEY = "auth.ldap.sync"
SYNC_INTERVAL_SEC = 15 * 60
TLS_MODES = ("none", "starttls", "ldaps")
#: 各文本项上限，和管理端 frontend/src/fieldLimits.ts 一致；DN、过滤器在复杂目录里可能很长，给足余量
TEXT_LIMITS = {"label": 100, "host": 255, "bind_dn": 1024, "search_base": 1024, "username_attr": 64, "mail_attr": 64,
               "filter": 2048}
DEFAULTS: dict[str, Any] = {
    "enabled": False,
    "label": "LDAP Server",
    "host": "",
    "port": 389,
    "tls": "none",
    "bind_dn": "",
    "bind_password": "",
    "search_base": "",
    "username_attr": "sAMAccountName",
    "mail_attr": "mail",
    "filter": "",
}
TIMEOUT_SEC = 5
#: AD userAccountControl 的「账号已停用」位
_UAC_DISABLED = 0x2


class LdapUnavailable(Exception):
    """连不上目录服务，或服务账号绑不上：和「密码错」区分开报。"""


def directory_manages_display_name(ldap_username: str | None, cfg: dict[str, Any] | None) -> bool:
    """绑了域账号、LDAP 又开着：显示名以 AD 为准，定时同步会把本地改的改回去，所以本地不让改。"""
    return bool(ldap_username) and isinstance(cfg, dict) and bool(cfg.get("enabled"))


def normalize(cfg: dict[str, Any]) -> dict[str, Any]:
    out = {**DEFAULTS, **{k: v for k, v in cfg.items() if k in DEFAULTS and v is not None}}
    out["enabled"] = bool(out["enabled"])
    out["port"] = int(out["port"])
    for key in ("label", "host", "bind_dn", "search_base", "username_attr", "mail_attr", "filter"):
        out[key] = str(out[key]).strip()
        if len(out[key]) > TEXT_LIMITS[key]:
            raise ValueError(f"{key} must be {TEXT_LIMITS[key]} characters or fewer")
    if out["tls"] not in TLS_MODES:
        raise ValueError(f"tls must be one of {', '.join(TLS_MODES)}")
    if not 0 < out["port"] < 65536:
        raise ValueError("port out of range")
    if out["filter"] and not (out["filter"].startswith("(") and out["filter"].endswith(")")):
        raise ValueError("filter must be wrapped in parentheses, e.g. (objectClass=user)")
    if out["enabled"]:
        for key in ("host", "bind_dn", "bind_password", "search_base", "username_attr"):
            if not out[key]:
                raise ValueError(f"{key} is required when LDAP is enabled")
    return out


def _server(cfg: dict[str, Any]) -> ldap3.Server:
    return ldap3.Server(
        cfg["host"], port=cfg["port"], use_ssl=cfg["tls"] == "ldaps",
        connect_timeout=TIMEOUT_SEC, get_info=ldap3.NONE,
    )


def _open(cfg: dict[str, Any], user: str, password: str) -> ldap3.Connection:
    """建连接并 bind；bind 失败返回未绑定的连接（``conn.bound`` 为 False）。"""
    conn = ldap3.Connection(
        _server(cfg), user=user, password=password,
        receive_timeout=TIMEOUT_SEC, raise_exceptions=False, read_only=True,
        # AD 会给 DomainDnsZones 之类回引用，追过去只会多等超时
        auto_referrals=False,
    )
    if cfg["tls"] == "starttls":
        conn.open()
        conn.start_tls()
    conn.bind()
    return conn


#: 测试替身入口：单测用 ldap3 的 MOCK_SYNC 连接替换它
connect: Callable[[dict[str, Any], str, str], ldap3.Connection] = _open


def _service_conn(cfg: dict[str, Any]) -> ldap3.Connection:
    try:
        conn = connect(cfg, cfg["bind_dn"], cfg["bind_password"])
    except LDAPException as exc:
        raise LdapUnavailable(f"cannot reach LDAP server: {exc}") from exc
    if not conn.bound:
        raise LdapUnavailable(f"service account bind failed: {conn.result.get('description')}")
    return conn


def _filter(cfg: dict[str, Any], value: str) -> str:
    # 只要人：AD 的组也有 sAMAccountName，不加这条会把内置安全组当成人列出来、能被开号
    return f"(&(objectClass=person){cfg['filter']}({cfg['username_attr']}={value}))"


def _ou_path(dn: str) -> str:
    """DN 里的 OU 从上往下拼成「总部/研发部」。"""
    try:
        parts = parse_dn(dn)
    except LDAPException:
        return ""
    return "/".join(value for attr, value, _sep in reversed(parts) if attr.upper() == "OU")


def _entry(cfg: dict[str, Any], raw: dict[str, Any]) -> dict[str, Any] | None:
    attrs = raw.get("attributes") or {}

    def first(name: str) -> str:
        value = attrs.get(name)
        if isinstance(value, list):
            value = value[0] if value else ""
        return str(value or "")

    username = first(cfg["username_attr"])
    # AD 的计算机账号也是 user 类，名字以 $ 结尾，不是人
    if not username or username.endswith("$"):
        return None
    uac = first("userAccountControl")
    display = first("displayName") or first("cn") or username
    return {
        "ldap_username": username.lower(),
        # 目录里常是小写登录名（cn 就是 sAMAccountName）：首字母大写，同步按这个值比对就不会改回去
        "display_name": display[:1].upper() + display[1:],
        "mail": first(cfg["mail_attr"]) if cfg["mail_attr"] else "",
        "dn": raw.get("dn") or "",
        "department": first("department"),
        "ou": _ou_path(raw.get("dn") or ""),
        "disabled": bool(uac.isdigit() and int(uac) & _UAC_DISABLED),
    }


def _attrs(cfg: dict[str, Any]) -> list[str]:
    return [a for a in (cfg["username_attr"], cfg["mail_attr"], "displayName", "cn", "department", "userAccountControl") if a]


def find(cfg: dict[str, Any], username: str) -> dict[str, Any] | None:
    conn = _service_conn(cfg)
    try:
        conn.search(cfg["search_base"], _filter(cfg, escape_filter_chars(username)), attributes=_attrs(cfg),
                    size_limit=2)
        entries = [e for e in (_entry(cfg, r) for r in conn.response or [] if r.get("type") == "searchResEntry") if e]
    finally:
        conn.unbind()
    # 重名说明过滤条件没框住，宁可拒绝也不随便挑一个
    return entries[0] if len(entries) == 1 else None


def authenticate(cfg: dict[str, Any], username: str, password: str) -> dict[str, Any] | None:
    """用户名 + 密码过目录服务。密码错 / 查无此人返回 None，服务不可用抛 LdapUnavailable。"""
    # 空密码的 simple bind 在 AD 上是「匿名登录成功」，必须先挡
    if not password or not username:
        return None
    entry = find(cfg, username)
    if entry is None or entry["disabled"]:
        return None
    try:
        conn = connect(cfg, entry["dn"], password)
    except LDAPException as exc:
        raise LdapUnavailable(f"cannot reach LDAP server: {exc}") from exc
    try:
        return entry if conn.bound else None
    finally:
        conn.unbind()


def directory(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """目录里所有人（分页取完）。"""
    conn = _service_conn(cfg)
    try:
        raw = conn.extend.standard.paged_search(
            cfg["search_base"], _filter(cfg, "*"), attributes=_attrs(cfg), paged_size=500, generator=False,
        )
        entries = [e for e in (_entry(cfg, r) for r in raw or [] if r.get("type") == "searchResEntry") if e]
    finally:
        conn.unbind()
    return sorted(entries, key=lambda e: e["ldap_username"])
