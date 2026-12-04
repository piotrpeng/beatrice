# server/

Kwork Server — FastAPI application protocol（HTTP/WS + Bearer token）。

元数据：**MySQL**。文件树：`data_dir/operators/<name>/`。

## Quick start

```bash
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
pip install -r requirements.txt
PYTHONPATH=shared:control-plane python -m awb_cp --data-dir ../data --port 8788
# Admin SPA: http://127.0.0.1:8788/admin/
```

## Smoke

```bash
python tests/smoke_fs.py                    # SMOKE_FS_OK
python -m pytest tests/test_isolation.py       # OS isolation unit
python -m pytest tests/test_fs_isolation.py
python -m pytest tests/test_admin_isolation.py
# 仓库根总闸：
# bash scripts/smoke/smoke_mvp_all.sh
```

## Product chat

- 产品聊天走 cc-mgr（Kwork 桌面 `remoteCcQueryFactory` + Server 托管 daemon）。

## Layout

```text
server/
  control-plane/
    frontend/           Admin Web（React）；bun run build → awb_cp/static/admin/
    awb_cp/
      app.py            CP 应用：/health /auth /admin /client-updates /internal 代理
      service.py        登录、Control session、节点归属
      control_store.py  控制面 MySQL
      model_catalog.py  模型目录快照
      client_release.py 客户端发版与热更
      static/admin/     前端构建产物（只有 CP 镜像里有）
  execution-node/
    awb_node/
      app.py            Node 应用
      rpc.py            whoami / workspace_* / fs_* / session_*
      workspace/        Personal Root / workspace 沙箱、文件监听、命令执行、worktree
      session/          cc-mgr host、终端、workflow 进度
      git/              审查面板的 git 执行、状态、探针与证据
      tools/            MCP 工具服务端（kwork_ssh、kwork_issue）
      agent.py resources.py secret_filter.py model_oneshot.py
  shared/awb_common/
      config.py auth.py store.py isolation.py ownership.py resume_id.py
      roles.py          CP / Node 角色判定与路由可用性
      cli.py            两个角色共用的命令行入口
      node_tokens.py node_ops.py
      admin/            建号 + OS provision、平台设置、客户端日志上报
      engine/           订阅/网关认证、模型 catalog、网关本地代理
      quota/            disk.py 磁盘配额 / token.py 订阅 token 预算
      libexec/          以 operator 身份跑的辅助脚本
  tests/                全部 Python 用例 + smoke_fs
```

两个角色各有自己的启动入口：`python -m awb_cp`、`python -m awb_node`。
`AWB_ROLE` 仍要设对——入口自报的角色与配置不符会直接拒绝启动，避免用错
入口静默跑成另一个角色。

PYTHONPATH 要带上 `shared` 和本角色那一层，例如节点：
`PYTHONPATH=shared:execution-node python -m awb_node`。

## 谁跑在哪

| | Control Plane | Execution Node |
|---|---|---|
| 应用 | `awb_cp/app.py` | `awb_node/app.py` |
| 后端包 | `awb_cp/` | `awb_node/` |
| 前端 | `control-plane/frontend/` | 无 |

`shared/awb_common/` 两个角色都加载；镜像只拷本角色那一个包，所以 CP 镜像里
没有 `awb_node`，Node 镜像里也没有 `awb_cp`。

## 运维注意

- 建号默认：目录树 +（Linux）OS 用户 + 一次性初始密码
- 工作区写入/导入 chown 为 operator，避免 Claude 写到错误 HOME
- 审计子系统已移除；限流 / 吊销仍在
- 架构与数据归属：[`../docs/guides/多节点统一管理架构.md`](../docs/guides/多节点统一管理架构.md)
- 生产部署：[`../docs/ops/部署手册-生产总览.md`](../docs/ops/部署手册-生产总览.md)
