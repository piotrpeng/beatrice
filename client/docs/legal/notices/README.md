<!-- Modified by the Kwork project. -->
# Third-party notices

本目录位于 `docs/legal/notices/`。`bun run licenses:generate` 根据锁定依赖生成
以下合规产物，客户端只发行 Windows x64，因此只有一个桌面产物：

- `desktop-win.txt`：Windows x64 桌面分发，包含安装包内的 ripgrep、Electron、
  sqlite-vec、sharp 预编译包与 Rust updater crate 闭包。也覆盖启动后受管下载的
  agent CLI：Codex 下载到用户数据目录，不包含在安装包内。
- `desktop-win-restricted.txt`：与桌面产物对应的专有、source-available 或许可待
  确认组件；不计入开源包数量。
- `THIRD-PARTY-NOTICES.txt`：上述开源组件的全工程聚合声明。
- `THIRD-PARTY-RESTRICTED.txt`：上述受限组件的全工程聚合审计表。
- `sbom/desktop-win.spdx.json`：桌面产物的 SPDX 2.3 SBOM。

桌面安装包内携带开放声明和受限声明，打包后由 `forge-third-party-notices.ts`
覆盖成上述精确版本。生成器会阻断 UNKNOWN/UNLICENSED、非法 SPDX 表达式、单一强
copyleft、未锁定 Rust 依赖和未登记的二进制资产。

闭包按显式安装目标收集，产物内容不受生成机器上装了哪些平台可选包影响。安装目标
是 win32-x64，单一来源为 `scripts/shared/windows-install-target.mjs`：bun 没有
`supportedArchitectures` 这类配置项，Windows 上 `bun run install:deps` 用 `--os=win32
--cpu=x64` 旗标装这一组。Linux 开发工作区装的是本机平台的包，声明要在 Windows 检出上生成。生成器判断可选依赖是否存在靠 `node_modules` 里有没有
对应目录，所以目标平台是必填的——省掉它会让生成直接失败，而不是静默产出与本机
相关的声明。
