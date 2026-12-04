// Modified by the Kwork project.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { NativeToolMedia, ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';
import { isProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import { ingestMedia } from './ingest';
import { sniffMediaMime } from './sniffMediaMime';
import type { LedgerDb } from './ledger';
import { createLogger } from '../logger';
import { isAwbBackedSession, resolveAwbBackedWorkdir } from '../../shared/awbProfile';

const log = createLogger('tool-process-media');
export interface ToolMediaOrigin {
  workdir: string;
  remoteHostId: string | null;
}

export { generatedImageMedia } from '../../shared/conversationProjection.js';

/** Native bytes never enter chat history. Store one managed copy for all clients. */
export async function materializeToolProcessMedia(
  items: NativeToolMedia[],
  db: LedgerDb,
  assertStillValid: () => void,
  origin?: ToolMediaOrigin,
): Promise<ProcessMediaRef[]> {
  const result: ProcessMediaRef[] = [];
  for (const item of items) {
    assertStillValid();
    try {
      const delivered = item.delivered ? { delivered: true } : {};
      if (item.url && isProcessMediaUrl(item.url)) {
        result.push({ kind: item.kind, url: item.url, ...delivered });
        continue;
      }
      const dataUrl = item.url?.match(
        /^data:((?:image|video)\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/,
      );
      const encoded = item.data ?? dataUrl?.[2];
      const sourcePath =
        item.path ?? (item.url?.startsWith('file:') ? fileURLToPath(item.url) : undefined);
      let buffer: Buffer;
      if (encoded) buffer = Buffer.from(encoded, 'base64');
      else if (sourcePath) {
        const mediaUrl = `xdt-file://local/?path=${encodeURIComponent(sourcePath)}`;
        if (origin && isAwbBackedSession(origin.workdir, origin.remoteHostId)) {
          // AWB 会话(含 ssh:// 项目)的 agent 跑在 Server 上,路径是 Server 上的;按
          // Server 工作区(ssh:// 项目是它的 scratch 工作区)经 awb-media 取字节。
          // 产品模式只有这两种项目,remoteHostId 非空即属此类,没有直连 SSH 的分支。
          const { serveAwbRemoteMedia } = await import('../file-browser/awb-media');
          const response = await serveAwbRemoteMedia(
            { workdir: resolveAwbBackedWorkdir(origin.workdir) },
            mediaUrl,
            null,
          );
          assertStillValid();
          if (!response.ok) continue;
          buffer = Buffer.from(await response.arrayBuffer());
        } else {
          buffer = await fs.readFile(sourcePath);
        }
      } else continue;
      assertStillValid();
      const mimeType = sniffMediaMime(buffer, item.mimeType ?? dataUrl?.[1]);
      if (!mimeType?.startsWith(item.kind + '/')) continue;
      const media = await ingestMedia({ buffer, mimeType, refs: [], assertStillValid }, db);
      result.push({ kind: item.kind, url: media.url, ...delivered });
    } catch {
      // One unavailable attachment must not hide the rest; owner changes still abort.
      assertStillValid();
      log.warn('Native tool attachment could not be stored', { kind: item.kind });
    }
  }
  return [...new Map(result.map((item) => [item.kind + ':' + item.url, item])).values()];
}
