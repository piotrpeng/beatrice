// Modified by the Kwork project.
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';
import {
  findLatestSidebarIndexRunForSession,
  loadScheduleSidebarIndexRuns,
} from '@/features/scheduler/lib/scheduleSidebarIndexRuns';
import { AutomationTimerIcon } from './AutomationTimerIcon';

// Keep the route subscription inside this optional control. Ordinary task rows
// must not subscribe to route changes merely to support an automation shortcut.
// 自动化创建(非绑定)会话的 Timer 点击:scheduleId 不在 Session 上,点击时查 sidebar
// index runs(sessionId → scheduleId)再跳;查不到(run 已删等)直接打开自动化页。
export function AutomationSessionButton({
  sessionId,
  size,
  activeForeground,
  centered = false,
}: {
  sessionId: string;
  size: number;
  activeForeground: boolean;
  centered?: boolean;
}) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const openSchedule = async () => {
    try {
      const runs = await loadScheduleSidebarIndexRuns();
      const hit = findLatestSidebarIndexRunForSession(runs, sessionId);
      navigate(hit ? scheduleFocusPath(hit.scheduleId) : '/cc-agent/scheduled');
    } catch {
      navigate('/cc-agent/scheduled');
    }
  };
  return (
    <button
      type="button"
      className={
        centered
          ? 'inline-flex shrink-0 cursor-pointer items-center justify-center focus:outline-none'
          : 'inline-flex shrink-0 cursor-pointer focus:outline-none'
      }
      aria-label={t('ccAgent.sidebar.scheduleBinding.viewTask')}
      title={t('ccAgent.sidebar.automationGenerated')}
      onClick={(event) => {
        event.stopPropagation();
        void openSchedule();
      }}
      onKeyDown={centered ? (event) => event.stopPropagation() : undefined}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <AutomationTimerIcon size={size} activeForeground={activeForeground} />
    </button>
  );
}
