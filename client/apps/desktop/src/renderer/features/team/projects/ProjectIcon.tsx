/** 项目图标：自定义的 emoji，没选（或选了默认的 📁）时画线框文件夹。单独成文件，只展示图标的地方不用拉上整套选择器。 */
import { Folder } from 'lucide-react';

export const customIcon = (value: string) => (value && value !== '📁' ? value : '');

export function ProjectIcon({ value, size = 15 }: { value: string; size?: number }) {
  const icon = customIcon(value);
  return icon ? <>{icon}</> : <Folder size={size} strokeWidth={1.8} className="shrink-0 text-[var(--sidebar-list-muted)]" />;
}
