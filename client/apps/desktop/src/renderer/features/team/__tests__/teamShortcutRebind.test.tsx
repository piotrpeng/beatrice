// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useTeamShortcut } from '../useTeamShortcut';

// 改绑后的生效表从 electronAPI.appShortcuts 启动快照读取（appShortcutStore 首次访问时同步拉一次）
const rebound = { code: 'KeyN', key: 'n', meta: false, ctrl: false, alt: false, shift: false };
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    appShortcuts: {
      getState: () => ({ platform: 'win32', overrides: { 'team-new-issue': rebound } }),
      onChanged: () => {},
      setOverride: vi.fn(),
      clearOverride: vi.fn(),
      resetAll: vi.fn(),
      setRecording: vi.fn(),
    },
  },
});

function Probe({ run }: { run: () => void }) {
  useTeamShortcut('team-new-issue', run);
  return <input aria-label="box" />;
}

afterEach(cleanup);

describe('Team 新建任务快捷键改绑后', () => {
  it('按新键 N 开新建窗口，老键 C 不再开', () => {
    const run = vi.fn();
    render(<Probe run={run} />);
    fireEvent.keyDown(window, { key: 'c', code: 'KeyC' });
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'n', code: 'KeyN' });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
