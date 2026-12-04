/**
 * 后台命令输出文件的读取边界(本机会话)。
 *
 * 输出文件在工作区之外,可读范围完全靠「HOME 归属 + tasks/<taskId>.output 形状」
 * 两条校验兜住 —— 这组用例就是那条边界,放宽任一条都会变成任意文件读取。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readTaskOutputTail, resolveTaskOutputPath } from '../task-output/reader';

let tmp: string;
let home: string;
let tasksDir: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'task-output-'));
  home = path.join(tmp, 'home');
  tasksDir = path.join(home, 'tmp', 'claude-1', 'proj', 'sess', 'tasks');
  mkdirSync(tasksDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeOutput(taskId: string, text: string): string {
  const target = path.join(tasksDir, `${taskId}.output`);
  writeFileSync(target, text, 'utf8');
  return target;
}

describe('resolveTaskOutputPath', () => {
  it('接受 HOME 内、属于该 taskId 的 tasks/<id>.output', async () => {
    const target = writeOutput('abc123', 'x');
    expect(await resolveTaskOutputPath(home, 'abc123', target)).toBe(path.resolve(target));
  });

  it('拒绝 HOME 之外的路径', async () => {
    const outside = path.join(tmp, 'tasks');
    mkdirSync(outside);
    const target = path.join(outside, 'abc123.output');
    writeFileSync(target, 'secret', 'utf8');
    expect(await resolveTaskOutputPath(home, 'abc123', target)).toBeNull();
  });

  it('拒绝别的任务的输出文件', async () => {
    const target = writeOutput('other', 'not yours');
    expect(await resolveTaskOutputPath(home, 'abc123', target)).toBeNull();
  });

  it('拒绝不在 tasks 目录下的同名文件', async () => {
    const target = path.join(home, 'abc123.output');
    writeFileSync(target, 'nope', 'utf8');
    expect(await resolveTaskOutputPath(home, 'abc123', target)).toBeNull();
  });

  it('拒绝相对路径与带分隔符的 taskId', async () => {
    expect(await resolveTaskOutputPath(home, 'abc123', 'tasks/abc123.output')).toBeNull();
    expect(
      await resolveTaskOutputPath(home, '../abc123', path.join(tasksDir, '../abc123.output')),
    ).toBeNull();
  });

  it('拒绝指向 HOME 外的符号链接(resolve 后再判归属)', async () => {
    const secret = path.join(tmp, 'secret.txt');
    writeFileSync(secret, 'credentials', 'utf8');
    const link = path.join(tasksDir, 'abc123.output');
    symlinkSync(secret, link);
    expect(await resolveTaskOutputPath(home, 'abc123', link)).toBeNull();
  });

  it('拒绝指向 HOME 内其它文件的符号链接(真实路径再过一遍形状)', async () => {
    const credentials = path.join(home, '.credentials.json');
    writeFileSync(credentials, 'token', 'utf8');
    const link = path.join(tasksDir, 'abc123.output');
    symlinkSync(credentials, link);
    expect(await resolveTaskOutputPath(home, 'abc123', link)).toBeNull();
  });
});

describe('readTaskOutputTail', () => {
  it('小文件整读,truncated=false', async () => {
    const target = writeOutput('abc123', 'hello\nworld\n');
    const res = await readTaskOutputTail(home, 'abc123', target);
    expect(res?.content).toBe('hello\nworld\n');
    expect(res?.size).toBe(12);
    expect(res?.truncated).toBe(false);
  });

  it('大文件只读尾部,truncated=true', async () => {
    const target = writeOutput('abc123', `${'x'.repeat(5000)}TAIL`);
    const res = await readTaskOutputTail(home, 'abc123', target, 1024);
    expect(res?.truncated).toBe(true);
    expect(res?.content).toHaveLength(1024);
    expect(res?.content.endsWith('TAIL')).toBe(true);
    expect(res?.size).toBe(5004);
  });

  it('文件不存在返回 null(任务刚启动尚未落盘是常态)', async () => {
    const res = await readTaskOutputTail(home, 'nope', path.join(tasksDir, 'nope.output'));
    expect(res).toBeNull();
  });

  it('校验不过返回 null,不抛', async () => {
    const outside = path.join(tmp, 'secret.txt');
    writeFileSync(outside, 'credentials', 'utf8');
    await expect(readTaskOutputTail(home, 'abc123', outside)).resolves.toBeNull();
  });
});
