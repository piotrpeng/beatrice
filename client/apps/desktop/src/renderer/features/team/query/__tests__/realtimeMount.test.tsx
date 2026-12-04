// @vitest-environment jsdom
/**
 * Team 缓存和草稿都是模块级的，服务端事件只推不回放：接事件的 `TeamRealtimeSync` 必须登录期间一直挂着。
 * 曾挂在 Team / Solo 外壳上，应用设置页隐藏整个侧栏时一起卸载，期间的改名、换头像全丢，回到 Team 一直是旧数据。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProtectedRoute } from '@/components/auth/ProtectedRoute';

import { commentDrafts, draftKeys } from '../../comments/drafts';
import { issueDrafts } from '../../issues/draftStore';
import { teamQueryClient } from '../client';
import { workspaceKeys } from '../queries';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ canEnterApp: true, isInitializing: false, dataOwnerId: 'u1', user: { id: 'u1' } }),
}));
vi.mock('../../useTeamMe', () => ({ loadTeamMe: vi.fn(async () => ({ id: 'op_me' })) }));

const RENDERER = resolve(__dirname, '../../../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const filesUsing = (pattern: RegExp) =>
  sources(RENDERER).filter((f) => pattern.test(readFileSync(f, 'utf8'))).map((f) => relative(RENDERER, f)).sort();

const handlers = new Set<(frame: unknown) => void>();

/** 停在应用设置页：不挂 Team 外壳，也不挂 Solo 侧栏 */
function renderSettingsPage() {
  window.electronAPI = {
    ...window.electronAPI,
    team: {
      ...window.electronAPI?.team,
      startEvents: vi.fn(async () => true),
      onEvent: vi.fn((cb: (frame: unknown) => void) => {
        handlers.add(cb);
        return () => void handlers.delete(cb);
      }),
    },
  } as typeof window.electronAPI;
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route element={<ProtectedRoute />}>
          <Route path="settings" element={<div>应用设置</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  expect(handlers.size).toBeGreaterThan(0);
}

const emit = (frame: unknown) =>
  act(async () => {
    handlers.forEach((h) => h(frame));
    await vi.advanceTimersByTimeAsync(200);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  teamQueryClient.clear();
  commentDrafts.clearAll();
  issueDrafts.delete('S');
});

describe('Team 实时同步挂在登录区的根', () => {
  it('停在应用设置页时，成员更新照样让成员列表失效', async () => {
    teamQueryClient.setQueryData(workspaceKeys.members('S'), [{ user_id: 'u1', avatar: '' }]);
    renderSettingsPage();
    await emit({ type: 'member:updated', space_id: 'S', payload: {} });
    expect(teamQueryClient.getQueryState(workspaceKeys.members('S'))?.isInvalidated).toBe(true);
  });

  it('停在应用设置页时，空间被删 / 我被移出，那个空间的评论和建任务草稿照样清掉；别人被移出不动', async () => {
    renderSettingsPage();
    const fill = () => {
      commentDrafts.setContent(draftKeys.new('S', 'i1'), '没发出去的评论');
      issueDrafts.save('S', { prompt: '没建的任务' });
    };
    const left = () => [commentDrafts.get(draftKeys.new('S', 'i1')).content, issueDrafts.get('S')?.prompt];

    fill();
    await emit({ type: 'member:removed', space_id: 'S', payload: { space_id: 'S', user_id: 'op_other' } });
    expect(left()).toEqual(['没发出去的评论', '没建的任务']);
    await emit({ type: 'member:removed', space_id: 'S', payload: { space_id: 'S', user_id: 'op_me' } });
    expect(left()).toEqual(['', undefined]);

    fill();
    await emit({ type: 'space:deleted', space_id: 'S', payload: { space_id: 'S' } });
    expect(left()).toEqual(['', undefined]);
  });

  it('只有 TeamRealtimeSync 调 useTeamRealtimeSync，也只有 ProtectedRoute 挂 TeamRealtimeSync', () => {
    expect(filesUsing(/(?<!function )\buseTeamRealtimeSync\(\)/)).toEqual(['features/team/query/TeamQueryProvider.tsx']);
    expect(filesUsing(/<TeamRealtimeSync\b/)).toEqual(['components/auth/ProtectedRoute.tsx']);
  });
});
