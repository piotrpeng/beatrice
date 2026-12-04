// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useChatLayoutPreference, useWideChatWidth } from '../useChatLayoutPreference';
import { getChatColumnWidths, STANDARD_CHAT_MESSAGE_WIDTH } from '../useProportionalWidth';

describe('chat layout preferences', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it('migrates an existing Wide layout and keeps separate width and layout resets', () => {
    window.localStorage.setItem('kwork.chat-width', 'wide');
    const { result } = renderHook(() => ({ controls: useChatLayoutPreference(), width: useWideChatWidth() }));
    expect(result.current.controls.mode).toBe('wide');
    expect(result.current.width).toBe(75);
    expect(window.localStorage.getItem('kwork.chat-width')).toBeNull();

    act(() => result.current.controls.preview(95));
    expect(result.current.width).toBe(95);
    expect(window.localStorage.getItem('chat.layoutWidthPercent')).toBeNull();
    act(() => result.current.controls.preview(null));
    expect(result.current.width).toBe(75);

    act(() => result.current.controls.setWidth(60));
    expect(window.localStorage.getItem('chat.layoutWidthPercent')).toBe('60');
    act(() => result.current.controls.setMode('standard'));
    expect(result.current.width).toBeNull();
    act(() => result.current.controls.setMode('wide'));
    expect(result.current.width).toBe(60);
    act(() => result.current.controls.setWidth(75));
    expect(result.current.width).toBe(75);
    expect(window.localStorage.getItem('chat.layoutWidthPercent')).toBeNull();
  });

  it('uses the same proportional columns for the preview and the actual conversation', () => {
    expect(getChatColumnWidths(1600, STANDARD_CHAT_MESSAGE_WIDTH, null)).toMatchObject({
      messageWidth: 914,
      inputWidth: 934,
      inputPad: 40,
    });
    expect(getChatColumnWidths(1600, STANDARD_CHAT_MESSAGE_WIDTH, 55)).toMatchObject({
      messageWidth: 825,
      inputWidth: 845,
      inputPad: 40,
    });
    expect(getChatColumnWidths(340, STANDARD_CHAT_MESSAGE_WIDTH, 50, true)).toMatchObject({
      messageWidth: 300,
      inputWidth: 320,
      inputPad: 10,
    });
    expect(getChatColumnWidths(700, STANDARD_CHAT_MESSAGE_WIDTH, 100).messageWidth)
      .toBeGreaterThan(getChatColumnWidths(699, STANDARD_CHAT_MESSAGE_WIDTH, 100).messageWidth);
  });
});
