/**
 * 评论和对话输入框草稿（照 Multica comment-draft-store / chat-input）：正文 + 批注 + 回复目标 + 已传好的附件（照 Multica draft-upload），只存在本机 localStorage（每次改动同步写；打字的防抖在编辑器层，见 CommentEditor），
 * 按「账号 + 团队空间 + 任务 + 回复目标 / 正在编辑的评论」分键，30 天没动的丢掉。退出登录清掉全部；团队空间删了、我被移出 / 离开时清掉那个空间的。
 *
 *   const key = draftKeys.reply(spaceId, issueId, rootId);
 *   const draft = useCommentDraft(key);
 *   commentDrafts.setContent(key, markdown);
 */
import { useSyncExternalStore } from 'react';

import type { UploadedBlob } from '../issues/attachments';
import { MAX_REPLY_ANNOTATIONS, normalizeReplyAnnotations, type ReplyAnnotation } from './annotations';

export interface CommentDraft {
  /** 正文 Markdown（提及是结构化链接） */
  content: string;
  annotations: ReplyAnnotation[];
  /** 回复草稿：第一条评论批注确定具体回复哪条（可以是嵌套回复） */
  replyTarget?: { commentId: string; actorName: string };
  /** 已上传、还没随评论发出的附件；上传中的不进草稿，刷新时就没了（照 Multica 丢掉刷新前没传完的） */
  attachments: UploadedBlob[];
  /** 网络结果不明确的对话提交，切走再回来重试同一份输入时沿用。 */
  chatSubmission?: ChatSubmission;
  commentSubmission?: CommentSubmission;
  pendingAnnotation?: { annotation: ReplyAnnotation; existing: boolean };
  updatedAt: number;
}

type CommentSubmissionFields = {
  content: string;
  parent_id: string | null;
  attachment_ids: string[];
  inline_attachment_ids: string[];
  suppress_employee_ids: string[];
  steer_run_ids: string[];
};

interface CommentSubmission extends CommentSubmissionFields {
  requestId: string;
  signature: string;
}

export interface ChatSubmission {
  chatId: string;
  employeeId: string;
  draftSignature: string;
  body: string;
  requestId: string;
}

export const draftKeys = {
  /** 任务底部的新评论（任务描述的批注也进这里） */
  new: (spaceId: string, issueId: string) => `${spaceId}:new:${issueId}`,
  /** 某条讨论里的回复 */
  reply: (spaceId: string, issueId: string, rootId: string) => `${spaceId}:reply:${issueId}:${rootId}`,
  /** 编辑某条已发的评论（照 Multica edit 草稿；内容和原文一样时不存） */
  edit: (spaceId: string, issueId: string, commentId: string) => `${spaceId}:edit:${issueId}:${commentId}`,
  /** 对话输入框（照 Multica chat-input 按会话存草稿）：scope 是对话 id，新对话是 `new`，任务页分栏的新对话是 `new:dock` */
  chat: (spaceId: string, scope: string) => `${spaceId}:chat:${scope}`,
};

const STORAGE_KEY = 'kwork.team.commentDrafts.v1';
let ownerId: string | null = null;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY: CommentDraft = { content: '', annotations: [], attachments: [], updatedAt: 0 };

const isBlob = (b: unknown): b is UploadedBlob =>
  typeof b === 'object' && b !== null && typeof (b as UploadedBlob).id === 'string' && typeof (b as UploadedBlob).filename === 'string';
const isEmpty = (d: Pick<CommentDraft, 'content' | 'annotations' | 'attachments' | 'chatSubmission' | 'pendingAnnotation' | 'commentSubmission'>) =>
  !d.content.trim() && !d.annotations.length && !d.attachments.length && !d.chatSubmission && !d.pendingAnnotation && !d.commentSubmission;

function readChatSubmission(value: Partial<ChatSubmission> | undefined): ChatSubmission | undefined {
  if (!value || typeof value.chatId !== 'string' || typeof value.employeeId !== 'string' ||
      typeof value.draftSignature !== 'string' || typeof value.body !== 'string' || typeof value.requestId !== 'string') return;
  return { chatId: value.chatId, employeeId: value.employeeId, draftSignature: value.draftSignature, body: value.body, requestId: value.requestId };
}

