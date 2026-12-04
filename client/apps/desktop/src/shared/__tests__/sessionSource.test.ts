// Modified by the Kwork project.
import { describe, it, expect } from 'vitest';

import {
  DESKTOP_VISIBLE_SESSION_SOURCES,
  SESSION_SOURCES,
  normalizeSessionSource,
} from '../sessionSource';

describe('sessionSource', () => {
  // 预热会话对界面不可见,靠的就是它不在这张白名单里(sessions:list / 搜索 / IM
  // 项目列表都按它过滤)。把 'warmup' 加进白名单 = 未发送的草稿又回到侧栏。
  it('keeps warmup out of the desktop-visible whitelist', () => {
    expect(SESSION_SOURCES).toContain('warmup');
    expect(DESKTOP_VISIBLE_SESSION_SOURCES).not.toContain('warmup');
  });

  it('normalizes known sources as-is and unknown ones to desktop', () => {
    for (const source of SESSION_SOURCES) {
      expect(normalizeSessionSource(source)).toBe(source);
    }
    expect(normalizeSessionSource('nope')).toBe('desktop');
    expect(normalizeSessionSource(undefined)).toBe('desktop');
  });
});
