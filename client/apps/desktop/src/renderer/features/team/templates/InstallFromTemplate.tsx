/** 数字员工页、自动化页页头的「从模板安装」：只给团队空间 owner / admin，点开就是先挑模板的安装弹窗。 */
import { LayoutTemplate } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { useSpace } from '../spaces/useSpace';
import { InstallDialog } from './InstallDialog';
import { canManageSpace } from './model';

export function InstallFromTemplateButton({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamTemplates');
  const { space } = useSpace(spaceId);
  const [open, setOpen] = useState(false);
  if (!canManageSpace(space?.role)) return null;
  return (
    <>
      <Button variant="secondary" size="md" compact onClick={() => setOpen(true)}>
        <LayoutTemplate className="h-3.5 w-3.5" aria-hidden />
        {t('install.fromTemplate')}
      </Button>
      <InstallDialog spaceId={spaceId} template={null} open={open} onOpenChange={setOpen} />
    </>
  );
}
