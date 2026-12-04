// @vitest-environment jsdom
// Modified by the Kwork project.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }),
}));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [], refetch: vi.fn() }),
}));
vi.mock('@/hooks/useCodexAuth', () => ({
  useCodexAuth: () => ({ state: { kind: 'disconnected' } }),
  isChatGptConnectionConnected: () => false,
}));
import { ErrorBanner } from '../ErrorBanner';
import { ErrorMessageCard } from '../ErrorMessageCard';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';
import { remoteErrorMessageForBanner } from '@/lib/makerChatStore';
import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { getDraft as getNewMakerDraft, patchDraft } from '@/state/newMakerDraft';

const locales = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko };
type RemoteCode = keyof typeof en.chat.remoteError;

async function makeI18n(locale: (typeof SUPPORTED_LOCALES)[number], onlyActive = false) {
  const i18n = createInstance();
  await i18n.init({
    lng: locale,
    fallbackLng: 'en',
    resources: onlyActive
      ? { [locale]: { translation: locales[locale] } }
      : Object.fromEntries(
          Object.entries(locales).map(([lng, common]) => [lng, { translation: common }]),
        ),
  });
  return i18n;
}

afterEach(cleanup);
// 诊断入口只在展开详情后出现；预填给新任务的提示带出错任务链接，且与详情同样脱敏。
it('offers diagnosis after expanding details with a redacted prompt for the failed session', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  const onDiagnose = vi.fn();
  const error = 'Unexpected provider failure; api_key=private-test-value';
  render(<I18nextProvider i18n={i18n}><ErrorBanner error={error} onRetry={vi.fn()} onDiagnose={onDiagnose} /></I18nextProvider>);
  expect(screen.queryByText(en.chat.errorBanner.diagnose)).toBeNull();
  fireEvent.click(screen.getByText(en.chat.errorBanner.networkShowRaw));
  fireEvent.click(screen.getByText(en.chat.errorBanner.diagnose));
  const prompt = buildErrorDiagnosisPrompt(i18n.t, 'kwork://session/s1', { ...onDiagnose.mock.calls[0][0], reason: 'unexpected api_key=private-reason-value' });
  expect(prompt).toContain('kwork://session/s1');
  expect(prompt).toContain(en.chat.errorBanner.replyFailed);
  expect(prompt).toContain('Unexpected provider failure');
  expect(prompt).not.toContain('private-test-value');
  expect(prompt).toContain('reason: unexpected');
  expect(prompt).not.toContain('private-reason-value');
});

// 新建任务页已有未发送内容时，诊断预填只追加，不能丢掉用户的文字与附件。
it('appends the diagnosis prompt to an unsent new-task draft instead of replacing it', () => {
  const attachment = { id: 'a1', name: 'note.txt', path: '/tmp/note.txt' } as never;
  patchDraft({ workingDir: '/tmp/my-project', extraDirs: ['/tmp/extra'] });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('我写到一半的内容'), attachments: [attachment], pendingGhostId: 'plugin-1' });
  prefillErrorDiagnosisDraft('请帮我诊断这个错误');
  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  const text = JSON.stringify(draft.text);
  expect(text.indexOf('我写到一半的内容')).toBeGreaterThanOrEqual(0);
  expect(text.indexOf('请帮我诊断这个错误')).toBeGreaterThan(text.indexOf('我写到一半的内容'));
  expect(draft.attachments).toHaveLength(1);
  expect(draft.pendingGhostId).toBe('plugin-1');
  expect(getNewMakerDraft().workingDir).toBe('/tmp/my-project');
  expect(getNewMakerDraft().extraDirs).toEqual(['/tmp/extra']);
  clearDraft(NEW_MAKER_DRAFT_KEY);
  // 用户清空输入框后 Tiptap 仍留一个空段落：按空草稿处理，复位工作区目标，残留的目录授权不带进诊断任务。
  patchDraft({ workingDir: '/tmp/my-project', extraDirs: ['/tmp/extra'] });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
  prefillErrorDiagnosisDraft('请帮我诊断这个错误');
  expect(getNewMakerDraft().extraDirs).toEqual([]);
  expect(getNewMakerDraft().workingDir).toBeNull();
  clearDraft(NEW_MAKER_DRAFT_KEY);
});


