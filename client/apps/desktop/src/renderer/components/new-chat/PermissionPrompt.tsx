/**
 * PermissionPrompt
 * ---------------------------------------------------------------------------
 * F-PERM-2: Permission request card that replaces ChatInput when the SDK is
 * waiting for user authorization to execute a tool.
 *
 * Layout:
 *   title  → description → code block (tool input) → action buttons
 *
 * Keyboard shortcuts (registered on mount, removed on unmount):
 *   Enter       → Allow once
 *   Ctrl+Enter  → Always allow for session
 *   Esc         → Deny
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import type { PendingPermission } from '@/lib/makerChatStore';
import { describeSessionPermissionScope } from '@/lib/permissionSuggestionScope';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface PermissionPromptProps {
  permission: PendingPermission;
  onRespond: (result: CCAgentPermissionResult) => void;
}

// ---------------------------------------------------------------------------
// Tool input → display text
// ---------------------------------------------------------------------------

function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

// harness 无关:CC 工具名首字母大写 + file_path;pi 内置工具名小写 + path/command。
// 按语义分组(命令 / 文件 / 模式)归一化,任一命名命中就抽出清爽正文,否则回退 JSON。
export function formatToolInput(toolName: string, input: Record<string, unknown>): string {
  const name = toolName.toLowerCase();
  const fallback = () => {
    const text = JSON.stringify(input, null, 2);
    return text.length > 500 ? text.slice(0, 500) + '...' : text;
  };
  if (name === 'bash' || name === 'powershell') {
    return firstString(input, ['command']) ?? fallback();
  }
  if (name === 'read' || name === 'edit' || name === 'write') {
    return firstString(input, ['file_path', 'path', 'notebook_path']) ?? fallback();
  }
  if (name === 'glob' || name === 'grep' || name === 'find' || name === 'ls') {
    return firstString(input, ['pattern', 'path', 'query']) ?? fallback();
  }
  return fallback();
}

function filterSessionScopedSuggestions(suggestions?: unknown[]): unknown[] {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.filter((suggestion) =>
    !!suggestion &&
    typeof suggestion === 'object' &&
    !Array.isArray(suggestion) &&
    (suggestion as Record<string, unknown>).destination === 'session'
  );
}

// Button supplies geometry, focus and disabled behavior. Permission keeps its
// historic local aliases (including a separately themed Allow once action).
// DS-9: user chose existing emphasis, neutral information and current density.
const actionClass = 'h-auto min-h-9 max-w-full gap-2 px-3 py-1.5';
const secondaryActionClass = cn(
  actionClass,
  '[--button-face-border:var(--chat-input-border)] [--button-face-bg:transparent] text-[var(--chat-input-text)]',
  'enabled:hover:[--button-face-bg:var(--perm-code-bg)]',
  'enabled:active:[--button-face-bg:color-mix(in_srgb,var(--perm-code-bg)_90%,var(--chat-input-text))]',
);
const allowActionClass = cn(
  actionClass,
  '[--button-face-border:var(--chat-input-border)] [--button-face-bg:var(--perm-allow-btn-bg)] text-[var(--perm-allow-btn-text)]',
  'enabled:hover:[--button-face-bg:color-mix(in_srgb,var(--perm-allow-btn-bg)_90%,var(--perm-allow-btn-text))]',
  'enabled:active:[--button-face-bg:color-mix(in_srgb,var(--perm-allow-btn-bg)_80%,var(--perm-allow-btn-text))]',
);

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function PermissionPrompt({ permission, onRespond }: PermissionPromptProps) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const { toolName, input, title, displayName, description, suggestions, autoReviewUnavailable } = permission;
  // Auto 审阅故障降级来的确认卡：说明「不是模型判定危险，是审阅器没跑起来」。
  const promptDescription = autoReviewUnavailable
    ? t(permission.autoReviewQuotaExhausted ? 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA' : 'newChat.permissionPrompt.autoReviewUnavailable')
    : description;

  const displayTitle = displayName
    ? t('agentIsland.native.permissionPromptTitleWithTool', { toolName: displayName })
    : title || t('agentIsland.native.permissionPromptTitleWithTool', { toolName });
  const codeContent = formatToolInput(toolName, input);
  const challengeUrl = toolName === 'mcp_url' && typeof input.url === 'string' && /^https?:\/\//i.test(input.url)
    ? input.url : null;
  const sessionSuggestions = useMemo(() => filterSessionScopedSuggestions(suggestions), [suggestions]);
  const canAlwaysAllowForSession = sessionSuggestions.length > 0;
  // 这个按钮加的是 agent 给的一条具体规则(Bash 多为 `curl:*` 这类前缀模式),
  // 范围远小于「总是允许」的字面。把范围写到按钮上,别让用户猜。
  // 描述不全时返回 null(见该函数顶注:点击会转发**全部** suggestions,文案漏项就是说谎),
  // 此时退回不声称范围的原文案。分隔符按当前语言取 —— 顿号不能漏进英文句子。
  const scopeLabels = useMemo(
    () => describeSessionPermissionScope(sessionSuggestions),
    [sessionSuggestions],
  );
  const allowScope = scopeLabels?.join(t('newChat.permissionPrompt.ruleSeparator')) ?? null;

  // ── Action handlers ──

  const handleAllowOnce = useCallback(() => {
    onRespond({
      behavior: 'allow',
    });
  }, [onRespond]);

  const handleAlwaysAllow = useCallback(() => {
    if (!canAlwaysAllowForSession) {
      handleAllowOnce();
      return;
    }
    onRespond({
      behavior: 'allow',
      updatedPermissions: sessionSuggestions,
      decisionClassification: 'user_permanent',
    });
  }, [canAlwaysAllowForSession, handleAllowOnce, onRespond, sessionSuggestions]);

  const handleDeny = useCallback(() => {
    onRespond({
      behavior: 'deny',
      message: 'User denied',
      decisionClassification: 'user_reject',
    });
  }, [onRespond]);

  // ── Keyboard shortcuts ──

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // 按键已有归属时不替用户做授权决定：输入法组字、正在打字、刚被菜单处理的 Esc、
      // 焦点在「拒绝」等按钮上的回车（交给按钮本身激活）都让位。
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      const shortcutKind =
        e.key === 'Escape' ? 'dismiss' : e.ctrlKey || e.metaKey ? 'modifiedActivate' : 'activate';
      if (shouldCardShortcutYield(e, shortcutKind, cardRef.current)) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleAlwaysAllow();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        handleAllowOnce();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleDeny();
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleAllowOnce, handleAlwaysAllow, handleDeny]);

  // ── Render ──

  return (
    <div
      ref={cardRef}
      className={cn(
        'w-full max-w-[914px] rounded-xl border p-4',
        'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      {/* Title */}
      <p className="text-15 font-semibold leading-tight text-[var(--chat-input-text)]">
        {displayTitle}
      </p>

      {/* Description */}
      {promptDescription && (
        <p className="mt-1.5 text-13 font-normal leading-tight text-[var(--status-bar-meta)]">
          {promptDescription}
        </p>
      )}

      {/* Code block */}
      <div
        className={cn(
          'mt-3 max-h-[120px] overflow-auto rounded-[8px] border px-3.5 py-2.5',
          'border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]',
          'font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-relaxed text-[var(--chat-input-text)]',
        )}
      >
        {challengeUrl ? (
          <a
            className="break-all underline"
            href={challengeUrl}
            onClick={(event) => {
              event.preventDefault();
              void window.electronAPI.openExternal(challengeUrl);
            }}
          >
            {challengeUrl}
          </a>
        ) : <pre className="whitespace-pre-wrap break-all">{codeContent}</pre>}
      </div>

      {/* Action buttons — inline text + kbd badges, right-aligned.
          flex-wrap:带范围的「本对话都允许 …」按钮会比原来长,窄宽(doc rail portal)
          下允许整行折行,而不是把 Deny / Allow once 挤出容器。 */}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {/* Deny */}
        <Button
          pressFeedback={false}
          variant="secondary"
          size="lg"
          onClick={handleDeny}
          className={secondaryActionClass}
        >
          <span>{t('agentIsland.native.deny')}</span>
          <kbd className="rounded-[4px] border border-[var(--chat-input-border)] bg-[var(--perm-code-bg)] px-1.5 py-[1px] text-11 font-normal text-[var(--status-bar-meta)]">
            Esc
          </kbd>
        </Button>

        {canAlwaysAllowForSession && (
          // 有具体规则就把范围写进按钮(`本对话都允许 Bash(curl:*)`),没有则退回原文案。
          // tooltip 补两件按钮里放不下的事:完整规则(长命令会被 truncate)、以及
          // 「作用于整个对话」——用户容易把「本对话」读成「这一次来回」。
          // 列不出范围时(Codex 的会话级放行只给一个不带规则的标记,范围由 app-server 定)
          // 换成只讲时效的说法:一条都没列出还说「只限这里列出的范围」就是虚假安心。
          <Tip
            text={
              allowScope
                ? `${allowScope}\n${t('newChat.permissionPrompt.alwaysAllowScopedHint')}`
                : t('newChat.permissionPrompt.alwaysAllowSessionHint')
            }
            side="top"
            contentClassName="max-w-[320px] whitespace-pre-line break-all text-left"
          >
            <Button
              pressFeedback={false}
              variant="secondary"
              size="lg"
              onClick={handleAlwaysAllow}
              className={cn(secondaryActionClass, 'min-w-0 max-w-[min(100%,460px)]')}
            >
              <span className="min-w-0 truncate">
                {allowScope
                  ? t('newChat.permissionPrompt.alwaysAllowScoped', { scope: allowScope })
                  : t('agentIsland.native.alwaysAllowForSession')}
              </span>
              <kbd className="shrink-0 rounded-[4px] border border-[var(--chat-input-border)] bg-[var(--perm-code-bg)] px-1.5 py-[1px] text-11 font-normal text-[var(--status-bar-meta)]">
                Ctrl
              </kbd>
              <kbd className="-ml-1 shrink-0 rounded-[4px] border border-[var(--chat-input-border)] bg-[var(--perm-code-bg)] px-1.5 py-[1px] text-11 font-normal text-[var(--status-bar-meta)]">
                Enter
              </kbd>
            </Button>
          </Tip>
        )}

        {/* Allow once (primary) */}
        <Button
          pressFeedback={false}
          variant="secondary"
          size="lg"
          onClick={handleAllowOnce}
          className={allowActionClass}
        >
          <span>{t('agentIsland.native.allowOnce')}</span>
          <kbd className="rounded-[4px] border border-[var(--perm-allow-kbd-border)] bg-[var(--perm-allow-kbd-bg)] px-1.5 py-[1px] text-11 font-normal text-[var(--perm-allow-btn-text)] opacity-70">
            Enter
          </kbd>
        </Button>
      </div>
    </div>
  );
}
