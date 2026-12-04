/**
 * 新建团队空间流程的入口共用的小件（页面本身在 TeamOnboarding，带着窗口按钮等整页的东西，这里不引）：
 * 流程页地址、所在空间没了时要不要进流程、流程结束时记下 onboarded_at。
 */
import { completeOnboarding } from '../useTeamMe';

export const ONBOARDING_PATH = '/team-onboarding';

/** 所在空间没了时进新建团队空间流程：资料取到了、从没进过 Team（没走过流程、也没建过空间）、一个团队空间都没有 */
export function needsOnboarding(me: { onboarded_at?: string | null } | null, spaceCount: number): boolean {
  return Boolean(me) && !me!.onboarded_at && spaceCount === 0;
}

/** 新建团队空间页结束（创建完成、进入团队空间、取消）：记下走过了（失败也不拦人） */
export async function finish(): Promise<void> {
  await completeOnboarding().catch(() => undefined);
}
