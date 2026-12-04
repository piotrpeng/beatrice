/**
 * 主窗「呈现失效」防护 —— 针对 Windows 上「整窗只剩底色、且不自愈」的白屏/黑屏。
 *
 * ## 现象
 *
 * 无边框窗口偶尔整片变成窗口底色：浅色主题看着是白屏，深色主题看着是黑屏。
 * 原生标题栏 / 菜单栏还在，只有网页内容消失；渲染进程完全健康（rAF 照跑、
 * `document.visibilityState` 正常、无 render-process-gone、无 unresponsive、
 * 无 Crashpad dump），所以进程日志里没有任何异常可查。**不会自愈**，用户唯一
 * 的恢复手段是手动「最小化再打开」。
 *
 * ## 根因（已实测复现）
 *
 * 主窗在 running turn 期间会关掉 Chromium 后台节流（见 bootstrap-electron 的
 * `setMainWindowBackgroundThrottlingForActiveTurn`），而那个调用**不判断窗口是否可见**。
 * Electron 41 在这条路径上有缺陷：
 *
 *   1. `WebContents::SetBackgroundThrottling` 会设 `disable_hidden_`，并在 host
 *      仍处于隐藏态时**直接**调 `RenderWidgetHostImpl::WasShown()`；
 *   2. 该调用绕过了 view 与合成器，`DelegatedFrameHost` / `FrameEvictor` 从未收到
 *      「窗口已可见」的通知；
 *   3. 窗口真被还原时，`RenderWidgetHostViewAura::ShowImpl` 的 show 处理又被跳过
 *      （host 自认为已经 shown），于是合成器始终不嵌入画面；
 *   4. Chromium 的 `FrameEvictionManager` 有个 5 分钟(`kPeriodicCullingDelay`)的定期
 *      清扫，把这一帧回收掉 —— 窗口只剩自己的底色。
 *
 * 时间线与本机实测一致：隐藏期间关节流 → 还原 → **第 5 分钟**整片变底色。
 * 上游同一问题：makecindy/cindy#3684（仍开着）；Electron 侧 electron/electron#42378，
 * 修复 PR #52844 进了 42/43/44（没有 41-x-y）。当前运行时 Electron 42.11.12 已带这条修复，
 * 下面两条防线照旧保留：都只在窗口不可见 / 还原时生效，代价很小。
 *
 * ## 由此得到的两条防线
 *
 * - **不在窗口不可见时碰节流开关**（`isWindowOnScreen`）：掐掉第 1、2 步，缺陷路径
 *   根本不会进入。这是主要修法。
 * - **还原时补一次 surface 重嵌入**（`forceSurfaceReembed`）：兜底，把已经卡在
 *   第 3 步的窗口救回来；这也是用户手动「最小化再打开」真正在起的作用。
 *
 * 明确一点：`webContents.invalidate()` 对这类问题**无效** —— 被丢的是合成器那一帧，
 * 不是脏画面；上游报告里试过它，窗口仍然空白。只有真实的几何变化能逼合成器重新嵌入。
 */

/** 本模块只需要的最小窗口面，便于单测注入假对象。 */
export interface SurfaceRecoveryWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): { x: number; y: number; width: number; height: number };
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
}

/**
 * 窗口是否真的在屏幕上 —— 「可见」与「未最小化」都要成立。
 *
 * 两个都要判，缺一个都会漏：置顶窗口最小化后 `isVisible()` 仍可能为 true（本机实测），
 * 只判可见性会把这个场景当成「在屏幕上」而照常去动节流开关。
 */
export function isWindowOnScreen(
  win: Pick<SurfaceRecoveryWindowLike, 'isVisible' | 'isMinimized'>,
): boolean {
  return win.isVisible() && !win.isMinimized();
}

/**
 * 「缩 1px 再还原」两步之间留的间隔。
 *
 * 不能在同一帧里连着调两次 `setBounds`：Windows 与 Chromium 会把同帧内的两次尺寸变化
 * 合并，净变化为零，等于白嵌一次。拖开一个宏任务才能让它成为一次真实的尺寸变化。
 * 取 50ms：远短于人眼可辨的延迟，又足够跨过一次帧边界。
 */
export const SURFACE_REEMBED_RESTORE_DELAY_MS = 50;

export interface ForceSurfaceReembedOptions {
  /** 安排「恢复原尺寸」这一步，默认 setTimeout。注入面仅供单测。 */
  schedule?: (fn: () => void) => void;
}

/**
 * 强制一次 surface 重嵌入：用最小的几何变化逼合成器重新嵌入画面。
 *
 * 为什么是几何变化而不是重绘：被回收的是合成器里那一帧，且 `FrameEvictor` 认为窗口
 * 不可见，重绘没有任何路径把它弄回来。「拖一下窗口就恢复」正是上游 issue 里反复出现的
 * 那一句 workaround，这里做的是同一件事，只是幅度小到用户看不出来。
 *
 * 最大化 / 全屏窗口直接跳过：`setBounds` 会把它们取消最大化 / 退出全屏，代价远大于收益；
 * 而这两类窗口不会被最小化，也就不走这条还原路径。
 *
 * @returns 是否已经安排了重嵌入。
 */
export function forceSurfaceReembed(
  win: SurfaceRecoveryWindowLike,
  options: ForceSurfaceReembedOptions = {},
): boolean {
  if (win.isDestroyed()) return false;
  if (win.isMaximized() || win.isFullScreen()) return false;
  const bounds = win.getBounds();
  // 高度「加」1px 而不是减：窗口本来就贴着 minHeight 时，减 1px 会被 Electron 夹回去，
  // 净变化为零、白嵌一次。加方向没有对应的上界（没有 maxHeight），一定生效。
  win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height + 1 });
  const schedule = options.schedule ?? ((fn) => void setTimeout(fn, SURFACE_REEMBED_RESTORE_DELAY_MS));
  schedule(() => {
    if (win.isDestroyed()) return;
    win.setBounds(bounds);
  });
  return true;
}
