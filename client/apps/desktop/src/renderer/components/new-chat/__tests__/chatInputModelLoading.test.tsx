// @vitest-environment jsdom
// Modified by the Kwork project.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { ChatInput } from '../ChatInput';
import { clearDraft } from '@/lib/composerDraftStore';

const h = vi.hoisted(() => ({ t: (key: string) => key, confirm: vi.fn(), platform: 'darwin' }));
vi.mock('react-i18next', async (original) => ({ ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: h.t, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({ items, renderItem, role, ariaLabel, className }: {
    items: readonly unknown[]; renderItem: (item: unknown, index: number) => ReactNode;
    role?: string; ariaLabel?: string; className?: string;
  }) => (
    <div role={role} aria-label={ariaLabel} className={className}>
      {items.map((item, index) => <div key={index}>{renderItem(item, index)}</div>)}
    </div>
  ),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('../ModelSelector', async (original) => ({ ...await original<typeof import('../ModelSelector')>(), ModelSelector: ({ modelId }: { modelId: string }) => <span data-testid="model-selector">{modelId}</span> }));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('../PermissionSelector', () => ({ PermissionSelector: () => <span data-testid="permission-selector" /> }));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('../SlashCommandPalette', () => ({ SlashCommandPalette: () => null }));
const OPENAI = { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], routing: { codex: {} },
  models: { codex: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 400000, efforts: ['medium'], defaultEffort: 'medium' }] } };
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [OPENAI], loading: false }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false }) }));
vi.mock('@/hooks/useConnectedSource', () => ({ useConnectedSource: () => ({ hasConnectedSource: true, loading: false }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({ agents: [], loading: false }) }));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({ ...await original<typeof import('@/hooks/useAgentCapabilities')>(), useAgentCapabilities: () => ({ capabilities: null, loading: false }) }));

vi.mock('@/state/newMakerDraft', async (original) => {
  const actual = await original<typeof import('@/state/newMakerDraft')>();
  return { ...actual, getDraft: () => {
    const draft = actual.getDraft();
    return { ...draft, lastByVendor: { ...draft.lastByVendor, codex: { ...draft.lastByVendor.codex, model: 'claude-fable-5-1' } } };
  } };
});

