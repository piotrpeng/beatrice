import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createKworkMemoryMcpServer } from '@cindy/mcps/memory-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/cli.js';
import { createNodeMemoryManager, createStderrLogger } from '../src/manager.js';

const SCOPE = 'ssh:awb:awb://ws-1';

function shard(description: string, updatedAt: string, body: string): string {
  // 与桌面 storage 写出的格式一致:updatedAt 是带引号的 ISO 字符串
  return `---\ntitle: T\ndescription: ${description}\ntype: feedback\nupdatedAt: '${updatedAt}'\n---\n${body}\n`;
}

let stateDir: string;
let manager: ReturnType<typeof createNodeMemoryManager>;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-memory-'));
  manager = createNodeMemoryManager(stateDir, createStderrLogger('test'));
});

afterEach(async () => {
  manager.dispose();
  await fs.rm(stateDir, { recursive: true, force: true });
});

async function run(request: unknown) {
  const result = await runCli(request, manager, stateDir);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.data as Record<string, any>;
}

describe('memory import', () => {
  it('keeps both copies of a conflicting entry and is idempotent across devices', async () => {
    const older = shard('from laptop', '2026-01-01T00:00:00.000Z', 'old body');
    const newer = shard('from desktop', '2026-02-01T00:00:00.000Z', 'new body');

    await run({ op: 'import', partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content: newer }] }] });
    const second = await run({
      op: 'import',
      partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content: older }] }],
    });
    expect(second.reports[0].keptAside).toEqual([{ filename: 'feedback_x.md', to: 'feedback_x-2.md' }]);

    // 两台电脑都再传一次:什么都不变
    for (const content of [older, newer]) {
      const again = await run({
        op: 'import',
        partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content }] }],
      });
      expect(again.reports[0].skipped).toEqual(['feedback_x.md']);
    }

    const { index } = await run({ op: 'index', scope: SCOPE });
    expect(index).toContain('[feedback_x.md] T — from desktop');
    expect(index).toContain('[feedback_x-2.md] T — from laptop');
  });

  it('moves the existing copy aside when the uploaded one is newer', async () => {
    const older = shard('server copy', '2026-01-01T00:00:00.000Z', 'a');
    const newer = shard('uploaded', '2026-03-01T00:00:00.000Z', 'b');
    await run({ op: 'import', partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content: older }] }] });
    const r = await run({
      op: 'import',
      partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content: newer }] }],
    });
    expect(r.reports[0].replaced).toEqual([{ filename: 'feedback_x.md', movedExistingTo: 'feedback_x-2.md' }]);
    const { partitions } = await run({ op: 'export' });
    const byName = Object.fromEntries(
      partitions[0].records.map((rec: any) => [rec.filename, rec.frontmatter.description]),
    );
    expect(byName).toEqual({ 'feedback_x.md': 'uploaded', 'feedback_x-2.md': 'server copy' });
  });

  it('rejects names that are not memory shards', async () => {
    const r = await run({
      op: 'import',
      partitions: [
        {
          scope: SCOPE,
          files: [
            { filename: '../escape.md', content: 'x' },
            { filename: 'MEMORY.md', content: 'x' },
          ],
        },
      ],
    });
    expect(r.reports[0].rejected.map((x: any) => x.filename)).toEqual(['../escape.md', 'MEMORY.md']);
  });
});

describe('memory index / reset', () => {
  it('returns the empty-store index for a scope that has no memories yet', async () => {
    const { index } = await run({ op: 'index', scope: 'ssh:awb:ssh://h/dir' });
    expect(index).toContain('no memories saved yet');
  });

  it('reset clears every partition', async () => {
    const content = shard('d', '2026-01-01T00:00:00.000Z', 'b');
    await run({
      op: 'import',
      partitions: [
        { scope: SCOPE, files: [{ filename: 'feedback_x.md', content }] },
        { scope: 'ssh:awb:ssh://h/dir', files: [{ filename: 'feedback_x.md', content }] },
      ],
    });
    expect((await run({ op: 'export' })).partitions).toHaveLength(2);
    await run({ op: 'reset' });
    expect((await run({ op: 'export' })).partitions).toEqual([]);
  });

  it('delete removes one entry and rejects names outside the store', async () => {
    const content = shard('d', '2026-01-01T00:00:00.000Z', 'b');
    await run({
      op: 'import',
      partitions: [{ scope: SCOPE, files: [{ filename: 'feedback_x.md', content }, { filename: 'feedback_y.md', content: content + 'y' }] }],
    });
    await run({ op: 'delete', scope: SCOPE, filename: 'feedback_x.md' });
    const { partitions } = await run({ op: 'export' });
    expect(partitions[0].records.map((r: any) => r.filename)).toEqual(['feedback_y.md']);
    expect(await runCli({ op: 'delete', scope: SCOPE, filename: '../meta.json' }, manager, stateDir)).toMatchObject({
      ok: false,
    });
  });

  it('rejects unknown ops and missing scope', async () => {
    expect(await runCli({ op: 'nope' }, manager, stateDir)).toMatchObject({ ok: false, code: 'bad_params' });
    expect(await runCli({ op: 'index' }, manager, stateDir)).toMatchObject({ ok: false, code: 'bad_params' });
  });
});

