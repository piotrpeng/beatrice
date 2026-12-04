/**
 * RightSidebarToggle — 工具面板开关按钮（纯图标，无选中底色）
 * ---------------------------------------------------------------------------
 * 单一一份裸图标按钮。落点是**窗口顶栏**（MainLayout 的右上浮层）：mac 与 Win 都在
 * 那里，与终端开关并排 —— 两个同级入口放同一处，用户才找得到（ZCode 同款：侧边面板
 * 与终端的开关都在最顶栏）。聊天区里那个折叠态 chip 是重复入口，已删。
 *
 * 两种尺寸（size prop）：
 *   - 'chip'（默认，h-7 / 图标 16 / rounded-full）：与 chip 栈内其它 chip 对齐。
 *   - 'toolbar'（h-7 / 图标 16 / rounded-md）：与左栏折叠按钮（ChromeActions 的
 *     PanelLeft，同为 28px / 16 / rounded-md 规格族）对齐，供 mac 右上浮层用
 *     （2026-07 随左簇一起从 36px 缩到 28px，左右对称）。
 * 另有 `captionSpacing`：Windows 顶栏专用 —— 与 WindowControls 同规格：28px 方盒、
 * 直角、同一个 hover 色、图标 14，与最小化/最大化/关闭间距 2px 连成一排，图标节奏
 * 与 hover 手感一致。
 * 浮层容器是 pointer-events-none，本按钮自带 `pointer-events-auto` 才能接收点击。
 *
 * 图标取 ZCode 那一对（同源 lucide）：折叠时画"面板要收进来"、展开时画"面板要收
 * 回去"，即 `PanelRightOpen/Close`。左栏那条边同理用 `PanelLeftOpen/Close` 镜像 ——
 * ZCode 的面板只能贴右侧，`side` 是我们多出来的维度，不能只照搬右侧那半边。
 */
// Modified by the Kwork project.

import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

interface RightSidebarToggleProps {
  /** 右栏是否折叠（用于 aria-expanded）。 */
  collapsed: boolean;
  onToggle: () => void;
  /**
   * 尺寸变体：'chip'（默认，rounded-full，Windows chip 栈与其它 chip 对齐）
   * / 'toolbar'（rounded-md，mac 右上浮层与左栏折叠按钮同规格族）。
   * 两变体同为 h-7 / 图标 16，仅圆角语义不同。
   */
  size?: 'chip' | 'toolbar';
  /** 面板当前贴哪条边(B2b:由布局树推导,经 MainLayout 下发);决定图标往哪侧镜像。默认 'right'。 */
  side?: 'left' | 'right';
  /** Windows 顶栏 caption 规格：与窗口控制按钮同 footprint、同 hover（见文件头）。 */
  captionSpacing?: boolean;
}

export function RightSidebarToggle({
  collapsed,
  onToggle,
  size = 'chip',
  side = 'right',
  captionSpacing,
}: RightSidebarToggleProps) {
  const { t } = useTranslation();
  const isToolbar = size === 'toolbar';
  const Icon =
    side === 'left'
      ? collapsed
        ? PanelLeftOpen
        : PanelLeftClose
      : collapsed
        ? PanelRightOpen
        : PanelRightClose;

  return (
    <button
      type="button"
      className={cn(
        'pointer-events-auto flex items-center justify-center',
        captionSpacing
          ? 'h-7 w-7 rounded-none hover:bg-titlebar-control-hover'
          : cn('h-7 w-7', isToolbar ? 'rounded-md' : 'rounded-full', 'hover:bg-titlebar-button-hover'),
        'text-titlebar-icon',
        'transition-colors',
      )}
      onClick={onToggle}
      // B2c:文案只说动作(折叠/展开),不提"右栏"等方位名词 —— 按钮按位置寻址,
      // 管的是"贴这条缘的面板",绑定方位词会在面板换侧后说谎。
      aria-label={t(collapsed ? 'contentHeader.expandPanel' : 'contentHeader.collapsePanel')}
      title={t(collapsed ? 'contentHeader.expandPanel' : 'contentHeader.collapsePanel')}
      aria-expanded={!collapsed}
    >
      <Icon size={captionSpacing ? 14 : 16} />
    </button>
  );
}
