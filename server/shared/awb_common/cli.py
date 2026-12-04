"""两个角色共用的命令行入口。

``python -m awb_cp`` / ``python -m awb_node`` 各自调 run()，把自己的
app 工厂传进来；参数解析、settings 装载和 uvicorn 起服都在这里。
"""

from __future__ import annotations

import argparse
import sys
from typing import Any, Callable

from .config import Settings, load_settings
from .logging_setup import configure_logging
from .roles import normalize_role


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Kwork Server")
    parser.add_argument("--config", default=None, help="TOML config path")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--data-dir", default=None)
    parser.add_argument("--admin-token", default=None)
    return parser


def run(
    app_factory: Callable[[Settings], Any],
    *,
    role: str,
    argv: list[str] | None = None,
) -> None:
    """起一个角色的服务。role 是入口自报的身份，与配置不符直接拒绝启动。"""
    args = build_arg_parser().parse_args(argv)
    settings = load_settings(
        args.config,
        data_dir=args.data_dir,
        admin_token=args.admin_token,
        host=args.host,
        port=args.port,
    )
    configured = normalize_role(getattr(settings, "role", role))
    if configured != role:
        # 用错入口起服会静默跑成另一个角色，这里直接拦死。
        print(
            f"refusing to start: entry point is {role} but AWB_ROLE/config says {configured}",
            file=sys.stderr,
        )
        raise SystemExit(2)
    app = app_factory(settings)
    try:
        import uvicorn
    except ImportError as e:
        print("uvicorn required: pip install -r server/requirements.txt", file=sys.stderr)
        raise SystemExit(1) from e
    # 先把 root logger 配好，再起服。uvicorn 默认只配自己那三个 logger，
    # root 是空的，awb.* 的 log.info 一条都出不来（见 logging_setup 模块注释）。
    configure_logging(settings, role)
    print(
        f"kwork {role} listening on http://{settings.host}:{settings.port} "
        f"data={settings.data_dir}",
        flush=True,
    )
    # log_config=None：让 uvicorn 不要装它自己的 handler，全部汇进我们配的 root，
    # 否则启动横幅和访问日志会与 awb.* 两种格式并存。
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_config=None,
        log_level=str(getattr(settings, "log_level", "info") or "info"),
    )


def create_app(settings: Settings) -> Any:
    """按 settings.role 建对应角色的 app。

    只给测试和 smoke 用——真实启动走 ``python -m awb_cp`` / ``python -m awb_node``，
    各自的 __main__ 直接调自己的工厂。这里的 import 放在函数里，common 才不会
    反过来依赖两个角色包。
    """
    role = normalize_role(getattr(settings, "role", "execution-node"))
    if role == "control-plane":
        from awb_cp.app import create_control_plane_app

        return create_control_plane_app(settings)

    from awb_node.app import create_execution_node_app

    return create_execution_node_app(settings)
