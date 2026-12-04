import { createContext, useContext, type ReactNode } from 'react';
import type { PluggableList } from 'unified';
import type { ChatQuote } from '@/lib/chatQuotes';

/** Backend-owned operations. An absent callback is an unavailable capability. */
export interface ConversationMessageActions {
  copyLinkText?: string;
  addToChat?: () => void;
  fork?: () => Promise<void>;
  rewind?: () => Promise<void>;
  edit?: (text: string) => Promise<void>;
  beginEdit?: () => void;
  delete?: () => Promise<void>;
}

export interface ConversationMessageBackend {
  shareScope: string;
  actions: (clientId: string) => ConversationMessageActions;
  quote: (quote: ChatQuote) => void;
  /** Team 对话可对已完成的回复做选区批注。 */
  prepareAnnotation?: (selection: Selection) => (() => void) | null;
  annotationSourceId?: (clientId: string) => string | undefined;
  /** 看图层「发送到对话」：图片作为附件放进这个对话的输入框 */
  attachImage?: (file: File) => void;
  renderAssistantPrefix?: (clientId: string) => ReactNode;
  renderUserPrefix?: (clientId: string) => ReactNode;
  renderAttachments?: (clientId: string) => ReactNode;
  renderFailure?: (clientId: string) => ReactNode;
  transformMarkdown?: (content: string) => string;
  remarkPlugins?: PluggableList;
  renderUserMarkdown?: (content: string) => ReactNode | null;
  renderLink?: (href: string, children: ReactNode) => ReactNode;
  renderImage?: (src: string, alt: string, dimensions?: { width?: string | number; height?: string | number }) => ReactNode;
}

const Context = createContext<ConversationMessageBackend | null>(null);
export const ConversationMessageBackendProvider = Context.Provider;
export function useConversationMessageBackend() { return useContext(Context); }
