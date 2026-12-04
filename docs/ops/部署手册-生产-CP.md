# Kwork 生产部署：Control Plane

启用「客户端发版 → 共享盘安装网段」时，发布新版客户端前先把完整安装包放入云桌面共享盘 `公共软件\AI\Kwork\`，并确认命中该网段的用户有读取权限。控制面只下发目录提示，不会迁移共享盘里的安装包。

CP 是控制面，管账号、节点归属、模型目录和客户端发版。共用前提（拓扑、MySQL、Nginx、验收总表）见 [生产部署总览](部署手册-生产总览.md)。

| 你的情况 | 跳到 |
|---|---|
| 全新机器第一次装 CP | 第 1 节 |
| 已有 CP，升级到新版本 | 第 2 节 |
| 在管理端安装、接管和升级 Node | 第 3 节，准备节点执行器与版本镜像 |

## 1. 全新机器部署

### 1.1 前置

- 共享 MySQL 上已建好 CP 库和账号，并执行过 `sql/init-schema-control.sql`（见[总览 3.1](部署手册-生产总览.md)）。
- 宿主 Nginx 已按[总览第 4 节](部署手册-生产总览.md)配好，反代到 `127.0.0.1:8788`。
- 镜像已 `docker load`。
- MySQL CA 已放到宿主，待挂进容器。
- MinIO 由现场配好，本手册不提供取值（见 1.2）。

### 1.2 环境变量

```dotenv
AWB_ROLE=control-plane
AWB_MYSQL_HOST=<共享MySQL私网地址>
AWB_MYSQL_PORT=3306
AWB_MYSQL_USER=kwork_cp
AWB_MYSQL_PASSWORD=<CP数据库密码>
AWB_MYSQL_DATABASE=kwork_control
AWB_CONTROL_MYSQL_DATABASE=kwork_control
AWB_MYSQL_SSL_CA=/run/secrets/mysql-ca.pem
AWB_DATA_DIR=/data
AWB_ADMIN_TOKEN=<CP Admin token>
AWB_PUBLIC_BASE_URL=http://kwork.example.com
AWB_TOKEN_SIGNING_PRIVATE_KEY=/data/signing/node-token.key
AWB_TOKEN_SIGNING_PUBLIC_KEY=/data/signing/node-token.pub
AWB_OBJECT_STORE_ENDPOINT=
AWB_OBJECT_STORE_ACCESS_KEY=
AWB_OBJECT_STORE_SECRET_KEY=
AWB_OBJECT_STORE_BUCKET=
AWB_OBJECT_STORE_SECURE=
```

`AWB_MYSQL_DATABASE` 与 `AWB_CONTROL_MYSQL_DATABASE` 都填 CP 库名，两个填同一个值。

`AWB_ADMIN_TOKEN` 是管理端登录口令，**自己生成、必须填**：

```bash
openssl rand -hex 32
```

生成后记下来，登录管理端需要它。**漏填的后果是它静默用镜像里的开发默认值 `admin-dev-token-change-me`**，等于管理端没有口令。填错或想换就改这个变量再重启容器。

`AWB_OBJECT_STORE_*` 五项是 MinIO 的连接信息，只有 CP 需要，Node 不用配。**生产 MinIO 已由现场配好，本手册留空、不提供取值**：沿用 CP 现有的配置，不要改动；拿不准时找配置 MinIO 的负责人确认。团队空间的附件、上传的项目压缩包、客户端安装包、Node 镜像包和头像图片都存在这个桶里，不放在 CP 的数据目录。

CP 每次启动都会先自检 MinIO：配置缺项、连不上或密钥不对、桶不存在又建不了、账号缺读写删权限，任何一项不满足 CP 都会直接退出，容器日志第一行写明是哪一项。看到容器起来就退出时，先 `docker logs` 看这一行。

### 1.3 容器要求

- 镜像 `kwork-control-plane:<版本>`。
- 数据目录挂到容器 `/data`（持久化，含签名密钥）。
- 容器能访问 MinIO 的地址和端口。
- MySQL CA 只读挂到 `/run/secrets/mysql-ca.pem`。
- 容器端口 `8788` **只绑宿主 `127.0.0.1:8788`**。
- 重启策略由运维按现场规范配置。

客户端发版的网段规则以控制面收到的来源 IP 为准。宿主 Nginx 经过 Docker 端口映射接入时，若容器看到的直接对端是 Docker 网关，在 CP 容器中将 Uvicorn 的 `FORWARDED_ALLOW_IPS` 设为该可信对端 IP。Nginx 直连回环时可沿用 Uvicorn 的回环默认值。只填写实际转发的可信对端，避免使用 `*`。启用网段规则前，从命中和未命中的实际客户端网络访问 `/client-updates/manifest-win32-x64.json`，分别确认响应包含 `sharedInstallPath` 和 `hotfix`。

首次启动后，CP 在数据目录生成 `signing/node-token.key`（私钥）和 `signing/node-token.pub`（公钥）。**私钥只留在 CP，永远不要拷出去**；公钥每台 Node 都要用，容器里它是 `/data/signing/node-token.pub`。安装执行器会自动下发公钥，见 [Node 篇](部署手册-生产-Node.md)。

### 1.4 验收

访问 `http://127.0.0.1:8788/ready`，应返回：

