/**
 * Team 状态六色表（ADR-0037）：一个意思一种颜色，和 Solo 侧栏同一套 token。
 *
 * | 颜色 | 意思 | token |
 * |---|---|---|
 * | 灰 | 没在动：待办、排队、空闲、已停止、等别人 | --text-tertiary |
 * | 琥珀 | 任务进行中（只用在任务状态上，存在状态数据里） | --remote-status-progress |
 * | 橙 | 此刻正在跑：数字员工工作中、Solo 运行中 | --warning-accent |
 * | 绿 | 做完了、等验收 | --card-status-done |
 * | 红 | 出问题：失败、受阻 | --card-status-error（文字 / 底色走 --error-fg / --error-bg） |
 * | 蓝 | 彻底结束：任务已完成（只用在任务状态上，存在状态数据里） | 状态数据里的色号 |
 * | 青 | 轮到你了：等你回复 | --card-status-awaiting |
 *
 * 每色三档：`solid` 实色（点、图标，配 bg- / text- 前缀各一份）、`text` 文字（实色往正文色里收 25%，浅色主题白底上也看得清）、
 * `tint` 胶囊（实色 14% 的浅底 + 文字档）。类名写成字面量，Tailwind 才编得出来。
 * 任务状态是存进数据的色号（用户能改），默认值见 {@link STATUS_DEFAULT_COLORS}，和服务端 statuses.py 同值。
 */
export type StateColor = 'gray' | 'orange' | 'green' | 'red' | 'teal';

export const STATE: Record<StateColor, { dot: string; icon: string; text: string; tint: string }> = {
  gray: {
    dot: 'bg-[var(--text-tertiary)]',
    icon: 'text-[var(--text-tertiary)]',
    text: 'text-[var(--text-tertiary)]',
    tint: 'bg-[var(--surface-hover-soft)] text-[var(--text-tertiary)]',
  },
  orange: {
    dot: 'bg-[var(--warning-accent)]',
    icon: 'text-[var(--warning-accent)]',
    text: 'text-[color-mix(in_srgb,var(--warning-accent)_75%,var(--text-primary))]',
    tint: 'bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)] text-[color-mix(in_srgb,var(--warning-accent)_75%,var(--text-primary))]',
  },
  green: {
    dot: 'bg-[var(--card-status-done)]',
    icon: 'text-[var(--card-status-done)]',
    text: 'text-[color-mix(in_srgb,var(--card-status-done)_75%,var(--text-primary))]',
    tint: 'bg-[color-mix(in_srgb,var(--card-status-done)_14%,transparent)] text-[color-mix(in_srgb,var(--card-status-done)_75%,var(--text-primary))]',
  },
  red: {
    dot: 'bg-[var(--card-status-error)]',
    icon: 'text-[var(--card-status-error)]',
    text: 'text-[var(--error-fg)]',
    tint: 'bg-[var(--error-bg)] text-[var(--error-fg)]',
  },
  teal: {
    dot: 'bg-[var(--card-status-awaiting)]',
    icon: 'text-[var(--card-status-awaiting)]',
    text: 'text-[color-mix(in_srgb,var(--card-status-awaiting)_75%,var(--text-primary))]',
    tint: 'bg-[color-mix(in_srgb,var(--card-status-awaiting)_14%,transparent)] text-[color-mix(in_srgb,var(--card-status-awaiting)_75%,var(--text-primary))]',
  },
};

/** 新建状态按分类取的默认色（存进状态数据），和内置状态同色：未开始灰、已开始琥珀、已完成蓝、已关闭灰 */
export const STATUS_DEFAULT_COLORS = {
  unstarted: '#6b7280',
  started: '#f59e0b',
  done: '#3b82f6',
  closed: '#6b7280',
} as const;
