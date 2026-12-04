/**
 * 顶层栏的终端开关（纯图标按钮，无选中底色差地显示开/关）。
 *
 * 与 `RightSidebarToggle` 同一规格族，并排放在窗口右上角 —— 「开右栏」和「开底部
 * 终端」是两个同级的入口，放同一处用户才找得到（ZCode 同款：两个开关都在最顶栏）。
 *
 * 两种 footprint：默认 28px 圆角小盒、图标 16（mac 浮层）；`captionSpacing` 是 Windows
 * 顶栏专用 —— 与 WindowControls 同规格：28px 方盒、直角、同一个 hover 色、图标 14，
 * 五个按钮间距 2px 连成一排，图标节奏与 hover 手感跟最小化/最大化/关闭一致。
 *
 * 图标取 ZCode 的 `SquareTerminal`（方框里一个提示符），不是裸的 `Terminal` ——
 * 它与右栏那个方框系图标同一族，两个开关并排看着才是一套（用户口径：照 ZCode 的
 * 图标与顺序）。
 *
 * 文案只说动作，不提"底部"以外的方位词；`active` 时给选中底色，表明这个面板当前
 * 是开着的。
 */

import { SquareTerminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

interface TerminalToggleButtonProps {
  /** 终端当前是否显示（决定 aria 文案与选中底色）。 */
  active: boolean;
  onToggle: () => void;
  /** Windows 顶栏 caption 规格：与窗口控制按钮同 footprint、同 hover（见文件头）。 */
  captionSpacing?: boolean;
}

export function TerminalToggleButton({ active, onToggle, captionSpacing }: TerminalToggleButtonProps) {
  const { t } = useTranslation();
  const label = t(
    active ? 'rightSidebar.terminal.hidePanel' : 'rightSidebar.terminal.showPanel',
  );

  return (
    <button
      type="button"
      className={cn(
        'pointer-events-auto flex items-center justify-center',
        captionSpacing
          ? 'h-7 w-7 rounded-none hover:bg-titlebar-control-hover'
          : 'h-7 w-7 rounded-md hover:bg-titlebar-button-hover',
        'text-titlebar-icon transition-colors',
        active && 'bg-[var(--surface)] text-[var(--text-primary)]',
      )}
      onClick={onToggle}
      aria-label={label}
      title={label}
      aria-expanded={active}
    >
      {/* Windows 顶栏与同排 − / □ / × 同为 14。 */}
      <SquareTerminal size={captionSpacing ? 14 : 16} />
    </button>
  );
}
