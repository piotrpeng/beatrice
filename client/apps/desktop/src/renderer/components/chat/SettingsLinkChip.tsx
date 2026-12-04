// Modified by the Kwork project.
import { Settings } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { InlineReferenceChip } from './InlineReferenceChip';

const computerControlRoute = '/settings?tab=computer-use&section=settings.computerUse.directControl.title';

export function SettingsLinkChip({ label }: { label?: string }) {
  const hasRouter = useInRouterContext();
  return hasRouter ? <SettingsLinkAction label={label} /> : <span>{label}</span>;
}

function SettingsLinkAction({ label }: { label?: string }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <InlineReferenceChip
      label={label || t('settings.tabs.computerUse')}
      icon={<Settings />}
      onClick={() => navigate(computerControlRoute)}
      splitPaneRouteAction
    />
  );
}
