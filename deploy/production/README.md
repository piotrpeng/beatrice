# Kwork 生产离线交付

生产正式交付包含离线应用镜像、数据库 SQL 和文档。运维操作以部署手册为准：先读 [`../../docs/ops/部署手册-生产总览.md`](../../docs/ops/部署手册-生产总览.md)，CP / Node 各自的部署与升级看它链接的两篇分册。

发布包内容：

```text
kwork-release-0.1.0/
├── images/
│   ├── kwork-control-plane-0.1.0.tar
│   ├── kwork-execution-node-0.1.0.tar
│   └── kwork-execution-node-0.1.0.tar.sig   # 发版私钥签名，管理端「节点升级」只认签过名的包
├── sql/
│   ├── init-databases.sql
│   ├── init-schema-control.sql
│   ├── init-schema-node.sql
│   └── alter-*.sql            # 历次表结构变更
├── docs/
│   ├── 部署手册-生产总览.md
│   ├── 部署手册-生产-CP.md
│   └── 部署手册-生产-Node.md
├── manifest.json
├── SHA256SUMS
└── VERSION
```

发布包不提供 MySQL 镜像、安装脚本、导入脚本、预检脚本、备份恢复脚本、回滚脚本、Compose 模板或 Nginx 模板，也不带开发用的 [`../../CHANGELOG.md`](../../CHANGELOG.md)。现场 MySQL、Nginx、容器编排、备份恢复和高可用由运维按文档和现场规范处理。