describe.each(SUPPORTED_LOCALES)('error presentation in %s', (locale) => {
  it('keeps the localized blocked-input fallback visible instead of a reply-failure summary', async () => {
    const i18n = await makeI18n(locale);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard kind="blocked-input" message={i18n.t('chat.ghostHook.blockedFallback')} />
      </I18nextProvider>,
    );
    expect(screen.getByText(locales[locale].chat.ghostHook.blockedFallback)).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
    expect(screen.queryByText(locales[locale].chat.errorBanner.networkShowRaw)).toBeNull();
  });

  it.each(['REMOTE_PROVIDER_UNSUPPORTED', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'SSH_HARNESS_SWITCH_UNSUPPORTED', 'MODEL_SELECTION_UNAVAILABLE', 'HARNESS_SWITCH_NOT_READY'] as const)(
    'preserves curated %s guidance in history and follows language changes',
    async (code: RemoteCode) => {
      const i18n = await makeI18n(locale);
      const message = `Error invoking remote method device-link:invoke: Error: [${code}] upstream fallback api_key=private-test-value`;
      render(
        <I18nextProvider i18n={i18n}>
          <ErrorMessageCard message={message} />
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.remoteError[code])).toBeTruthy();
      expect(screen.queryByText(/upstream fallback/)).toBeNull();
      fireEvent.click(screen.getByText(i18n.t('chat.errorBanner.networkShowRaw')));
      expect(screen.getByText(/upstream fallback/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      const next = locale === 'en' ? 'ja' : 'en';
      await act(async () => {
        await i18n.changeLanguage(next);
      });
      expect(screen.getByText(locales[next].chat.remoteError[code])).toBeTruthy();
    },
  );

  it.each(['live', 'tail'] as const)(
    'keeps known remote recovery guidance in the %s banner across language changes',
    async (surface) => {
      const i18n = await makeI18n(locale);
      const code = 'REMOTE_PROVIDER_UNSUPPORTED';
      const rawRemoteError = `[${code}] upstream HTTP 502 api_key=private-test-value`;
      const bannerError = remoteErrorMessageForBanner(rawRemoteError);
      expect(bannerError).toContain(`[${code}]`);
      render(
        <I18nextProvider i18n={i18n}>
          {surface === 'live' ? (
            <ErrorBanner error={bannerError} onRetry={vi.fn()} />
          ) : (
            <ErrorTailErrorBanner errorText={bannerError} onContinue={vi.fn()} onDismiss={vi.fn()} />
          )}
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.remoteError[code])).toBeTruthy();
      expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
      fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
      expect(screen.getByText(/upstream HTTP 502/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      const next = locale === 'en' ? 'ja' : 'en';
      await act(async () => {
        await i18n.changeLanguage(next);
      });
      expect(screen.getByText(locales[next].chat.remoteError[code])).toBeTruthy();
    },
  );

  it('does not mistake an unknown remote-code fallback for localized guidance', async () => {
    const i18n = await makeI18n(locale, true);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard message="[REMOTE_UNKNOWN] Arbitrary English diagnostics" />
      </I18nextProvider>,
    );
    expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.queryByText(/Arbitrary English/)).toBeNull();
  });

  it.each(['live', 'history'] as const)(
    'hides unknown English errors and redacts details in %s',
    async (surface) => {
      const i18n = await makeI18n(locale, true);
      const error = 'Unexpected provider failure; api_key=private-test-value';
      render(
        <I18nextProvider i18n={i18n}>
          {surface === 'live' ? (
            <ErrorBanner error={error} onRetry={vi.fn()} />
          ) : (
            <ErrorMessageCard message={error} />
          )}
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
      expect(screen.queryByText(/Unexpected provider/)).toBeNull();
      fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
      expect(screen.getByText(/Unexpected provider failure/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
    },
  );
});
