import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCindyDocsMcpServer } from '@cindy/mcps/docs-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeDocsOutputOnNode } from '../src/nodeDocsOutputWriter';

let base: string;
let root: string;
let client: Client;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-docs-e2e-'));
  root = path.join(base, 'workspace');
  await fs.mkdir(root);
  const server = createCindyDocsMcpServer(
    { writeDocsOutput: writeDocsOutputOnNode },
    { agentKind: 'claude-code', workingDir: root },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'docs-test', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await fs.rm(base, { recursive: true, force: true });
});

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((part) => part.text ?? '').join('');
}

describe('kwork_docs on the execution node', () => {
  it('exposes only the tools a node can serve (no render_pdf / inspect_pdf)', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual(['make_docx', 'make_pptx', 'make_xlsx', 'read_sheet']);
  });

  it('writes a real docx into the workdir and refuses to overwrite it on a second call', async () => {
    const args = { markdown: '# 周报\n\n本周完成了三项工作。', outPath: 'documents/weekly.docx', title: '周报' };
    const first = await client.callTool({ name: 'make_docx', arguments: args });
    expect(first.isError).not.toBe(true);
    const bytes = await fs.readFile(path.join(root, 'documents', 'weekly.docx'));
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');

    const second = await client.callTool({ name: 'make_docx', arguments: args });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain('FILE_EXISTS');
  });
});
