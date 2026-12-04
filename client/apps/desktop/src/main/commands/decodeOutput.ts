/**
 * decodeOutput —— 把 spawn 收来的字节流解成字符串。
 *
 * 单独一个文件而不是留在 builtins.ts 里:这是个纯函数,零依赖,却被 host-exec /
 * host-shell 这类只需要"解个码"的模块引用。从 builtins.ts 拿会把 electron、
 * BrowserWindow、IPC channels、branding 整条依赖图一起拖进来 —— 对运行时是白
 * 背的包袱,对测试则是直接跑不起来。
 */

/**
 * 解码 spawn 收来的字节流。Windows 是混合编码地狱 —— 同一个 cmd.exe 子进程里,
 * 外部工具(git / node)可能 UTF-8 输出, 内置命令(dir)死磕 OEM codepage(GBK)。
 * 没有"一种"解码方式同时对两者都正确。
 *
 * 策略: 优先 UTF-8 严格(fatal)解, 整段失败时 fallback 到 GB18030。
 *  - 纯 UTF-8(git log 中文)→ 严格解成功 ✓
 *  - 纯 GBK(dir 输出"驱动器")→ GBK 字节里高位字节序列绝大多数不是合法 UTF-8 →
 *    严格解抛错 → fallback 到 GB18030 解成功 ✓
 *  - 混合(罕见)→ fallback, 部分字符可能位移, 但至少不再是 ��� 乱码块。
 *
 * 非 Windows 平台直接 utf-8(macOS/Linux 默认 locale 就是 UTF-8, 现代工具都 UTF-8 输出)。
 */
export function decodeOutputBuffer(buf: Buffer): string {
  if (process.platform !== 'win32') {
    return buf.toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf);
    } catch {
      // 极端兜底: ICU 没 ship gb18030(理论上 Electron full-icu 一定有, 防御性留着)
      return buf.toString('utf8');
    }
  }
}
