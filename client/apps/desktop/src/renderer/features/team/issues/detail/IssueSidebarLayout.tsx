import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, SlidersHorizontal } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { TeamTip } from '../../components/TeamTip';

interface Section {
  id: string;
  label: string;
  content: ReactNode;
}

interface Layout {
  order: string[];
  hidden: string[];
}

function readLayout(key: string): Layout {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Layout> | null;
    return {
      order: Array.isArray(stored?.order) ? stored.order.filter((id) => typeof id === 'string') : [],
      hidden: Array.isArray(stored?.hidden) ? stored.hidden.filter((id) => id !== 'properties') : [],
    };
  } catch {
    return { order: [], hidden: [] };
  }
}

function LayoutRow({ section, shown, onShown }: { section: Section; shown: boolean; onShown: (v: boolean) => void }) {
  const { t } = useTranslation('teamIssues');
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition } = useSortable({ id: section.id });
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }}
      className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1.5 text-12 hover:bg-[var(--surface-hover)]">
      <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners}
        aria-label={t('sidebar.move', { name: section.label })}
        className="cursor-grab rounded p-1 text-[var(--text-secondary)] active:cursor-grabbing">
        <GripVertical size={14} />
      </button>
      <span className="min-w-0 flex-1 truncate" title={section.label}>{section.label}</span>
      <Switch checked={shown} onCheckedChange={onShown} disabled={section.id === 'properties'}
        aria-label={t('sidebar.show', { name: section.label })} />
    </div>
  );
}

export function IssueSidebarLayout({ userId, sections, reveal }: {
  userId: string; sections: Section[]; reveal?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const key = 'team.issueSidebar:' + userId;
  const [layout, setLayout] = useState(() => readLayout(key));
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const order = [...new Set([...layout.order, ...sections.map((section) => section.id)])];
  const ordered = order.flatMap((id) => sections.filter((section) => section.id === id));
  const save = (next: Layout) => {
    setLayout(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // 设置仍可在当前界面使用。
    }
  };

  return (
    <div className="space-y-4 py-4 pl-3">
      <div className="flex justify-end pr-2">
        <Popover>
          <PopoverTrigger asChild>
            <TeamTip text={t('sidebar.customize')}>
              <button type="button" aria-label={t('sidebar.customize')}
                className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                <SlidersHorizontal size={15} />
              </button>
            </TeamTip>
          </PopoverTrigger>
          <PopoverContent align="end" className="z-[10001] max-h-[60vh] w-64 overflow-y-auto p-2">
            <div className="flex items-center justify-between gap-2 px-2 pb-1 text-13">
              <span>{t('sidebar.customize')}</span>
              <Button size="xs" variant="secondary" tone="quiet" onClick={() => save({ order: [], hidden: [] })}>
                {t('sidebar.reset')}
              </Button>
            </div>
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={({ active, over }) => {
              if (!over || active.id === over.id) return;
              save({ ...layout, order: arrayMove(order, order.indexOf(String(active.id)), order.indexOf(String(over.id))) });
            }}>
              <SortableContext items={ordered.map((section) => section.id)} strategy={verticalListSortingStrategy}>
                {ordered.map((section) => (
                  <LayoutRow key={section.id} section={section} shown={!layout.hidden.includes(section.id)}
                    onShown={(shown) => save({
                      ...layout,
                      hidden: shown ? layout.hidden.filter((id) => id !== section.id) : [...layout.hidden, section.id],
                    })} />
                ))}
              </SortableContext>
            </DndContext>
          </PopoverContent>
        </Popover>
      </div>
      {ordered.filter(({ id }) => id === reveal || !layout.hidden.includes(id)).map(({ id, content }) => (
        <div key={id} data-issue-sidebar-section={id} className="empty:hidden">{content}</div>
      ))}
    </div>
  );
}
