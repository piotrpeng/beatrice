/**
 * 带高亮的候选列表（@ 提及、命令面板、属性选择器）共用的「移动高亮」键位，照 Multica picker-keys：
 * ↑↓ 之外，Ctrl+N / Ctrl+J 往下，Ctrl+P / Ctrl+K 往上；只认单独的 Ctrl（带 Shift / Alt / Cmd 的是系统或浏览器的快捷键，不拦）。
 * 命中后要 preventDefault 并 stopPropagation：Ctrl+K 同时是全局的「搜索」快捷键，不拦会在选人时顺带弹出命令面板。
 */
type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'preventDefault' | 'stopPropagation'>;

/** 这次按键往哪边移动高亮：-1 上、1 下、0 不是移动键 */
export function pickerStep(e: KeyLike): -1 | 0 | 1 {
  if (e.key === 'ArrowDown') return 1;
  if (e.key === 'ArrowUp') return -1;
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return 0;
  const key = e.key.toLowerCase(); // Caps Lock 下 key 是大写但 shiftKey 不置位
  if (key === 'n' || key === 'j') return 1;
  if (key === 'p' || key === 'k') return -1;
  return 0;
}

/**
 * 全局快捷键（Ctrl+K 搜索、Ctrl+J 对话）要不要让给候选列表：按的是 Ctrl+字母的移动键，且页面上有候选列表开着（带 `data-picker-keys` 的弹层）。
 * 全局快捷键在 window 捕获阶段先拿到按键，列表自己 stopPropagation 来不及，只能由全局这边先让路。
 */
export function pickerOwnsKey(e: KeyLike): boolean {
  return e.key.startsWith('Arrow') ? false : pickerStep(e) !== 0 && document.querySelector('[data-picker-keys]') !== null;
}

/**
 * 是移动键就吃掉这次按键并返回循环移动后的下标；不是返回 null。
 * 下标 -1（还没高亮）往下走到 0、往上走到最后一项。
 */
export function movePicker(e: KeyLike, current: number, length: number): number | null {
  const step = pickerStep(e);
  if (!step || length <= 0) return null;
  e.preventDefault();
  e.stopPropagation();
  return step === 1 ? (current + 1) % length : current > 0 ? current - 1 : length - 1;
}

/** 高亮行（`aria-selected="true"`）滚进候选框可视区：键盘移到框外时跟着动，已经看得见就不动。 */
export function scrollPickerRowIntoView(list: HTMLElement | null): void {
  list?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
}
