import { createHash } from 'node:crypto';
import { teamProcessMediaUrl, type NativeToolMedia, type ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';
import type { TeamConversationMedia } from '../../shared/teamConversation.js';
import path from 'node:path';
import type { TeamConversationFileInput, TeamConversationFileResult } from '../../shared/teamConversation.js';
import { readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';
import { requestRaw, teamRequest } from './teamHttp.js';

/** 访问票会在请求过程中轮换，归属检查只比较端点和稳定账号身份。 */
export function conversationFileScope(): string {
  const credentials = readAwbSessionCredentials();
  return credentials ? JSON.stringify([resolveAwbControlPlaneUrl(credentials), credentials.operator, credentials.user, credentials.nodeId]) : '';
}

/** 预览只驻内存，图片沿用 Team 字节上限；源码单独限制为 1 MiB。 */
export const TEAM_CONVERSATION_FILE_MAX_BYTES = 30 * 1024 * 1024;
export const TEAM_CONVERSATION_TEXT_MAX_BYTES = 1024 * 1024;
const TEXT_EXTENSIONS = new Set(('.txt .md .mdx .rst .log .csv .tsv .json .jsonl .jsonc .yaml .yml .toml .ini .conf .cfg .xml .html .htm .svg .css .scss .less .js .jsx .mjs .cjs .ts .tsx .py .pyi .sh .bash .zsh .fish .ps1 .bat .cmd .sql .go .rs .java .kt .kts .c .h .cc .cpp .hpp .cs .rb .php .swift .vue .svelte .lua .r .dart .ex .exs .erl .hrl .hs .scala .clj .cljs .dockerfile .makefile .gitignore .gitattributes .editorconfig').split(' '));
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'cmakelists.txt', 'license', 'readme']);
interface ChatFileTicket { node: { url: string }; token: string; root: string; path: string }

export function parseTeamConversationFileInput(raw: unknown): TeamConversationFileInput {
  const input = raw as Partial<TeamConversationFileInput> | null;
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['chatId', 'path'].includes(key)) ||
      typeof input.chatId !== 'string' || !/^[\w-]{1,128}$/.test(input.chatId) ||
      typeof input.path !== 'string' || !input.path || input.path.length > 8192 || /[\x00-\x1f\\]/.test(input.path)) {
    throw new Error('Invalid Team conversation file input');
  }
  return input as TeamConversationFileInput;
}

/** 按真实字节判定图片，SVG/HTML 等主动内容不能经 data URL 进入页面。 */
function imageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(bytes.toString('ascii', 8, 12))) return 'image/avif';
  return undefined;
}

const inlineMedia = new Map<string, Map<string, { bytes: Buffer; mimeType: string }>>();
let inlineScope = '';
let inlineBytes = 0;

export function clearTeamConversationMedia(chatId?: string): void {
  if (chatId) {
    for (const media of inlineMedia.get(chatId)?.values() ?? []) inlineBytes -= media.bytes.length;
    inlineMedia.delete(chatId);
  } else { inlineMedia.clear(); inlineScope = ''; inlineBytes = 0; }
}

function currentInlineMedia(chatId: string, scope: string): Map<string, { bytes: Buffer; mimeType: string }> {
  if (scope !== inlineScope) { clearTeamConversationMedia(); inlineScope = scope; }
  let values = inlineMedia.get(chatId);
  if (!values) inlineMedia.set(chatId, values = new Map());
  return values;
}

