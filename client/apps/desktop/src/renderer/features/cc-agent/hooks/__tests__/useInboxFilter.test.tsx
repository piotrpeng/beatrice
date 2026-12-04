// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useInboxFilter } from '../useInboxFilter';
import type { UseSidebarFilterReturn } from '../useSidebarFilter';
import { projectIdentityKey } from '../../lib/projectGrouping';

afterEach(() => localStorage.clear());

it.each([
  projectIdentityKey('remote', 'awb://project', 'awb'),
  projectIdentityKey('remote', '/projects/shared', 'ssh-host'),
])('clears a removed project from the persisted inbox selection: %s', (key) => {
  const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'linux' } });
  try {
    const ordinaryFilter = { projects: 'all' } as UseSidebarFilterReturn;
    const { result, unmount } = renderHook(() => useInboxFilter('test-owner', ordinaryFilter));
    act(() => result.current.toggleProject(key));
    expect(result.current.projectsAsSet?.size).toBe(1);
    act(() => result.current.removeProjects([key]));
    expect(result.current.projects).toBe('all');
    unmount();
    const reopened = renderHook(() => useInboxFilter('test-owner', ordinaryFilter));
    expect(reopened.result.current.projects).toBe('all');
    reopened.unmount();
  } finally {
    if (original) Object.defineProperty(window, 'electronAPI', original);
    else Reflect.deleteProperty(window, 'electronAPI');
  }
});
