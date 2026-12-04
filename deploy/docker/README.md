# Docker 多节点联调

本目录用于启动一个 Control Plane 和两个 Execution Node。正式上线见 [`../../docs/ops/部署手册-生产总览.md`](../../docs/ops/部署手册-生产总览.md)。

> **这套 lab 跑在远程测试机上，不在本机。** 地址、登录、构建、数据见 [`开发手册-远程测试机.md`](../../docs/guides/开发手册-远程测试机.md)。

## 拓扑

```text
Kwork ──► Control Plane :8787
   ├────────► Execution Node A :8789
   └────────► Execution Node B :8790

Control Plane：账号、节点、归属、Admin Web、客户端发版
Execution Node：Claude、cc-mgr、终端、工作区、节点应急 API
```

CP 和每个节点在 `192.0.2.16:3306` 的 MySQL 实例中使用独立数据库。启动前把共享数据库的 CA 放到 `~/kwork-lab/mysql-224-ca.pem`。其他环境可通过 `AWB_MYSQL_HOST`、`AWB_MYSQL_PORT` 和 `AWB_LAB_MYSQL_CA_FILE` 指定连接。该目录是联调环境，不代表生产共享 MySQL 主机拓扑。Admin Web 只在 CP：`http://<AWB_LAB_HOST>:8787/admin/`。

**节点地址由 `AWB_LAB_HOST` 决定**（`.env.lab`）。客户端直连节点（`/cc-mgr`、`/fs/watch`），这个值必须是**桌面能访问的地址**：本机 lab 用 `127.0.0.1`，远程测试机用那台机器地址。填错的表现是「能登录、一发消息就连不上」。

## 准备

```bash
cp deploy/docker/.env.lab.example deploy/docker/.env.lab
```

配置至少包括：

- `AWB_LAB_HOST`（桌面访问 lab 用的地址；见上）
- CP `AWB_ADMIN_TOKEN` 和 Ed25519 签名密钥路径
- 每个节点的 `AWB_NODE_ID`、`AWB_NODE_PUBLIC_URL`
- 节点只读的 CP 公钥
- 各角色独立的 MySQL database
- 节点 Claude OAuth 或 Anthropic 网关配置

lab 用 `AWB_BOOTSTRAP_NODES_JSON` 在 CP 启动时把节点预注册好，所以 compose 里仍给每个节点写死了 `AWB_NODE_CREDENTIAL`——那是给 lab 用的固定值，省去每次重建都点一遍批准。生产不用这套：节点自己生成凭证、走管理端待审批（见 [`docs/ops/部署手册-生产-Node.md`](../../docs/ops/部署手册-生产-Node.md) 1.3 / 1.7），`AWB_NODE_CREDENTIAL` 不再是必填项。

## 启动

```bash
docker compose -f deploy/docker/docker-compose.yml \
  --env-file deploy/docker/.env.lab up --build -d

docker compose -f deploy/docker/docker-compose.yml ps
```

## 网络受限环境（远程测试机）

- **Docker Hub 不可达**：基础镜像从国内加速器拉再打规范 tag，见[远程测试机手册](../../docs/guides/开发手册-远程测试机.md)。
- **`Dockerfile.offline` 需已有基础镜像**：本机已有上一版 `awb-server:lab` 时，可从本地基础镜像重新复制当前代码和管理端产物，并从可访问的 pip 源补齐 Python 依赖（首次不适用）：

```bash
docker build -f deploy/docker/Dockerfile.offline --target control-plane \
  -t kwork-control-plane:lab .

docker build -f deploy/docker/Dockerfile.offline --target execution-node \
  -t kwork-execution-node:lab .

docker compose -f deploy/docker/docker-compose.yml \
  --env-file deploy/docker/.env.lab up --no-build -d
```

`Dockerfile.offline` 只用于内网开发和应急重建。生产发布仍使用正式 `Dockerfile` 的干净基础镜像。

## 验证

```bash
curl -fsS http://<AWB_LAB_HOST>:8787/health
curl -fsS http://<AWB_LAB_HOST>:8789/health
curl -fsS http://<AWB_LAB_HOST>:8790/health
```

预期：

- CP 返回 `role=control-plane`。
- 节点返回 `role=execution-node` 和各自 `node_id`。
- 两个节点出现在 CP Admin Web，心跳和资源状态正常。
- 节点 `/admin/`、`/auth/login`、`/client-updates/*` 返回 404。
- 用户在 CP 创建并手工指定节点后，Kwork 只输入账号密码即可登录并直连该节点。
- CP 发布的客户端版本可从 `/client-updates/*` 获取。

节点隔离检查：

```bash
docker exec -it awb-execution-node-a \
  bash /opt/awb/deploy/docker/verify_isolation.sh
```

## 注意

- CP 与各节点不得共用数据库或数据目录。
- 节点公开地址必须能被 Kwork 访问，不能填写 Docker service name。
- 单节点用户数不设产品限制，由管理员按资源情况手工分配。
- 节点不部署 Admin Web；节点故障在控制面 Admin Web 处理，控制面也不可用时按 [`排查手册`](../../docs/guides/排查手册.md) 在服务器上看日志。
- 生产环境不得使用 `.env.lab` 的示例密钥和密码。

## 节点部署使用 lab MySQL

与常驻 lab 共用 MySQL 时，以本地 MySQL 管理员导入
`provision-node-accounts.sql`。给专用建库账号授予 `bn\_%` 下的数据库权限、
两个过程的 `EXECUTE` 权限，并要求 TLS。账号来源限定为部署执行器所在的
网络。在 `admin_node_install_configure` 中设置 `mysql_account_routines: true`，
并提供节点可访问的 MySQL 地址、端口和 CA。