function load(): Record<string, CommentDraft> {
  if (!ownerId) return {};
  try {
    const raw = JSON.parse(localStorage.getItem(`${STORAGE_KEY}:${ownerId}`) || '{}') as Record<string, Partial<CommentDraft>>;
    const cutoff = Date.now() - TTL_MS;
    const out: Record<string, CommentDraft> = {};
    for (const [k, v] of Object.entries(raw)) {
      const annotations = normalizeReplyAnnotations(v?.annotations);
      const content = typeof v?.content === 'string' ? v.content : '';
      const attachments = Array.isArray(v?.attachments) ? v.attachments.filter(isBlob) : [];
      const chatSubmission = readChatSubmission(v?.chatSubmission);
      const pending = v?.pendingAnnotation;
      const [annotation] = normalizeReplyAnnotations(pending ? [pending.annotation] : []);
      const pendingAnnotation = annotation ? { annotation, existing: pending?.existing === true } : undefined;
      const submission = v?.commentSubmission;
      const commentSubmission = typeof submission?.requestId === 'string' && typeof submission.signature === 'string'
        && typeof submission.content === 'string' ? submission : undefined;
      const draft = { content, annotations, attachments, chatSubmission, pendingAnnotation, commentSubmission };
      if (typeof v?.updatedAt !== 'number' || v.updatedAt < cutoff || isEmpty(draft)) continue;
      out[k] = { ...draft, replyTarget: annotations.length ? v.replyTarget : undefined, updatedAt: v.updatedAt };
    }
    return out;
  } catch {
    return {};
  }
}

let drafts: Record<string, CommentDraft> | null = null;
const listeners = new Set<() => void>();
const all = () => (drafts ??= load());
/** 每清空（发出 / 丢弃）一次加一：清空前开始的上传传完后不再落进新草稿（照 Multica upload-coordinator 的代次校验） */
const generations = new Map<string, number>();
let lastGeneration = 0;
let baseGeneration = 0;

export function setCommentDraftOwner(nextOwnerId: string | null): void {
  if (nextOwnerId === ownerId) return;
  if (ownerId) commentDrafts.clearAll();
  ownerId = nextOwnerId;
  drafts = null;
  pendingSubmissions.clear();
  baseGeneration = ++lastGeneration;
  generations.clear();
  listeners.forEach((listener) => listener());
}

function save(map: Record<string, CommentDraft>) {
  drafts = map;
  try {
    if (ownerId) localStorage.setItem(`${STORAGE_KEY}:${ownerId}`, JSON.stringify(drafts));
  } catch {
    // 存不下就只留在内存
  }
  listeners.forEach((l) => l());
}

function write(key: string, next: Omit<CommentDraft, 'updatedAt'>) {
  const map = { ...all() };
  if (isEmpty(next)) delete map[key];
  else map[key] = { ...next, replyTarget: next.annotations.length ? next.replyTarget : undefined, updatedAt: Date.now() };
  save(map);
}

