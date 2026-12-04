# ADR-0004：kwork_ssh —— Server 上 Claude 的按用户隔离 SSH 工具

- 状态：Accepted
- 日期：2026-08-20
- 相关：ADR-0003（远程模型采用应用协议，非 SSH 主路径）

## 背景

AWB/Kwork 的 Claude 住在 Execution Node（operator bwrap sandbox），远程经应用协议
（Token + HTTP/WS + cc-mgr）。用户希望 Server 上的 Claude 能对**业务机**执行命令。

ADR-0003 已否的是「以 SSH 远程工作区作为会话主路径」。本 ADR 不推翻它：
SSH 只作为**会话内工具**，让 operator 的 Claude 对**该用户自己登记过**的主机执行命令。

## 决策

1. **新增 `kwork_ssh` MCP 工具**（Node + ssh2，stdio 注入 cc-mgr），入口只暴露
   `list_tools` + `call_tool`，具体工具在内部注册表里：`ssh_list_hosts` /
   `ssh_host_status` / `ssh_exec`，以及远程文件面 `ssh_list` / `ssh_glob` /
   `ssh_read` / `ssh_write` / `ssh_edit` / `ssh_grep` / `ssh_upload` / `ssh_download`。
2. **主机与私钥按 operator 隔离**，存该用户的 HOME：`/data/operators/<user>/home/.ssh/`
   （`hosts.json` + `keys/<id>`），Server 以 `ctx.operator` 作用域读写，不存在全局共享表。
3. **连接从 Execution Node、以当前 operator 身份出去**，不从用户电脑出；桌面不持有
   私钥，也不把 desktop 连接池经 `host.docker.internal` 注入 AWB 会话。
4. **认证支持密钥或密码**。密码明文存在该 operator 的 `$HOME/.ssh/keys/<id>`，权限 600，list 接口不返回。不让模型手拼 `ssh`：镜像不把裸 `ssh` 放进 Claude PATH。
5. `ssh_exec` 走现有 MCP 审批；`list_tools`/`ssh_list_hosts`/`ssh_host_status` 只读免批。
6. 同一进程内按 host 维护一个 ssh2 连接池（含一条复用的 SFTP 通道），MCP 工具和
   桌面 UI 的远程文件操作共用；空闲回收，掉线自动重连重试一次。文件树逐目录
   请求不再每次重握手，`$HOME/.ssh/known_hosts.json` 也只有一个写者。
7. 主机可登记为 `ssh://host/dir` 项目（`ssh_project_add/remove`），会话可绑定默认
   SSH 目标（`ssh_target_get/set`）。此类会话的 Claude 仍跑在 Execution Node 的
   scratch 工作区里，只是用 `kwork_ssh` 去操作那台远程机器。
8. 远程文件树与编辑器走 `ssh_fs_*` RPC；交互终端走节点 `WebSocket /ssh-term`。

## 后果

- Server 提供 `ssh_host_list/add/update/remove/test/secret` RPC（桌面设置面板与
  Claude 工具共享同一份 `$HOME/.ssh/hosts.json`）。
- 设置页产品模式由「读本机 ~/.ssh 的 RemoteSection」改为「远程主机」面板（读写 Server）。
- 隔离由 operator HOME + unix 用户 + bwrap 共同保证：用户 A 的机器/私钥，用户 B 看不见。

## 否决

- 以 SSH 远程工作区作为 AWB 会话主路径（ADR-0003 保持）。
- 把桌面 `maker-remote-ssh` / `cindy_ssh` 连接池经 `host.docker.internal` 注入 AWB。
- 镜像装裸 OpenSSH、让 Claude 自己拼 `ssh user@host`（绕过主机白名单、密钥/权限不可控）。
- 全节点一把共享业务机钥匙。
- ProxyJump 跳板、管理端预置主机模板。
