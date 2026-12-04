// @vitest-environment jsdom
// Modified by the Kwork project.

/**
 * userMessageEditBox.test.ts
 * ---------------------------------------------------------------------------
 * edit-last-message: 编辑框「发送时中断 → 等 idle 接力提交 → 超时兜底 →
 * 取消零副作用」状态机的组件级契约。提交编排本身(rewind/重发/草稿兜底)
 * 由 editLastUserMessage.test.ts 覆盖,这里 mock 掉,只测组件时序。
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/lib/httpClient', () => ({
  ApiError: class ApiError extends Error {
    code: string;
    constructor(code: string, _status: number, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('@/lib/sessionService', () => ({
  rewindPreview: vi.fn(async () => ({
    canRewind: true,
    filesChanged: [] as string[],
    insertions: 0,
    deletions: 0,
  })),
}));

vi.mock('@/lib/editLastUserMessage', () => ({
  commitEditAndResend: vi.fn(async () => true),
}));

import { toast } from '@/lib/toast';
import { ApiError } from '@/lib/httpClient';
import { rewindPreview } from '@/lib/sessionService';
import { commitEditAndResend } from '@/lib/editLastUserMessage';
import {
  readFollowLatestRequestKey,
  bumpSendFollowCancelGeneration,
} from '../components/chat/autoFollowIntent';
import { UserMessageEditBox } from '../components/chat/UserMessageEditBox';

const commitMock = commitEditAndResend as unknown as ReturnType<typeof vi.fn>;
const previewMock = rewindPreview as unknown as ReturnType<typeof vi.fn>;

function renderBox(overrides: Partial<Parameters<typeof UserMessageEditBox>[0]> = {}) {
  const props = {
    sessionId: 'sess-1',
    messageClientId: 'msg-1',
    initialText: 'original text',
    workingDir: '/repo',
    sessionRunning: false,
    onCancel: vi.fn(),
    onSent: vi.fn(),
    ...overrides,
  };
  const utils = render(createElement(UserMessageEditBox, props));
  const textarea = utils.container.querySelector('textarea') as HTMLTextAreaElement;
  const buttons = [...utils.container.querySelectorAll('button')];
  const cancelBtn = buttons.find((b) => b.textContent === 'chat.userMessage.editCancel') as HTMLButtonElement;
  const sendBtn = buttons.find((b) => b.textContent?.includes('chat.userMessage.editSend')) as HTMLButtonElement;
  return { ...utils, props, textarea, cancelBtn, sendBtn };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('UserMessageEditBox — idle 发送', () => {
  it('idle 时点发送:直接提交,成功后 onSent', async () => {
    const { props, textarea, sendBtn } = renderBox();
    fireEvent.change(textarea, { target: { value: 'edited' } });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
    expect(commitMock).toHaveBeenCalledTimes(1);
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-1',
      clientId: 'msg-1',
      text: 'edited',
      fallbackWorkingDir: '/repo',
    });
  });

  it('编辑重发在派发时就请求跟底，不等受理，等待期间上翻也不撤票', async () => {
    const acceptedId = `edit-follow-ok-${Date.now()}`;
    commitMock.mockResolvedValueOnce(true);
    const accepted = renderBox({ sessionId: acceptedId });
    fireEvent.click(accepted.sendBtn);
    await waitFor(() => expect(accepted.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(acceptedId)).toBe(1);
    accepted.unmount();
    vi.clearAllMocks();

    const failedId = `edit-follow-fail-${Date.now()}`;
    commitMock.mockResolvedValueOnce(false);
    const failed = renderBox({ sessionId: failedId });
    fireEvent.click(failed.sendBtn);
    await waitFor(() => expect(failed.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(failedId)).toBe(1);
    failed.unmount();
    vi.clearAllMocks();

    const dispatchedId = `edit-follow-dispatch-${Date.now()}`;
    let release: (value: boolean) => void = () => {};
    commitMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { release = resolve; }),
    );
    const dispatched = renderBox({ sessionId: dispatchedId });
    fireEvent.click(dispatched.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(dispatchedId)).toBe(1);
    bumpSendFollowCancelGeneration(dispatchedId);
    await act(async () => { release(true); });
    await waitFor(() => expect(dispatched.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(dispatchedId)).toBe(1);
  });

  it('被拦消息重发成功后请求跟底', async () => {
    const sessionId = `blocked-follow-${Date.now()}`;
    const override = vi.fn(async () => {});
    const box = renderBox({ sessionId, onCommitOverride: override });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(box.props.onSent).toHaveBeenCalledTimes(1));
    expect(override).toHaveBeenCalledTimes(1);
    expect(readFollowLatestRequestKey(sessionId)).toBe(1);
  });


  it('引用编辑框隐藏 marker，未修改时仍提交保序原文，修改后只提交可见文本', async () => {
    const encoded = '> <!-- cindy-composer-quote -->\n> quoted\n\nreply';
    const visible = '> quoted\n\nreply';
    const first = renderBox({ initialText: visible, initialSubmitText: encoded, quotesEncoded: true });
    expect(first.textarea.value).toBe(visible);
    expect(first.textarea.value).not.toContain('cindy-composer-quote');
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe(encoded);
    expect(commitMock.mock.calls[0][0].quotesEncoded).toBe(true);
    first.unmount();

    vi.clearAllMocks();
    const second = renderBox({ initialText: visible, initialSubmitText: encoded, quotesEncoded: true });
    fireEvent.change(second.textarea, { target: { value: 'edited reply' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('edited reply');
    expect(commitMock.mock.calls[0][0].quotesEncoded).toBeUndefined();
  });

  it('被拦消息覆盖重发仅在引用正文未修改时透传 quote metadata', async () => {
    const encoded = '> <!-- cindy-composer-quote -->\n> quoted\n\nreply';
    const visible = '> quoted\n\nreply';
    const firstOverride = vi.fn(async () => {});
    const first = renderBox({
      initialText: visible,
      initialSubmitText: encoded,
      quotesEncoded: true,
      onCommitOverride: firstOverride,
    });
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(firstOverride).toHaveBeenCalledWith({
      text: encoded,
      quotesEncoded: true,
    }));
    first.unmount();

    const editedOverride = vi.fn(async () => {});
    const second = renderBox({
      initialText: visible,
      initialSubmitText: encoded,
      quotesEncoded: true,
      onCommitOverride: editedOverride,
    });
    fireEvent.change(second.textarea, { target: { value: 'edited reply' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(editedOverride).toHaveBeenCalledWith({ text: 'edited reply' }));
  });

  it('文本未修改时保留语义引用与 chip ranges，文本修改后丢弃', async () => {
    const agentReferences = [{
      kind: 'session' as const,
      start: 0,
      end: 13,
      href: 'cindy://session/source',
      sessionId: 'source',
    }];
    const ranges = {
      agentReferences,
      pastedTextRanges: [{ start: 0, end: 13, display: 'Pasted text (1 line)' }],
      slashCommandRanges: [] as [],
    };
    const first = renderBox({ initialText: 'original text', ...ranges });
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      text: 'original text',
      agentReferences,
      pastedTextRanges: ranges.pastedTextRanges,
      slashCommandRanges: [],
    });
    first.unmount();

    vi.clearAllMocks();
    const second = renderBox({ initialText: 'original text', ...ranges });
    fireEvent.change(second.textarea, { target: { value: 'edited text' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].agentReferences).toBeUndefined();
    expect(commitMock.mock.calls[0][0].pastedTextRanges).toBeUndefined();
    expect(commitMock.mock.calls[0][0].slashCommandRanges).toBeUndefined();
  });

  it('被拦消息覆盖重发在文本未修改时透传语义引用与 chip ranges', async () => {
    const override = vi.fn(async () => {});
    const agentReferences = [{
      kind: 'session' as const,
      start: 0,
      end: 13,
      href: 'cindy://session/source',
      sessionId: 'source',
    }];
    const ranges = {
      agentReferences,
      pastedTextRanges: [{ start: 0, end: 13, display: 'Pasted text (1 line)' }],
      slashCommandRanges: [] as [],
    };
    const box = renderBox({
      initialText: 'original text',
      onCommitOverride: override,
      ...ranges,
    });
    fireEvent.click(box.sendBtn);
    await waitFor(() =>
      expect(override).toHaveBeenCalledWith({
        text: 'original text',
        agentReferences,
        pastedTextRanges: ranges.pastedTextRanges,
        slashCommandRanges: [],
      }),
    );
  });

  it('提交挂起期间重复点发送不会二次提交(同步 ref 防重入)', async () => {
    let release: () => void = () => {};
    commitMock.mockImplementationOnce(
      () => new Promise<void>((r) => { release = r; }),
    );
    const { props, sendBtn } = renderBox();
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    expect(commitMock).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('空文本(无附件)发送按钮禁用', () => {
    const { textarea, sendBtn } = renderBox();
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(sendBtn.disabled).toBe(true);
    expect(commitMock).not.toHaveBeenCalled();
  });

  it('提交失败:toast 报错、保持编辑态(不 onSent),可重试', async () => {
    commitMock.mockRejectedValueOnce(new Error('boom'));
    const { props, sendBtn } = renderBox();
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editFailed'),
    );
    expect(props.onSent).not.toHaveBeenCalled();
    // 失败后守卫复位,可再次发送
    fireEvent.click(sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(2));
  });
});

describe('UserMessageEditBox — 运行中发送(停止交给 main 侧编排)', () => {
  it('running 时点发送:立即提交,不在 renderer 等 idle(回归:等乐观 isStreaming 会让重发挤在中断之前)', async () => {
    const { props, sendBtn } = renderBox({ sessionRunning: true });
    fireEvent.click(sendBtn);

    // turn 还在跑也照发 —— rewindCommit(stopIfRunning) 会在 main 侧先停稳再回滚。
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('main 停不下来(SESSION_RUNNING):toast 报错、退回编辑态、文本不丢', async () => {
    commitMock.mockRejectedValueOnce(new ApiError('SESSION_RUNNING', 0, 'still running'));
    const { props, sendBtn, textarea } = renderBox({ sessionRunning: true });
    fireEvent.click(sendBtn);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editStopTimeout'),
    );
    expect(props.onSent).not.toHaveBeenCalled();
    expect(textarea.value).toBe('original text');
    expect(sendBtn.disabled).toBe(false);
  });

  it('提交链路整体挂死(EDIT_COMMIT_TIMEOUT):同一"没能停下来"文案,不永久转圈', async () => {
    commitMock.mockRejectedValueOnce(new ApiError('EDIT_COMMIT_TIMEOUT', 0, 'timed out'));
    const { props, sendBtn } = renderBox({ sessionRunning: true });
    fireEvent.click(sendBtn);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editStopTimeout'),
    );
    expect(props.onSent).not.toHaveBeenCalled();
    expect(sendBtn.disabled).toBe(false);
  });

  it('running 时进入编辑不触发 preview;翻 false 后重跑 preview 补提示', async () => {
    const { props, rerender } = renderBox({ sessionRunning: true });
    expect(previewMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, sessionRunning: false }));
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(1));
  });
});

describe('UserMessageEditBox — 取消与键盘', () => {
  it('运行中取消不中断任务:onCancel 触发,不 stop、不提交(中断只发生在发送时刻)', () => {
    const { props, cancelBtn } = renderBox({ sessionRunning: true });
    fireEvent.click(cancelBtn);
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(commitMock).not.toHaveBeenCalled();
  });


  it('Enter 提交,Shift+Enter 不提交,IME 组合中的 Enter 不提交,Esc 取消', async () => {
    const { props, textarea } = renderBox();
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(commitMock).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    expect(commitMock).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(props.onCancel).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
  });

  it('preview 报告文件改动时渲染回滚提示', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      filesChanged: ['a.ts', 'b.ts'],
      insertions: 3,
      deletions: 1,
    });
    const { findByText } = renderBox();
    expect(await findByText('chat.userMessage.editRollbackHint')).toBeTruthy();
  });

  it('preview 为 conversation-only 时明确提示文件不会恢复', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    const { findByText } = renderBox();
    expect(await findByText('chat.userMessage.editConversationOnlyHint')).toBeTruthy();
  });

  it('conversation-only 发送把 allowFileRestore=false 传到 rewind commit', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    const { findByText, sendBtn } = renderBox();
    await findByText('chat.userMessage.editConversationOnlyHint');
    fireEvent.click(sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      allowFileRestore: false,
    });
  });
});
