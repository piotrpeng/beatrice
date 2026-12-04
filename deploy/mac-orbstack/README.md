# Kwork Apple Silicon (OrbStack) 内网单机部署

适用于 Apple Silicon Mac（M 系列芯片 + OrbStack）在局域网内自托管整套 Kwork（Control Plane + Execution Node + MySQL 8.0 + MinIO）。

## 1. 首次启动

在仓库根目录执行：

```bash
cd deploy/mac-orbstack
cp .env.example .env
# 填入随机强口令（或使用一键生成命令）
docker compose up --build -d
```

## 2. 常用地址

- **桌面客户端服务器地址**：`http://<AWB_HOST>:8787`
- **网页管理端**：`http://<AWB_HOST>:8787/admin/`（使用 `.env` 中的 `AWB_ADMIN_TOKEN` 登录）
- **使用帮助文档**：`http://<AWB_HOST>:8787/help/`
- **执行节点直连地址**：`http://<AWB_HOST>:8789`

## 3. 完成订阅登录（在容器内执行，避免 macOS Keychain 隔离问题）

1. 在网页管理端「平台设置 → 认证方式」将 Claude Code（及按需将 Codex）切换为 **订阅认证**。
2. 在宿主机终端执行以下命令完成授权（凭证保存在 Docker 持久卷 `kwork-claude-login` / `kwork-codex-login` 中）：

```bash
# Claude 订阅登录
docker exec -it kwork-node claude auth login

# Codex 订阅登录（可选）
docker exec -it -e CODEX_HOME=/codex-login kwork-node \
  /opt/awb/codex/packages/standalone/current/codex login --device-auth
```

如需挂载多份订阅组成账号池（自动负载均衡与用满切换），可按账号名登录到子目录：

```bash
docker exec -it -e CLAUDE_CONFIG_DIR=/root/.claude/kwork-accounts/sub2 kwork-node claude auth login
```
