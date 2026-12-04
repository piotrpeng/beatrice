/**
 * 上报目标 = **当前登录的那台 Kwork Server**。
 *
 * 为什么不是构建期注入的第三方日志服务（2026-09-01 换掉）：
 *  1. Kwork 是自建部署。工作区、会话、订阅都在管理员自己的服务器上，排障日志再绕去
 *     第三方的 logstore，等于凭空多一个数据出境面，还要额外一套隐私告知才站得住。
 *  2. 构建期注入的那份目标真值不在本仓（在上游的构建脚本仓），我们打的包里它恒为空 ⇒
 *     功能整体静默关闭，用户看到的是一个永远灰着的按钮。
 *  3. 登录本身就是授权边界：能拿到 operator token 才传得上去，落的也是同一个部署的磁盘。
 *     不需要再叠一层「已同意隐私政策」——那道闸在 AWB 登录链路上永远不会被满足。
 *
 * 未登录 ⇒ 返回 null ⇒ 功能整体关闭（不产生任何字节，也不清待补传标记，见 uploadRunner
 * 对 `not-configured` 的处置：登录回来还能补传）。
 */
// Modified by the Kwork project.

import { readAwbSessionCredentials } from '../awb/store';

import type { LogUploadTarget } from './types';

/**
 * 解析当前上报目标。读不出会话（未登录 / 凭证损坏）一律返回 null，不抛：
 * 调用点在启动路径与崩溃收尾路径上，一个读取问题不该把它们拖下水。
 */
export function resolveLogUploadTarget(): LogUploadTarget | null {
  let profile: ReturnType<typeof readAwbSessionCredentials>;
  try {
    profile = readAwbSessionCredentials();
  } catch {
    return null;
  }
  if (!profile) return null;
  const serverUrl = (profile.nodeUrl || '').trim();
  const operator = (profile.operator || '').trim();
  if (!serverUrl || !operator) return null;
  return { serverUrl, operator };
}

/** 目标是否可用（设置页据此判断入口可用性）。 */
export function isTargetConfigured(target: LogUploadTarget | null): target is LogUploadTarget {
  return target !== null;
}
