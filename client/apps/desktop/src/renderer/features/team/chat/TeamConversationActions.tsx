import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { TeamConversationAnchor } from '../../../../shared/teamConversation';
import type { ConversationMessageActions } from '@/components/chat/ConversationMessageBackend';
import { toast } from '@/lib/toast';
import { decodeTeamError } from '../api';
import { conversationCommand } from './conversationCommands';

/** Team only supplies operations; UserMessage/AssistantMessage own the shared UI. */
export function useTeamConversationActions({ chatId, anchors, revision, onChanged, onFork, link, addToChat }: {
  chatId: string | null;
  anchors: readonly TeamConversationAnchor[];
  revision: number;
  onChanged: () => void;
  onFork: (chatId: string) => void;
  link: (clientId: string) => string;
  addToChat: (clientId: string) => void;
}) {
  const { t } = useTranslation();
  const confirmDialog = useOptionalConfirmDialog();
  return useCallback((clientId: string): ConversationMessageActions => {
    const anchor = anchors.find((entry) => entry.clientId === clientId);
    const command = async (type: 'edit_resend' | 'rollback' | 'fork', text?: string) => {
      if (!chatId || !anchor?.sessionId) return;
      if (type === 'rollback' && !(await confirmDialog?.confirm({ title: t('chat.rewind.dialog.title'), description: t('chat.rewind.dialog.summaryRunning'), confirmText: t('chat.messageActionBar.rewind'), cancelText: t('chat.rewind.dialog.cancel'), confirmVariant: 'destructive' }))) return;
      try {
        const result = await conversationCommand(chatId, {
          expected_revision: revision, type,
          anchor: { kind: anchor.kind, session_id: anchor.sessionId, user_uuid: anchor.userUuid, assistant_uuid: anchor.assistantUuid, turn_id: anchor.turnId, thread_start: anchor.threadStart, seq: anchor.seq, run_id: anchor.runId },
          ...(type === 'edit_resend' ? { text } : {}),
        });
        if (result.result?.target_chat_id) onFork(result.result.target_chat_id);
      } catch (error) {
        toast.error(decodeTeamError(error).message);
        if (type !== 'rollback') throw error;
      } finally { onChanged(); }
    };
    const canEdit = anchor?.kind === 'user' && Boolean(anchor.sessionId && (anchor.engine === 'claude' ? anchor.userUuid : anchor.turnId || anchor.threadStart));
    const canRestore = Boolean(anchor?.sessionId && (anchor.engine === 'claude' ? anchor.assistantUuid : anchor.turnId || anchor.threadStart));
    return {
      copyLinkText: link(clientId), addToChat: () => addToChat(clientId),
      ...(canEdit ? { edit: (text: string) => command('edit_resend', text) } : {}),
      ...(canRestore ? { rewind: () => command('rollback'), fork: () => command('fork') } : {}),
    };
  }, [chatId, anchors, revision, onChanged, onFork, link, addToChat, confirmDialog, t]);
}
