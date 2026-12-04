/**
 * useTaskTagCatalog — 任务标签目录(全部标签,按 sortOrder 排列)。
 *
 * 挂载时拉一次 list,之后靠 taskTagEvents 的 emitTaskTagCatalog 推送保持同步
 * (本机改动 = executeTaskTags 成功后 sessionsStore 的 local-db:task-tags:changed
 * 订阅会 emit;这里只是消费方)。deviceId 恒传 undefined —— 本机 profile 数据库,
 * 不区分设备。
 */
import { useCallback, useEffect, useState } from 'react';
import type { TaskTag } from '@cindy/maker-shared/task-tags';
import {
  readTaskTagCatalog,
  subscribeTaskTagCatalog,
  emitTaskTagCatalog,
} from './taskTagEvents';

export function useTaskTagCatalog(): {
  tags: TaskTag[];
  refresh: () => Promise<void>;
} {
  const [tags, setTags] = useState<TaskTag[]>(() => readTaskTagCatalog(undefined)?.tags ?? []);

  const refresh = useCallback(async () => {
    const execute = window.electronAPI?.localDb?.taskTags?.execute;
    if (!execute) return;
    try {
      const result = await execute({ action: 'list' });
      emitTaskTagCatalog(undefined, result.tags);
    } catch {
      // 拉取失败保留上一份目录,不清空已显示的标签。
    }
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeTaskTagCatalog((deviceId, nextTags) => {
      if (deviceId !== undefined) return;
      setTags(nextTags);
    });
    void refresh();
    return unsubscribe;
  }, [refresh]);

  return { tags, refresh };
}