```json
{"status": "ready", "role": "control-plane", "dependencies": {...}}
```

不 ready 时 `dependencies` 会指出具体缺项：

| 键 | 含义 |
|---|---|
| `database` | 连不上 MySQL——查地址、账号、CA 挂载 |
| `signing_private_key` | `/data/signing/node-token.key` 不存在或不可读——查数据目录挂载与权限 |
| `signing_public_key` | 配了公钥路径但文件不在 |
| `object_store` | 连不上 MinIO——查地址、端口、网络和账号密钥；CP 启动时自检通过，运行中 MinIO 不可达也会变成这一项 |

就绪后登录管理端，在「节点」页确认节点列表可用，再按 [Node 篇](部署手册-生产-Node.md) 通过 SSH 向导安装第一台 Node。

## 2. 已有机器升级

本包支持从服务端 2.1.0 升级至 2.2.0。升级按[总览 3.2 的全平台顺序](部署手册-生产总览.md#32-存量升级)执行，由 CP、全部 Node 主机与 DBA 共同确认停写及一致备份。

CP 主机的操作：

1. `docker load -i images/kwork-control-plane-2.2.0.tar`，记录旧镜像 tag 和当前环境、挂载配置。
2. 暂停全平台用户访问和自动任务，停旧 CP；等待**全部 Node 同时停服**，逐台确认容器及 agent 子进程退出，DBA 确认所有应用库停止写入。
3. 在全平台持续停写期间，与全部 Node 一起备份：CP 的 `kwork_control`、持久化 `/data` 与 MinIO 专用桶必须来自同一停写时间点，并记录对应旧镜像 tag。没有可恢复的一致备份不要继续。
4. DBA 核对 `kwork_control` 为 v14、全部 Node 库为 v9。保持全平台停写，在控制面库执行本包的 `sql/alter-control-2.1.0-to-2.2.0.sql`，确认 `team_employees.instructions` 已是 `MEDIUMTEXT`。节点库无需执行 ALTER。
5. 用 `kwork-control-plane:2.2.0` 启动 CP，沿用原环境变量、挂载和端口，包括 MinIO 配置。仍保持用户访问关闭。按第 3 节准备同版本签名节点镜像和部署执行器。
6. 等 `/ready` 返回 `ready`，强刷管理端确认界面更新；核对模型分组、模型显示名、上下文窗口、辅助模型与手工模型仍在。全部新版 Node 启动、全平台验收通过后再恢复访问和自动任务。

注意事项：

- 数据目录 `/data` 必须沿用同一个卷。签名密钥在里面，换卷等于换了签发方，所有 Node 会验签失败。
- 客户端安装包、Node 镜像包、团队附件、头像图片和客户端上报的日志都在 MinIO 专用桶里，换桶、清桶等于丢这些数据；桶的备份由 MinIO 的运维负责。
- 搬进 MinIO 之后，`/data` 里原来的 `client-releases/`、`node-images/`、`team-blobs/`，以及各 Node `/data` 里的 `client-logs/` 不再被读取，也不会被自动删除。确认新版本验收通过、桶里数据齐全后再手动清理；要恢复旧版本时它们还要用。

需要恢复升级前现场时，保持用户访问关闭、停掉 CP 与全部 Node，由运维按恢复方案同时恢复第 3 步的全部数据库、各角色 `/data`、MinIO 专用桶和对应旧镜像，使用同一停写点的备份。

## 3. Node 部署执行器

节点的安装、接管、重装和镜像升级由执行器经 SSH 完成。执行器和 CP 使用同一个镜像，在 CP 主机单独启动容器。控制面保存任务与加密配置，执行器保存解密私钥、SSH 维护密钥与机器清单；CP 容器不挂载这些私钥。

### 3.1 准备（CP 主机，一次性）

1. 生成执行器令牌：`openssl rand -hex 32`。CP 的环境变量文件增加 `AWB_UPGRADER_TOKEN=<令牌>`，重启 CP；下方执行器容器填写同一个值。
2. 准备执行器持久数据卷，至少留出一个节点镜像及传输缓存的空间。数据卷内 `node-upgrader/deployment/` 保存凭据解密密钥、维护密钥、指纹和自动生成的清单，必须纳入备份并限制访问。
3. 执行器网络须能访问 CP、共享 MySQL 和待部署机器的 SSH。新节点的 SSH 凭据在管理端向导填写，不预先在节点安装软件或分发 SSH 公钥。
4. 已有执行器的 `inventory.ini`、密钥与 `known_hosts` 挂载保留，已有升级能力照常。节点通过管理端「接管已有节点」后，执行器使用自动维护的记录，不再要求运维为新增节点编辑清单。

### 3.2 随控制面安装和升级

控制面启动且 `/ready` 返回就绪后，在控制面主机上、解压后的发布包目录运行：

```bash
bash prepare-node-deployment.sh /path/to/control-plane.env
```

环境文件需包含与控制面一致的 `AWB_UPGRADER_TOKEN`。输入管理端口令后，脚本将本版签名节点镜像入库，用发布包内的 Compose 文件启动或更新同版本执行器。同一版本可重复运行。

执行器使用 `kwork-node-upgrader-data` 持久卷。已有执行器若由 `docker run` 管理，先确认原持久卷，并在无任务运行时删除旧容器、保留原数据卷，再切到 Compose。已有手工维护清单时，也要在 Compose 中挂回原清单目录并沿用原 `AWB_UPGRADER_DIR`。使用其他卷名时，将 Compose 文件中的卷名改成实际持有执行器身份的卷。

首次使用时，给上述命令加第二个参数，传入只允许运维读取的建库配置请求文件。之后每次加节点直接从「节点 → 添加节点」进入。

```json
{"method":"admin_node_install_configure","params":{"mysql_user":"<专用建库账号>","mysql_password":"<密码>","mysql_source":"<允许节点连接的来源>"}}
```

控制面对外地址、MySQL 主机、端口与 CA 默认沿用控制面现有配置。如果它们仅在控制面容器内可用，在 `params` 提供节点能访问的 `control_url`、`mysql_host`、`mysql_port` 或对应的 `mysql_ca`。节点 HTTPS 由现场入口管理。执行器失联时，在控制面主机查看执行器日志与持久卷。

## 4. 聊天工具渠道（可选）

数字员工接钉钉、泛微 E10 都是可选功能，默认关闭。不用就跳过本节，什么都不用配。要用时，先在管理端「平台设置 → 对外访问」填好对外访问地址，再到「平台设置 → 聊天工具渠道」打开对应平台。

### 4.1 钉钉

- CP 容器要能访问外网的 `api.dingtalk.com`（HTTPS 443）和钉钉 Stream 网关（`wss://`，地址由钉钉下发）。CP 主动连钉钉，钉钉不需要访问 CP。
- 需要代理时，给 CP 容器设 `HTTPS_PROXY`，连钉钉的长连接和开放平台接口会走它。成员发来的图片要从钉钉给的下载地址直接取，这一步不走代理，CP 要能直接访问外网（为了拦住指向内网的地址）。
- 应用要开通 `qyapi_chat_manage` 权限：群里 @ 机器人时要查它在群里的名字，好把 @ 去掉；没开也能用，界面上会提示。
- 每名数字员工对应钉钉开放平台上的一个企业内部应用：打开机器人能力，消息接收模式选 **Stream 模式**。员工所有者在客户端填 AppKey 和 AppSecret。

### 4.2 泛微 E10

- E10 要能访问 CP 的对外访问地址。机器人回调和桥接插件都由 E10 主动发起访问，CP 不会去连 E10。
- 在管理端「聊天工具渠道」填一个**泛微桥接令牌**（至少 16 位随机串）后，再打开泛微。
- 在 E10 二开服务里部署桥接插件。插件不在发布包里，源码在 Kwork 代码仓的 `deploy/weaver-bridge/secondev-kwork-bridge`，向研发要用 E10 二开 SDK 编译好的 jar，放进 `weaver-secondev-service`。配置项写在 `weaver-secondev-service.properties` 里，单机部署也可以用 JVM `-D` 参数传：

  | 配置项 | 填什么 |
  |---|---|
  | `kwork.bridge.url` | CP 的对外访问地址，例如 `https://kwork.example.com` |
  | `kwork.bridge.token` | 管理端填的泛微桥接令牌 |
  | `kwork.bridge.tenant-key` | E10 租户 key（上传文件用） |
  | `kwork.bridge.employee-id` | 可选。上传文件记在哪个 E10 用户名下，不填就记在提问的人名下 |

- 每名数字员工对应一个 E10 组织级机器人。在机器人设置里，「自定义回调」地址填 `<对外访问地址>/team/hooks/weaver/callback`，再设一个回调密钥（至少 8 位，每个机器人各用各的，不能重复）。员工所有者在客户端填机器人 Token 和这个回调密钥。
- 验收：插件启动后，日志里有 `kwork bridge starting`。客户端里数字员工的泛微连接显示「已连接」。如果显示「连接出错」，悬停能看到原因，一般是插件没有在轮询：查 `kwork.bridge.url` 能不能访问到，以及令牌是否一致。

## GitLab 反馈更新

控制面每半小时同步一次反馈项目的回复和状态变更，使用「平台设置 → GitLab 反馈」配置的地址、项目路径和 Project Access Token。控制面需要能访问该 GitLab 地址。

用 Kwork 提交一条测试反馈，在 GitLab 添加可见回复。下一次同步后，提交者的「问题反馈」会出现未读提示。关闭后重新打开该 Issue，可分别验证状态提醒。反馈表结构包含在控制面的初始化和升级 SQL 中。
