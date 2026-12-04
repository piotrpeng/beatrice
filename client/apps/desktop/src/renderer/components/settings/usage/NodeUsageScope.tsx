import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { NodeUsageSection } from './NodeUsageSection';
import { nodeUsageRequest } from './nodeUsageModel';

export function NodeUsageScope({
  children,
}: {
  children: (scopeControl: React.ReactNode) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const [allowed, setAllowed] = useState(false);
  const [scope, setScope] = useState<'personal' | 'node'>('personal');
  const [epoch, setEpoch] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    let live = true;
    const check = () => {
      const n = ++seq.current;
      setAllowed(false);
      setScope('personal');
      void nodeUsageRequest<{ allowed: boolean }>({ view: 'access' }).then(
        (r) => {
          if (live && n === seq.current) setAllowed(r.allowed);
        },
        () => {},
      );
    };
    let owner = '';
    const snapshot = (snap: {
      configured: boolean;
      user: string | null;
      nodeId: string | null;
      controlPlaneUrl: string;
    }) => {
      const next = JSON.stringify([snap.configured, snap.user, snap.nodeId, snap.controlPlaneUrl]);
      if (owner === next) return;
      if (owner) setEpoch((x) => x + 1);
      owner = next;
      check();
    };
    const api = window.electronAPI?.awb;
    void api
      ?.get()
      .then((snap) => {
        if (live) snapshot(snap);
      })
      .catch(() => {});
    const off = api?.onChanged?.(snapshot);
    return () => {
      live = false;
      seq.current++;
      off?.();
    };
  }, []);
  const control = allowed ? (
    <SegmentedControl
      role="tablist"
      aria-label={t('nodeUsage.scope')}
      value={scope}
      onValueChange={setScope}
      options={(['personal', 'node'] as const).map((value) => ({
        value,
        label: t('nodeUsage.' + value),
      }))}
    />
  ) : null;
  return scope === 'node' && allowed ? (
    <NodeUsageSection
      key={epoch}
      scopeControl={control}
      onDenied={() => {
        setAllowed(false);
        setScope('personal');
      }}
    />
  ) : (
    <React.Fragment key={epoch}>{children(control)}</React.Fragment>
  );
}
