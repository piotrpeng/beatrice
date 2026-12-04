import { copyFile, rename, rm } from 'node:fs/promises';

/**
 * `.part` 落位成正式文件。Windows 上的透明加密驱动会拒绝把不受管的扩展名
 * 直接改名成受管扩展名(`.part` → `.docx`),返回 ERROR_NOT_SAME_DEVICE,
 * Node 报 EXDEV —— 哪怕两边在同一目录。驱动要的是复制,复制时它顺手加密,
 * 资源管理器也是这么退的。复制半途失败清掉半截 dst,src 留给调用方清。
 */
export async function renameFile(src: string, dst: string): Promise<void> {
  try {
    await rename(src, dst);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
  }
  try {
    await copyFile(src, dst);
  } catch (error) {
    await rm(dst, { force: true }).catch(() => undefined);
    throw error;
  }
  await rm(src, { force: true }).catch(() => undefined);
}
