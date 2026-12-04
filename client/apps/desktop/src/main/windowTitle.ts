import type { BrowserWindow } from 'electron';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

/**
 * 把任务栏 / 缩略图 / Alt+Tab 看到的窗口标题钉死成品牌展示名。
 * renderer 的 <title> 或后续 document.title 变更默认会经 page-title-updated
 * 盖掉 BrowserWindow.title；主窗没有拦截时 Windows 任务栏 hover 就会回到旧名。
 */
export function lockWindowTitle(win: BrowserWindow, title: string = BRAND_NAME): void {
  win.setTitle(title);
  win.on('page-title-updated', (event) => {
    event.preventDefault();
    if (!win.isDestroyed() && win.getTitle() !== title) {
      win.setTitle(title);
    }
  });
}