describe('search through node:sqlite', () => {
  it('finds imported entries via the FTS index', async () => {
    await run({
      op: 'import',
      partitions: [
        {
          scope: SCOPE,
          files: [{ filename: 'feedback_x.md', content: shard('d', '2026-01-01T00:00:00.000Z', '跑仿真前先看 license 够不够') }],
        },
      ],
    });
    const hits = await (await manager.getStore(SCOPE)).search('license');
    expect(hits.map((h) => h.filename)).toEqual(['feedback_x.md']);
  });
});

describe('memory shard names through the execution-node MCP', () => {
  it.each([SCOPE, 'ssh:host:ssh://host/repo'])('updates and consolidates existing names in %s', async (scope) => {
    const filename = 'feedback_feedback_notes.md';
    const source = 'feedback_source.md';
    await run({
      op: 'import',
      partitions: [{
        scope,
        files: [
          { filename, content: shard('legacy', '2026-01-01T00:00:00.000Z', 'legacy body') },
          { filename: source, content: shard('source', '2026-01-01T00:00:00.000Z', 'source body') },
        ],
      }],
    });

    const server = createKworkMemoryMcpServer({ getManager: () => manager, workdir: scope });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'memory-node-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const [entry] = result.content as Array<{ text: string }>;
      return JSON.parse(entry.text);
    };
    const options = { type: 'feedback', title: 'Notes', description: 'Current notes', body: 'updated body' };

    try {
      expect((await run({ op: 'index', scope })).index).toContain(filename);
      expect(await invoke('memory_write', { ...options, name: filename, mode: 'update' })).toMatchObject({
        ok: true, data: { filename },
      });

      expect(await invoke('memory_write', { ...options, name: 'notes', mode: 'append', body: 'extra' })).toMatchObject({
        ok: true, data: { filename },
      });
      expect(await invoke('memory_write', { ...options, name: 'notes' })).toMatchObject({
        ok: false, code: 'ALREADY_EXISTS',
      });

      for (const name of ['../feedback_notes.md', 'MEMORY.md', 'project_notes.MD', 'feedback_notes.md.md']) {
        expect(await invoke('memory_write', { ...options, name })).toMatchObject({
          ok: false, code: 'INVALID_PARAMS',
        });
      }

      expect(await invoke('memory_consolidate', {
        target: { ...options, name: filename, body: 'merged body' },
        sources: [filename, source],
      })).toMatchObject({ ok: true, data: { deletedSources: [source] } });
      const { partitions } = await run({ op: 'export' });
      expect(partitions[0].records).toMatchObject([{ filename, body: 'merged body' }]);

      // Two different stored files can share the address of a legacy shard.
      const canonical = 'feedback_notes.md';
      expect(await invoke('memory_write', { ...options, name: canonical })).toMatchObject({
        ok: true, data: { filename: canonical },
      });
      expect(await invoke('memory_write', { ...options, name: 'notes', mode: 'update' })).toMatchObject({
        ok: false, code: 'INVALID_PARAMS', message: expect.stringContaining('ambiguous-address'),
      });
      expect(await invoke('memory_write', { ...options, name: filename, mode: 'update' })).toMatchObject({
        ok: true, data: { filename },
      });
      const concurrent = await Promise.all(['parallel', 'feedback_parallel.md'].map((name) =>
        invoke('memory_write', { ...options, name }),
      ));
      expect(concurrent.map((result) => result.ok ? 'ok' : result.code).sort())
        .toEqual(['ALREADY_EXISTS', 'ok']);
    } finally {
      await client.close();
    }
  });
});
