/**
 * 后台 Bash 任务输出文件的尾部读取(本机会话)。
 *
 * Claude Code 把 `run_in_background` 任务的 stdout/stderr 写在
 * `<claude tmp>/<project>/<session>/tasks/<taskId>.output`。路径由任务事件的
 * `output_file` 提供 —— 是 SDK 内部产物、无公开契约,所以这里做形状校验后才读:
 * 必须落在 HOME 内、父目录名为 `tasks`、文件名恰为 `<taskId>.output`。
 * 可读范围因此被钉死在「某个真实后台任务自己的输出文件」,不是任意文件读取。
 *
 * 只读尾部:长驻任务(dev server 等)的输出可以涨到几百 MB,整读会直接吃满内存。
 */

import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { TASK_OUTPUT_TAIL_BYTES, type TaskOutputTail } from '../../shared/task-output.js';

/**
 * 校验 outputFile 是否是 taskId 名下、且落在 homeDir 内的任务输出文件。
 * 通过返回归一化后的绝对路径,否则返回 null(调用方一律降级为“无输出”)。
 *
 * 归属判定走 realpath 而不是 path.resolve:后者不跟随符号链接,`tasks/<id>.output`
 * 指向 HOME 外任意文件时形状校验会全部通过 —— 那就是一条任意文件读取。
 */
export async function resolveTaskOutputPath(
  homeDir: string,
  taskId: string,
  outputFile: string,
): Promise<string | null> {
  if (!homeDir || !taskId || !outputFile) return null;
  if (taskId.includes('/') || taskId.includes('\\') || taskId === '.' || taskId === '..') {
    return null;
  }
  if (!path.isAbsolute(outputFile)) return null;
  // 形状先判(纯字符串,不碰盘):文件名必须是本任务的,且在 tasks 目录下。
  const lexical = path.resolve(outputFile);
  if (path.basename(lexical) !== `${taskId}.output`) return null;
  if (path.basename(path.dirname(lexical)) !== 'tasks') return null;

  let target: string;
  let home: string;
  try {
    // HOME 自身也可能经软链(容器挂载常见),两侧都取真实路径再比。
    home = await realpath(homeDir);
    target = await realpath(lexical);
  } catch {
    // 文件不存在 / 链接悬空 → 无从证明归属,一律拒。
    return null;
  }
  const rel = path.relative(home, target);
  // 空 rel = 目标就是 HOME 本身;以 .. 开头或绝对 = 跑到 HOME 外面。
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  // 链接跳转后可能换了名字/目录,形状校验对真实路径再来一遍。
  if (path.basename(target) !== `${taskId}.output`) return null;
  if (path.basename(path.dirname(target)) !== 'tasks') return null;
  return target;
}

/**
 * 读取尾部。文件不存在(任务刚启动尚未落盘)返回 null —— 这是常态,不是错误。
 */
export async function readTaskOutputTail(
  homeDir: string,
  taskId: string,
  outputFile: string,
  tailBytes: number = TASK_OUTPUT_TAIL_BYTES,
): Promise<TaskOutputTail | null> {
  const target = await resolveTaskOutputPath(homeDir, taskId, outputFile);
  if (!target) return null;
  let size: number;
  try {
    const st = await stat(target);
    if (!st.isFile()) return null;
    size = st.size;
  } catch {
    return null;
  }
  const cap = Math.max(1024, tailBytes);
  const start = Math.max(0, size - cap);
  const length = Math.min(cap, size);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(target, 'r');
    const buf = Buffer.alloc(length);
    if (length > 0) await handle.read(buf, 0, length, start);
    return {
      path: target,
      size,
      truncated: start > 0,
      // 尾部截断会切断多字节字符,输出本身也未必是干净 utf-8 —— Buffer#toString
      // 用替换字符兜底,少数坏字节不该让整次读取失败。
      content: buf.toString('utf8'),
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
