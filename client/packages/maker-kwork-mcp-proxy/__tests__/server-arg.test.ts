/**
 * server-arg.test.ts —— `--server <name>` 解析。
 *
 * 校验从"精确匹配 CALLBACK_MCP_SERVERS 这 8 个写死的名字"放宽成"格式合法即
 * 可"之后,这个壳要能认内置能力名,也要能认用户自定义的本机 MCP id —— 真正
 * 认不认这个名字是 daemon 和桌面的事,这里只挡明显不合法的输入。
 */

import { describe, expect, it } from 'vitest';

import { CALLBACK_MCP_SERVERS } from '@cindy/maker-cc-manager';

import { parseServerArg } from '../src/server-arg.js';

describe('parseServerArg', () => {
  it('认内置的 8 个能力名', () => {
    for (const name of CALLBACK_MCP_SERVERS) {
      expect(parseServerArg(['--server', name])).toBe(name);
    }
  });

  it('也认格式合法的自定义 MCP id', () => {
    expect(parseServerArg(['--server', 'blender'])).toBe('blender');
    expect(parseServerArg(['--server', 'my-cool_tool-2'])).toBe('my-cool_tool-2');
  });

  it('没有 --server 或值为空时返回 null', () => {
    expect(parseServerArg([])).toBeNull();
    expect(parseServerArg(['--server'])).toBeNull();
    expect(parseServerArg(['--server', ''])).toBeNull();
    expect(parseServerArg(['--server', '   '])).toBeNull();
  });

  it('格式非法的值返回 null', () => {
    expect(parseServerArg(['--server', 'Blender'])).toBeNull(); // 大写
    expect(parseServerArg(['--server', 'has space'])).toBeNull();
    expect(parseServerArg(['--server', '../etc/passwd'])).toBeNull();
    expect(parseServerArg(['--server', 'a'.repeat(41)])).toBeNull(); // 超长
  });

  it('两端多余空白会被 trim', () => {
    expect(parseServerArg(['--server', '  blender  '])).toBe('blender');
  });
});
