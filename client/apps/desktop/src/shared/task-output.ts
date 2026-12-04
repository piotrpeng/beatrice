/**
 * 后台 Bash 任务(run_in_background)输出文件的尾部快照。
 *
 * Claude Code 把这类任务的 stdout/stderr 写在 HOME 下的
 * `<claude tmp>/<project>/<session>/tasks/<taskId>.output`——工作区之外,且
 * 长驻任务(dev server 等)可以涨到几百 MB,所以只读尾部。
 */
export interface TaskOutputTail {
  /** 实际读取的绝对路径(已 resolve)。 */
  path: string;
  /** 文件当前总字节数(不是 content 的长度)。 */
  size: number;
  /** true 表示 content 是尾部截断的结果,前面还有内容。 */
  truncated: boolean;
  /** 尾部文本(utf-8 解码,坏字节替换而非拒绝)。 */
  content: string;
}

/** 尾部读取上限,与 Server 侧 `TASK_OUTPUT_TAIL_BYTES` 同值。 */
export const TASK_OUTPUT_TAIL_BYTES = 64 * 1024;
