import type { Root } from 'hast';
import type { PluggableList, Plugin } from 'unified';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const MIN_SOURCE_LENGTH = 1024;
const MAX_SOURCE_LENGTH = 32 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 96;

interface Entry {
  pipeline: PluggableList | undefined;
  tree: string;
  bytes: number;
}

interface CommentCache {
  entries: Map<string, Entry>;
  bytes: number;
}

// The exact transformed source and plugin list must still match. The owner
// generation releases parsed comments after account changes or runtime resets.
const caches = new WeakMap<ReturnType<typeof getDataOwnerGeneration>, CommentCache>();

export function commentMarkdownOptions(source: string, remarkPlugins: PluggableList, rehypePlugins: PluggableList,
  pipeline: PluggableList | undefined) {
  const original = { source, remarkPlugins, rehypePlugins };
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId || source.length < MIN_SOURCE_LENGTH || source.length > MAX_SOURCE_LENGTH) return original;

  let cache = caches.get(owner);
  if (!cache) {
    cache = { entries: new Map(), bytes: 0 };
    caches.set(owner, cache);
  }
  const { entries } = cache;
  const hit = entries.get(source);
  if (hit && hit.pipeline === pipeline) {
    entries.delete(source);
    entries.set(source, hit);
    const reuse: Plugin<[], Root> = () => () => JSON.parse(hit.tree) as Root;
    // react-markdown still applies URL policy and current React components to
    // a fresh tree. Only remark/rehype work on the original document is reused.
    return { source: '', remarkPlugins: [], rehypePlugins: [reuse] };
  }

  const remember: Plugin<[], Root> = () => (tree) => {
    let serialized: string;
    try {
      serialized = JSON.stringify(tree);
    } catch {
      return;
    }
    const bytes = 2 * (source.length + serialized.length);
    if (bytes > MAX_BYTES) return;
    const previous = entries.get(source);
    if (previous) cache.bytes -= previous.bytes;
    entries.delete(source);
    entries.set(source, { pipeline, tree: serialized, bytes });
    cache.bytes += bytes;
    for (const [oldest, entry] of entries) {
      if (entries.size <= MAX_ENTRIES && cache.bytes <= MAX_BYTES) break;
      cache.bytes -= entry.bytes;
      entries.delete(oldest);
    }
  };
  return { source, remarkPlugins, rehypePlugins: [...rehypePlugins, remember] };
}
