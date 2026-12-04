// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { NodeUsageScope } from '../NodeUsageScope';
const state = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../nodeUsageModel', () => ({ nodeUsageRequest: state.request }));
vi.mock('../NodeUsageSection', () => ({ NodeUsageSection: ({ onDenied }: { onDenied: () => void }) => <button onClick={onDenied}>deny-node</button> }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
afterEach(() => { cleanup(); state.request.mockReset(); delete (window as { electronAPI?: unknown }).electronAPI; });
it('only exposes node scope to leaders and drops it on account switch or revocation', async () => {
  const snap = { user: 'alice', nodeId: 'node-a', controlPlaneUrl: 'cp', configured: true };
  let changed: (v: typeof snap) => void = () => {};
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { awb: { get: async () => snap, onChanged: (fn: typeof changed) => { changed = fn; return () => {}; } } } });
  state.request.mockResolvedValue({ allowed: true });
  render(<NodeUsageScope>{control => <>{control}<span>personal-page</span></>}</NodeUsageScope>);
  fireEvent.click(await screen.findByRole('tab', { name: 'nodeUsage.node' }));
  expect(screen.queryByText('personal-page')).toBeNull();
  act(() => changed({ ...snap }));
  expect(screen.getByText('deny-node')).toBeTruthy();
  expect(state.request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('deny-node'));
  expect(screen.getByText('personal-page')).toBeTruthy();
  state.request.mockResolvedValue({ allowed: false });
  act(() => changed({ ...snap, user: 'bob' }));
  await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('tab', { name: 'nodeUsage.node' })).toBeNull();
});
