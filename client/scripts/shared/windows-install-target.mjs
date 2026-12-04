/**
 * Windows x64 安装目标 —— 单一来源。
 *
 * 客户端只发行 win32-x64，Windows 上 install 也只装这一组 optional 依赖。bun 没有
 * supportedArchitectures 这类配置项，只能靠 `--os` / `--cpu` 命令行旗标，
 * 所以目标写在这里，由下面三处共用：
 *   - scripts/bun-install.mjs —— 安装时传旗标（经 installTargetArgs）
 *   - scripts/ensure-deps.mjs —— 自愈重装时传旗标（经 installTargetArgs）
 *   - scripts/generate-third-party-notices.mjs —— 按目标收集许可证闭包
 */
export const WINDOWS_INSTALL_TARGET = {
  os: "win32",
  cpu: "x64",
};

/**
 * bun install 的安装目标旗标。
 * @returns {string[]} ["--os=win32", "--cpu=x64"]
 */
export function windowsInstallTargetArgs() {
  return [
    `--os=${WINDOWS_INSTALL_TARGET.os}`,
    `--cpu=${WINDOWS_INSTALL_TARGET.cpu}`,
  ];
}

/**
 * 按宿主机决定 bun install 的旗标。
 *
 * - Windows（开发本机、CI、打包）：装发行目标 win32-x64。
 * - macOS 构建机：按宿主架构安装依赖并执行安装脚本。
 * - Linux 开发工作区：只跑类型检查和单测，不起 Electron，
 *   也没有编译工具链。装宿主平台自己的 optional 包——否则 vitest 依赖的 rollup /
 *   esbuild 装成 Windows 版，一跑就缺模块；并跳过依赖的 install 脚本——node-pty
 *   要现场编译、electron 要下二进制，这里都用不上。单测唯一要的原生模块
 *   better-sqlite3 由调用方装完后补预编译包（ensure-deps 的 ensureRootNodeNativeBinding）。
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function installTargetArgs(platform = process.platform) {
  if (platform === "win32") return windowsInstallTargetArgs();
  return platform === "darwin" ? [] : ["--ignore-scripts"];
}
