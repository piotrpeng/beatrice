import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { matchPath, type createHashRouter } from 'react-router-dom';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { WINDOWS_TRAY_PANEL_FRAME } from '../../../shared/windowsTrayPanel';
import { useAuth } from '@/contexts/AuthContext';
import { loadMode, modeSpaceId } from '@/features/team/modeStore';
import { TrayPanel, TrayPanelFooter } from './TrayPanel';
import './trayPanel.css';

function openTrayDocument(): Window | null {
  const child = window.open('about:blank', WINDOWS_TRAY_PANEL_FRAME);
  if (!child) return null;
  const doc = child.document;
  const source = document.documentElement;
  for (const attr of source.attributes) {
    if (!attr.name.startsWith('data-wallpaper')) doc.documentElement.setAttribute(attr.name, attr.value);
  }
  doc.title = BRAND_NAME;
  const base = doc.createElement('base');
  base.href = document.baseURI;
  doc.head.append(base);
  for (const node of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    doc.head.append(node.cloneNode(true));
  }
  doc.body.className = 'kwork-tray-document';
  child.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') child.close();
  });
  return child;
}

export function WindowsTrayPanelHost({ router }: { router: ReturnType<typeof createHashRouter> }) {
  const { canEnterApp, dataOwnerId } = useAuth();
  const ownerId = canEnterApp ? dataOwnerId : null;
  const [child, setChild] = useState<Window | null>(null);
  useEffect(() => {
    const api = window.electronAPI.windowsTrayPanel;
    let current: Window | null = null;
    const offOpen = api.onOpen(() => {
      current = openTrayDocument();
      setChild(current);
    });
    const offClosed = api.onClosed(() => {
      current = null;
      setChild(null);
    });
    return () => {
      offOpen();
      offClosed();
      current?.close();
    };
  }, []);

  useLayoutEffect(() => {
    if (!child || child.closed) return;
    const styles = Array.from(child.document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
    let active = true;
    // In packaged builds the cloned stylesheet links may still be loading on the first commit.
    const loaded = styles.map(link => link.sheet ? Promise.resolve() : new Promise<void>(resolve => {
      link.addEventListener('load', () => resolve(), { once: true });
      link.addEventListener('error', () => resolve(), { once: true });
    }));
    const show = () => {
      if (active && !child.closed) window.electronAPI.windowsTrayPanel.ready();
    };
    const timer = window.setTimeout(show, 220);
    void Promise.all(loaded).then(show);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [child]);

  if (!child || child.closed) return null;
  const currentRoute = router.state.location.pathname;
  const spaceId = matchPath('/team/:spaceId/*', currentRoute)?.params.spaceId
    ?? (currentRoute.startsWith('/settings') ? modeSpaceId(loadMode(ownerId)) : null);
  const open = (path?: string) => {
    if (child.closed) return;
    window.electronAPI.windowsTrayPanel.activate();
    if (path) void router.navigate(path);
  };
  return createPortal(
    ownerId ? <TrayPanel spaceId={spaceId} open={open} /> : (
      <main className="kwork-tray-panel">
        <TrayPanelFooter open={open} />
      </main>
    ),
    child.document.body,
  );
}
