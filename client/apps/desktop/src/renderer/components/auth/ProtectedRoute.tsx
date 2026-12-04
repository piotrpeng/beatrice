// Modified by the Kwork project.
import { Fragment } from 'react';
import { Navigate, Outlet } from 'react-router-dom';

import { DesktopNotificationSync } from '@/components/notifications/DesktopNotificationSync';
import { useAuth } from '@/contexts/AuthContext';
import { TeamRealtimeSync } from '@/features/team/query/TeamQueryProvider';

export function ProtectedRoute() {
  const { canEnterApp, isInitializing, dataOwnerId } = useAuth();

  if (isInitializing) return null;
  if (!canEnterApp) return <Navigate to="/login" replace />;
  // Owner changes must remount the protected tree so transient New Maker
  // drafts and other route-local state cannot leak across data namespaces.
  // 实时同步和通知跨页面常驻，账号变化时与主界面一起重新挂载。
  return (
    <Fragment key={dataOwnerId ?? 'signed-out'}>
      <TeamRealtimeSync />
      <DesktopNotificationSync />
      <Outlet />
    </Fragment>
  );
}
