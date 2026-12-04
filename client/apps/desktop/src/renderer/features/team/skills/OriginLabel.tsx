/**
 * Skill 来源：类型小图标（手动 Pencil、从工位复制 HardDrive、从 Solo 复制 User、导入 Download）+ 来源名；
 * 有合格的 source_url 时来源名是外链（悬停显示完整地址，在系统浏览器打开），点它不触发整行跳转。
 */
import { Download, HardDrive, Pencil, User } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { TeamTip } from '../components/TeamTip';
import { originKey, originSourceUrl, type SkillOrigin } from './skills';

const ICON = { manual: Pencil, runtime_local: HardDrive, solo: User, github: Download, skills_sh: Download, clawhub: Download } as const;

export function OriginIcon({ origin, size = 12 }: { origin: SkillOrigin | null | undefined; size?: number }) {
  const Icon = ICON[origin?.type ?? 'manual'];
  return <Icon size={size} className="shrink-0" aria-hidden />;
}

export function OriginLabel({ origin }: { origin: SkillOrigin | null | undefined }) {
  const { t } = useTranslation('teamSkills');
  const label = t(originKey(origin));
  const url = originSourceUrl(origin);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <OriginIcon origin={origin} />
      {url ? <ExternalLink url={url} className="min-w-0 truncate hover:underline">{label}</ExternalLink> : <span className="truncate">{label}</span>}
    </span>
  );
}

/** 系统浏览器打开的外链；点击、回车都不冒泡给外层可点的行 */
export function ExternalLink({ url, className, children }: { url: string; className?: string; children: React.ReactNode }) {
  return (
    <TeamTip text={url}>
      <a
        href={url}
        rel="noopener noreferrer"
        className={className}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void window.electronAPI.openExternal(url);
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {children}
      </a>
    </TeamTip>
  );
}