export const commentDrafts = {
  get: (key: string): CommentDraft => all()[key] ?? EMPTY,
  setCommentSubmission(key: string, signature: string, fields: CommentSubmissionFields): CommentSubmission {
    const cur = this.get(key);
    const submission = { ...fields, requestId: crypto.randomUUID(), signature };
    write(key, { ...cur, commentSubmission: submission });
    return submission;
  },
  clearCommentRequest(key: string, requestId: string) {
    const cur = this.get(key);
    if (cur.commentSubmission?.requestId === requestId) write(key, { ...cur, commentSubmission: undefined });
  },
  setPendingAnnotation(key: string, pendingAnnotation: CommentDraft['pendingAnnotation']) {
    const cur = this.get(key);
    if (cur.pendingAnnotation !== pendingAnnotation) write(key, { ...cur, pendingAnnotation });
  },
  setContent(key: string, content: string) {
    const cur = this.get(key);
    if (cur.content !== content) write(key, { ...cur, content });
  },
  setChatSubmission(key: string, chatSubmission: ChatSubmission) {
    write(key, { ...this.get(key), chatSubmission });
  },
  clearChatSubmission(key: string, requestId: string) {
    const cur = this.get(key);
    if (cur.chatSubmission?.requestId === requestId) write(key, { ...cur, chatSubmission: undefined });
  },
  /** 超过 20 条返回 false；同一处引用再加一次就是改意见 */
  addAnnotation(key: string, annotation: ReplyAnnotation): boolean {
    const cur = this.get(key);
    if (cur.annotations.length >= MAX_REPLY_ANNOTATIONS) return false;
    const isReply = key.includes(':reply:');
    write(key, {
      ...cur,
      annotations: [...cur.annotations, annotation],
      replyTarget:
        cur.replyTarget ?? (isReply ? { commentId: annotation.sourceCommentId, actorName: annotation.sourceActorName } : undefined),
    });
    return true;
  },
  updateAnnotation(key: string, id: string, note: string) {
    const cur = this.get(key);
    write(key, { ...cur, annotations: cur.annotations.map((a) => (a.id === id ? { ...a, note } : a)) });
  },
  removeAnnotation(key: string, id: string) {
    const cur = this.get(key);
    write(key, { ...cur, annotations: cur.annotations.filter((a) => a.id !== id) });
  },
  /** 这份草稿当前的代次；上传开始时记下，传完交给 addAttachments */
  generation: (key: string): number => generations.get(key) ?? baseGeneration,
  /** 传好的附件进草稿；草稿在上传期间被清空过（代次变了）就丢掉 */
  addAttachments(key: string, blobs: UploadedBlob[], generation: number) {
    if (!blobs.length || generation !== this.generation(key)) return;
    const cur = this.get(key);
    write(key, { ...cur, attachments: [...cur.attachments, ...blobs] });
  },
  /** 整体换掉附件列表（输入框里增删附件都是给整份新列表） */
  setAttachments(key: string, attachments: UploadedBlob[]) {
    const cur = this.get(key);
    write(key, { ...cur, attachments });
  },
  removeAttachment(key: string, id: string) {
    const cur = this.get(key);
    write(key, { ...cur, attachments: cur.attachments.filter((a) => a.id !== id) });
  },
  clear(key: string) {
    generations.set(key, ++lastGeneration);
    if (all()[key]) write(key, { content: '', annotations: [], attachments: [] });
  },
  /** 退出登录（照 Multica clearClientSessionData） */
  clearAll() {
    baseGeneration = ++lastGeneration;
    generations.clear();
    save({});
  },
  /** 团队空间删了 / 我不在里面了（照 Multica clearWorkspaceStorage） */
  clearSpace(spaceId: string) {
    const map = all();
    const kept = Object.fromEntries(Object.entries(map).filter(([k]) => !k.startsWith(`${spaceId}:`)));
    if (Object.keys(kept).length !== Object.keys(map).length) save(kept);
  },
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCommentDraft(key: string): CommentDraft {
  return useSyncExternalStore(subscribe, () => commentDrafts.get(key));
}

export function useDraftAnnotations(key: string): ReplyAnnotation[] {
  return useSyncExternalStore(subscribe, () => commentDrafts.get(key).annotations);
}

/** 批注计数浮层「点引用回到原位」：每份草稿由所在讨论 / 描述登记一个定位函数。 */
const editors = new Map<string, (id: string) => boolean>();

export function registerAnnotationEditor(key: string, edit: (id: string) => boolean): () => void {
  editors.set(key, edit);
  return () => {
    if (editors.get(key) === edit) editors.delete(key);
  };
}

export function editAnnotationAtSource(key: string, id: string): boolean {
  return editors.get(key)?.(id) ?? false;
}

// 批注和评论共用草稿。讨论下的真实回复框可能还没挂上，保存批注会唤醒它。
// 等它接管这一次发送，离开原文时取消还没接管的动作。
const draftSubmitters = new Map<string, () => void>();
const pendingSubmissions = new Set<string>();

export function registerAnnotationSubmitter(key: string, submit: () => void): () => void {
  draftSubmitters.set(key, submit);
  if (pendingSubmissions.has(key)) {
    queueMicrotask(() => {
      if (draftSubmitters.get(key) === submit && pendingSubmissions.delete(key)) submit();
    });
  }
  return () => {
    if (draftSubmitters.get(key) === submit) draftSubmitters.delete(key);
  };
}

export function requestAnnotationSubmit(key: string): void {
  const submit = draftSubmitters.get(key);
  if (!submit) {
    pendingSubmissions.add(key);
    return;
  }
  pendingSubmissions.delete(key);
  submit();
}

export function cancelAnnotationSubmit(key: string): void {
  pendingSubmissions.delete(key);
}

/** 测试用：丢掉内存缓存，下次从 localStorage 重读（模拟「关窗口再打开」） */
export function resetCommentDraftsForTest() {
  ownerId = 'test';
  drafts = null;
  pendingSubmissions.clear();
}
