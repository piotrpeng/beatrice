/**
 * 对话页（照 Multica chat-page 两栏）：左边对话列表 + 新建，右边对话窗。
 * 路由 `chat?session=<对话 id>&employee=<数字员工 id>`：只有 employee 时是新对话，第一条消息发出时才建。
 * 什么都没选时主区直接是新对话页（默认上次发消息用的员工，没有就第一个能对话的），和 Solo 进来就是新会话一样。
 * 窗口窄于 1100 时只放一栏：没打开对话时是列表（标题行给窗口控制区让位），打开了是对话窗，头部「←」回到列表。
 * 空间里还没有能对话的数字员工时，主区只放一个「先创建一个数字员工」的空状态。
 */
import { useQuery } from '@tanstack/react-query';
import { Bot, MessageSquarePlus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { commentDrafts, draftKeys } from '../comments/drafts';
import { ChatThreadList, NewChatButton } from '../chat/ChatThreadList';
import { ChatWindow } from '../chat/ChatWindow';
import { chatApi, groupChats, type TeamChat } from '../chat/model';
import { defaultChatEmployee, rememberEmployee, usableEmployees, useChatData } from '../chat/useChatData';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { useListColumnWidth } from '../useListColumnWidth';
import { useNarrowWindow } from '../useNarrowWindow';

export function ChatPage() {
  const { t } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const sessionId = params.get('session');
  const employeeParam = params.get('employee');
  const { chats, setChats, employees, employeesLoaded, running, awaiting, projects, loaded, loadChats } = useChatData(spaceId);
  const narrow = useNarrowWindow();
  const listResize = useListColumnWidth();
  // 新对话发出第一条后换成真对话时沿用新对话的 key，对话窗不重挂（不闪回开场页、乐观气泡留着）；
  // 每次新开一个新对话换一代 key
  const [draftGen, setDraftGen] = useState(0);
  const [adopted, setAdopted] = useState<{ id: string; key: string } | null>(null);

  // 归档对话不在主列表里：从归档视图点进来的那条先用行本身（或按 id 补一次 GET，处理直达链接）
  const [openedArchived, setOpenedArchived] = useState<TeamChat | null>(null);
  const fromList = useMemo(() => chats.find((c) => c.id === sessionId) ?? null, [chats, sessionId]);
  const missing = Boolean(sessionId) && loaded && !fromList && openedArchived?.id !== sessionId;
  const singleQuery = useQuery({
    queryKey: ['team', 'chat', 'single', sessionId],
    queryFn: () => chatApi.get(sessionId ?? ''),
    enabled: missing,
    retry: false,
  }, teamQueryClient);
  const active = fromList ?? (openedArchived?.id === sessionId ? openedArchived : null) ?? (singleQuery.data?.id === sessionId ? singleQuery.data : null);
  const usable = usableEmployees(employees);
  /** 什么都没选（宽窗口）：新对话页默认的员工 */
  const landing = !sessionId && !employeeParam && !narrow ? defaultChatEmployee(spaceId, employees) : null;
  const draftEmployee = employeeParam ?? landing;
  const employeeId = active?.employee_id ?? draftEmployee;
  const employee = employees.find((e) => e.id === employeeId);
  const open = (next: { session?: string; employee?: string }) => {
    const p: Record<string, string> = {};
    if (next.session) p.session = next.session;
    if (next.employee) p.employee = next.employee;
    setParams(p);
  };

  // 归档的是正在看的对话：右边切到列表里相邻的未归档对话（先往下、没有再往上），都没有回新对话页；窄窗口回列表（照 Multica handleArchive）
  const onArchived = (c: TeamChat) => {
    if (c.id !== sessionId) return;
    const g = groupChats(chats.map((x) => (x.id === c.id ? c : x)));
    const list = [...g.pinned, ...g.recent];
    const i = list.findIndex((x) => x.id === c.id);
    const next = narrow ? undefined : (list[i + 1] ?? list[i - 1]);
    open(next ? { session: next.id, employee: next.employee_id } : {});
  };

  const showWindow = Boolean(active || (draftEmployee && !sessionId));
  const createEmployee = () => navigate(`${teamPath(spaceId, 'employees')}?new=1`);
  const startNew = (id: string) => {
    setDraftGen((g) => g + 1);
    open({ employee: id });
  };
  // 新对话里换员工不重挂对话窗（输入框里的字留着）
  const draftKey = `new:${draftGen}`;
  const windowKey = active ? (adopted?.id === active.id ? adopted.key : active.id) : draftKey;
  const noEmployees = employeesLoaded && !usable.length;

  return (
    <div className={cn('team-enter flex h-full min-w-0 flex-1', listResize.isDragging && 'cursor-col-resize select-none')}>
      <aside
        data-testid="chat-list-pane"
        className={cn(
          'relative flex shrink-0 flex-col border-r border-[var(--border-default)]',
          narrow && (showWindow ? 'hidden' : 'min-w-0 flex-1 border-r-0'),
        )}
        style={narrow ? undefined : { width: listResize.width }}
      >
        {/* 拖右缘改宽度，双击还原；窄窗口只放一栏，没有 */}
        {!narrow && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('dock.resize')}
            data-testid="chat-list-resize"
            className="group/handle absolute -right-[3px] top-0 z-10 h-full w-[4px] cursor-col-resize"
            onPointerDown={listResize.handleDragStart}
            onDoubleClick={listResize.resetWidth}
          >
            <div className="h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
          </div>
        )}
        <ChatThreadList
          chats={chats}
          activeId={active?.id ?? null}
          employees={employees}
          employeesLoaded={employeesLoaded}
          running={running}
          awaiting={awaiting}
          onSelect={(c) => {
            // 点进去即清未读点（照 Solo 点击会话即清 attention），不等服务端 read 回来
            setChats((list) => list.map((x) => (x.id === c.id ? { ...x, has_unread: false, unread_count: 0 } : x)));
            setOpenedArchived(c.status === 'archived' ? c : null);
            open({ session: c.id, employee: c.employee_id });
          }}
          onNew={startNew}
          onArchived={onArchived}
          onCreateEmployee={createEmployee}
          windowInset={narrow && window.electronAPI?.platform !== 'darwin'}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            commentDrafts.clear(draftKeys.chat(spaceId, id));
            if (id === sessionId) open({});
          }}
        />
      </aside>
      {showWindow ? (
        <ChatWindow
          key={windowKey}
          spaceId={spaceId}
          chat={active}
          focusMessageClientId={params.get('message') ?? undefined}
          employee={employee}
          employees={employees}
          // 新对话里换员工就地换（输入框里的字留着）；已有对话里换员工 = 开这个员工的新对话（照 Multica handleSelectAgent）
          onPickEmployee={(id) => (active ? startNew(id) : open({ employee: id }))}
          projects={projects}
          onCreate={(projectId) =>
            chatApi.create(spaceId, { employee_id: draftEmployee ?? '', project_id: projectId }).then((c) => {
              setAdopted({ id: c.id, key: draftKey });
              setChats((list) => [c, ...list.filter((x) => x.id !== c.id)]);
              return c;
            })
          }
          onSent={(c) => {
            rememberEmployee(spaceId, c.employee_id);
            if (c.id !== sessionId) open({ session: c.id, employee: c.employee_id });
            loadChats();
          }}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            commentDrafts.clear(draftKeys.chat(spaceId, id));
            open({});
          }}
          onArchived={onArchived}
          onOpenEmployee={(id) => navigate(teamPath(spaceId, `employees/${id}`))}
          onBack={narrow ? () => open({}) : undefined}
        />
      ) : narrow ? null : (
        <div className="flex min-w-0 flex-1 items-center justify-center p-6" style={WINDOW_DRAG_STYLE}>
          {/* 空态放在实底卡片上（开壁纸也看得清）：没有员工，或地址里的对话找不到 */}
          {((noEmployees && !sessionId) || (sessionId && loaded)) && (
            <div
              className="flex w-full max-w-sm flex-col items-center gap-3 rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] px-6 py-8 text-center"
              style={WINDOW_NO_DRAG_STYLE}
              data-chat-main-empty
            >
              {noEmployees && !sessionId ? (
                <>
                  <Bot size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
                  <p className="text-sm text-[var(--text-secondary)]">{t('window.noEmployees')}</p>
                  <Button variant="cta" size="sm" compact onClick={createEmployee}>
                    {t('list.createEmployee')}
                  </Button>
                </>
              ) : (
                <>
                  <MessageSquarePlus size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
                  <p className="text-sm text-[var(--text-secondary)]">{t('window.notFound')}</p>
                  <NewChatButton
                    employees={employees}
                    loaded={employeesLoaded}
                    onPick={startNew}
                    onCreateEmployee={createEmployee}
                    trigger={
                      <Button variant="cta" size="sm" compact>
                        {t('list.new')}
                      </Button>
                    }
                  />
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