const noOp = () => {};
// External host services are inert; the editor, composer state, and send dispatch run unchanged.
const api: any = new Proxy({}, { get: (_obj, key) => {
  if (key === 'listSync') return () => ({ ghosts: [] });
  if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
  if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
  if (key === 'platform') return h.platform;
  if (key === 'then') return undefined;
  if (String(key).startsWith('on')) return () => noOp;
  return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => api[nested] });
} });
const attachments: ComponentProps<typeof ChatInput>['attachmentState'] = {
  attachments: [], hasAttachments: false, addFiles: vi.fn(), addClipboardImage: vi.fn(),
  rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
  pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
  pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
  removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: noOp, restoreFiles: (files) => [...files],
};
beforeEach(() => { h.platform = 'darwin'; window.electronAPI = api; vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); clearDraft('queue-shortcut'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const props = {
  sessionId: 'loading-test', initialWorkingDir: '/workspace', runtimeAgentKind: 'codex' as const,
  vendorKey: 'codex' as const, attachmentState: attachments,
  showFolderPicker: false, disableAutofocus: true,
};

// 已建任务的模型快照(initialModel)未到时:不挂模型选择器、所有发送入口禁用且保留输入;
// 快照到达后按会话自己的模型发出,而不是本地草稿默认模型(claude-fable-5-1)。
it.each(['button', 'Enter'] as const)(
  'blocks %s while metadata is absent, retains input, and sends Astra when metadata arrives', async (entry) => {
    const onSend = vi.fn().mockResolvedValue(true);
    const view = render(<ChatInput {...props} onSend={onSend} />);
    await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
    const editor = view.container.querySelector('[contenteditable]') as HTMLElement & { editor: Editor };
    await act(async () => { editor.editor.commands.setContent('<p>Continue the task</p>'); });
    const send = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
    const trigger = async () => {
      await act(async () => {
        if (entry === 'button') fireEvent.click(send());
        else fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' });
      });
    };
    expect(screen.queryByTestId('model-selector')).toBeNull();
    expect(send().disabled).toBe(true);
    await trigger();
    expect(onSend).not.toHaveBeenCalled();
    expect(editor.editor.getText()).toBe('Continue the task');
    view.rerender(<ChatInput {...props} onSend={onSend}
      initialModel="gpt-6-astra" initialProviderId="openai" initialEffort="medium" />);
    await waitFor(() => expect(send().disabled).toBe(false));
    expect(screen.getByTestId('model-selector').textContent).toBe('gpt-6-astra');
    await trigger();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('Continue the task');
    expect(onSend.mock.calls[0][1]).toBe('gpt-6-astra');
    expect(onSend.mock.calls[0][2]).toBe('medium');
    expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
  },
);


const queuedMessage = {
  clientId: 'queue-edit-test',
  text: 'Queued message',
  persistedContent: 'Queued message',
  model: 'gpt-6-astra',
  effort: 'medium',
  permissionMode: 'default',
  workingDir: '/workspace',
  chatMessage: { clientId: 'queue-edit-test', role: 'user' as const, content: 'Queued message' },
  createOpts: { agentKind: 'codex' as const, model: 'gpt-6-astra', effort: 'medium', permissionMode: 'default', workingDir: '/workspace' },
} as NonNullable<ComponentProps<typeof ChatInput>['pendingQueue']>[number];

// PR #6422: helper-only coverage cannot detect a disconnected window capture
// handler. Exercise the real editor keydown and its outgoing queue/send callbacks.
const queueShortcutProps = {
  ...props,
  sessionId: 'queue-shortcut', draftKey: 'queue-shortcut',
  initialModel: 'gpt-6-astra', initialProviderId: 'openai', initialEffort: 'medium',
  pendingQueue: [queuedMessage],
};
const queueShortcuts = [
  { platform: 'darwin', metaKey: true, ctrlKey: false },
  { platform: 'win32', metaKey: false, ctrlKey: true },
];

it.each(queueShortcuts)('steers the sole queued message from the empty focused composer on $platform', async shortcut => {
  h.platform = shortcut.platform;
  const onQueueSteer = vi.fn().mockResolvedValue(true);
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...queueShortcutProps} onQueueSteer={onQueueSteer} onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  const editor = view.container.querySelector('[contenteditable]') as HTMLElement & { editor: Editor };
  editor.focus();
  expect(editor.editor.getText()).toBe('');

  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', ...shortcut }); });

  expect(onQueueSteer).toHaveBeenCalledExactlyOnceWith(queuedMessage.clientId);
  expect(onSend).not.toHaveBeenCalled();
});

it.each(['two queued messages', 'typed draft'] as const)('preserves composer dispatch with %s', async scenario => {
  const onQueueSteer = vi.fn().mockResolvedValue(true);
  const onSend = vi.fn().mockResolvedValue(true);
  const pendingQueue = scenario === 'typed draft' ? [queuedMessage] : [queuedMessage, { ...queuedMessage, clientId: 'queue-2' }];
  const view = render(<ChatInput {...queueShortcutProps} pendingQueue={pendingQueue} onQueueSteer={onQueueSteer} onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  const editor = view.container.querySelector('[contenteditable]') as HTMLElement & { editor: Editor };
  if (scenario === 'typed draft') {
    await act(async () => { editor.editor.commands.setContent('<p>Send this draft</p>'); });
  }
  editor.focus();
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', metaKey: true }); });

  expect(onQueueSteer).not.toHaveBeenCalled();
  if (scenario === 'typed draft') {
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('Send this draft');
  } else {
    expect(onSend).not.toHaveBeenCalled();
  }
});

function QueueEditHarness({ onCancel, onRemove, onSend = () => undefined, onSubmit = async () => true }: {
  onCancel: () => void;
  onRemove: () => void;
  onSend?: ComponentProps<typeof ChatInput>['onSend'];
  onSubmit?: NonNullable<ComponentProps<typeof ChatInput>['onQueueEditSubmit']>;
}) {
  const [editingClientId, setEditingClientId] = useState<string | null>(queuedMessage.clientId);
  return (
    <ChatInput
      {...props}
      initialModel="gpt-6-astra"
      onSend={onSend}
      pendingQueue={[queuedMessage]}
      queueExpanded={false}
      onQueueExpandedChange={vi.fn()}
      onQueueRemove={onRemove}
      queueEditingClientId={editingClientId}
      onQueueEditBegin={vi.fn()}
      onQueueEditSubmit={onSubmit}
      onQueueEditCancel={() => { onCancel(); setEditingClientId(null); }}
    />
  );
}

it('hides queue removal while editing and exits editing from the composer cancel button', async () => {
  const onCancel = vi.fn();
  const onRemove = vi.fn();
  render(<QueueEditHarness onCancel={onCancel} onRemove={onRemove} />);
  const cancel = await screen.findByRole('button', { name: 'newChat.pendingQueue.editCancelAria' });
  expect(screen.getByRole('listitem')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'newChat.pendingQueue.removeAria' })).toBeNull();
  fireEvent.click(cancel);
  await waitFor(() => {
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'newChat.pendingQueue.editCancelAria' })).toBeNull();
  });
  fireEvent.mouseEnter(screen.getByRole('listitem'));
  expect(screen.getByRole('button', { name: 'newChat.pendingQueue.removeAria' })).toBeTruthy();
  expect(onRemove).not.toHaveBeenCalled();
});

// 编辑排队消息时主按钮是「保存」:内容交给队列编辑提交,不会当成新消息发出。
it('saves the composer content into the queued row instead of sending a new message', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onSubmit = vi.fn().mockResolvedValue(true);
  const view = render(<QueueEditHarness onCancel={vi.fn()} onRemove={vi.fn()} onSend={onSend} onSubmit={onSubmit} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  const editor = view.container.querySelector('[contenteditable]') as HTMLElement & { editor: Editor };
  await act(async () => { editor.editor.commands.setContent('<p>Edited queued message</p>'); });
  const save = await screen.findByRole('button', { name: 'newChat.pendingQueue.editSaveAria' }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  await act(async () => { fireEvent.click(save); });
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  expect(onSubmit.mock.calls[0][0]).toBe('queue-edit-test');
  expect(onSubmit.mock.calls[0][1]).toEqual(expect.objectContaining({ text: 'Edited queued message' }));
  expect(onSend).not.toHaveBeenCalled();
});

// 任务在跑时输入的消息点「排队发送」：走 onSend 交给队列（不是直接发），原文照原样交出去。
it('queues the typed message through onSend while the task is running instead of starting a new turn', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...queueShortcutProps} pendingQueue={[]} isAgentBusy onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  const editor = view.container.querySelector('[contenteditable]') as HTMLElement & { editor: Editor };
  await act(async () => { editor.editor.commands.setContent('<p>acc-排队原文</p>'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.queue' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toBe('acc-排队原文');
});