/** 图片字节只驻 main 内存；原始路径只经 CP 票读取，引用不携带票或节点地址。 */
export async function resolveTeamToolProcessMedia(chatId: string, runId: string, items: NativeToolMedia[], mappings: readonly TeamConversationMedia[]): Promise<ProcessMediaRef[]> {
  const scope = conversationFileScope();
  if (!scope) throw new Error('Team media requires a signed-in account');
  const refs: ProcessMediaRef[] = [];
  for (const item of items) {
    if (item.kind !== 'image') continue;
    let target = item.path;
    if (typeof item.data === 'string') {
      if (item.data.length > Math.ceil(TEAM_CONVERSATION_FILE_MAX_BYTES / 3) * 4) continue;
      const bytes = Buffer.from(item.data, 'base64');
      if (!bytes.length || bytes.length > TEAM_CONVERSATION_FILE_MAX_BYTES) continue;
      const mimeType = imageMime(bytes);
      if (!mimeType) continue;
      target = `inline/${createHash('sha256').update(bytes).digest('hex')}`;
      const values = currentInlineMedia(chatId, scope);
      if (!values.has(target)) {
        if (inlineBytes + bytes.length > TEAM_CONVERSATION_FILE_MAX_BYTES) continue;
        values.set(target, { mimeType, bytes });
        inlineBytes += bytes.length;
      }
    } else if (!target && typeof item.url === 'string' && !/^[a-z][a-z\d+.-]*:/i.test(item.url)) target = item.url;
    if (!target) continue;
    const mapping = [...mappings].reverse().find(media => media.runId === runId && (media.sourcePath === target || media.path === target));
    refs.push({ kind: item.kind, url: teamProcessMediaUrl(chatId, mapping?.path || target),
      ...(item.delivered ? { delivered: true } : {}) });
  }
  return refs;
}

/** 只有 CP 签发的聊天根目录票能访问节点固定下载端点，票和节点 URL 不出 main。 */
export async function readTeamConversationFile(input: TeamConversationFileInput, deps = { teamRequest, requestRaw, getScope: conversationFileScope }): Promise<TeamConversationFileResult> {
  const scope = deps.getScope();
  if (!scope) throw new Error('Team file requires a signed-in account');
  if (input.path.startsWith('inline/')) {
    const media = currentInlineMedia(input.chatId, scope).get(input.path);
    if (!media) throw new Error('Team inline image unavailable');
    return { mimeType: media.mimeType, byteLength: media.bytes.length,
      dataUrl: `data:${media.mimeType};base64,${media.bytes.toString('base64')}` };
  }
  const ticket = await deps.teamRequest<ChatFileTicket>('POST', `/team/v1/chats/${encodeURIComponent(input.chatId)}/file-access`, { path: input.path });
  if (!ticket || typeof ticket.root !== 'string' || !ticket.root.startsWith('/') ||
      typeof ticket.path !== 'string' || !ticket.path.startsWith(ticket.root.replace(/\/+$/, '') + '/') ||
      /[\x00-\x1f\\]/.test(ticket.path) || path.posix.normalize(ticket.path) !== ticket.path ||
      typeof ticket.token !== 'string' || !ticket.token || typeof ticket.node?.url !== 'string') throw new Error('Invalid Team file access ticket');
  const expected = path.posix.resolve(ticket.root, input.path);
  if (expected !== ticket.path) throw new Error('Team file access path mismatch');
  const endpoint = new URL(ticket.node.url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid Team file node');
  }
  const url = new URL(`${endpoint.toString().replace(/\/+$/, '')}/fs/download`);
  url.searchParams.set('path', ticket.path);
  if (scope !== deps.getScope()) throw new Error('Team file account changed');
  const fileName = path.posix.basename(input.path);
  const textPath = TEXT_EXTENSIONS.has(path.posix.extname(fileName).toLowerCase()) || TEXT_EXTENSIONS.has(fileName.toLowerCase()) || TEXT_NAMES.has(fileName.toLowerCase());
  const response = await deps.requestRaw(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${ticket.token}` },
    maxResponseBytes: textPath ? TEAM_CONVERSATION_TEXT_MAX_BYTES : TEAM_CONVERSATION_FILE_MAX_BYTES });
  if (scope !== deps.getScope()) throw new Error('Team file account changed');
  if (response.status !== 200 || response.body.length > TEAM_CONVERSATION_FILE_MAX_BYTES) throw new Error('Team conversation file unavailable');
  const mimeType = imageMime(response.body);
  if (mimeType) return { mimeType, byteLength: response.body.length, dataUrl: `data:${mimeType};base64,${response.body.toString('base64')}` };
  if (!textPath || response.body.length > TEAM_CONVERSATION_TEXT_MAX_BYTES) throw new Error('Unsupported Team conversation file');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(response.body); }
  catch { throw new Error('Unsupported Team conversation text encoding'); }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) throw new Error('Unsupported Team conversation binary file');
  // Renderer 只能将 text 交给只读源码组件，HTML/SVG 不生成可执行的 data URL。
  return { kind: 'text', text, fileName, mimeType: 'text/plain', byteLength: response.body.length };
}
