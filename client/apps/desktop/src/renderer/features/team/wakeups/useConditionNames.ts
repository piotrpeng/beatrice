import { useTranslation } from 'react-i18next';

import { useIssueCatalog } from '../issues/catalog';
import { useStatusLabel } from '../issues/pickers';
import type { ConditionNames } from './model';

/** 把唤醒条件里的状态 key、标签 / 属性 id、负责人读成名字，用当前页面已加载的字典。 */
export function useConditionNames(): ConditionNames {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  return {
    actor: catalog.actorName,
    status: (key) => statusLabel(catalog.status(key), key),
    label: (id) => catalog.labels.find((l) => l.id === id)?.name,
    property: (id, value) => {
      const p = catalog.properties.find((x) => x.id === id);
      if (!p) return undefined;
      let text = String(value);
      if (p.type === 'select') text = p.config.options?.find((o) => o.id === value)?.name ?? text;
      else if (p.type === 'checkbox') text = t(value ? 'create.checked' : 'create.unchecked');
      return { name: p.name, value: text };
    },
  };
}
