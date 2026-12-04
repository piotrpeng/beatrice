/**
 * 停靠 / 浮动面板里的对话（任务页「私聊」分栏 IssueChatDock 和右下角浮动对话 FloatingChat 共用）：
 * 头部左边「新对话」+「标题 ▾」历史对话下拉（ChatHistoryMenu，照 Multica），右边「在对话页打开」「关闭」，中间是 ChatWindow 的分栏形态；
 * 员工只在输入框的员工按钮里换，已有对话里换员工 = 开这个员工的新对话。
 * - 历史里选一段 = 切过去接着聊；归档的是正在看的那段 → 切到列表里相邻的，没有就是新对话
 * 面板外壳（停靠 / 抽屉 / 浮窗）由调用方画，这里只管里面：
 * - 对话列表回来后按 `pickChat` 选一段接着聊，选不到就是新对话
 * - 新对话的员工：`preferredEmployee`（能用的话），否则 defaultChatEmployee
 * - `issueRef` 给了就让第一条消息带上任务引用
 * - `onChatChange` 在当前对话换了（接着聊 / 发出第一条 / 新对话 / 删除）时通知调用方，浮动对话靠它记住这一段
 * - `offerKwork`：团队空间还没有内置助手 Amadeus 时在顶部出「启用」条（浮动对话用），启用后切到它开新对话
 */
import { Bot, Maximize2, Minus, SquarePen, X } from 'lucide-react';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';

import { TeamTip } from '../components/TeamTip';
import { commentDrafts, draftKeys } from '../comments/drafts';
import { teamPath, useTeamSpaceId } from '../nav';
import { KworkOffer } from './KworkOffer';
import { ChatHistoryMenu } from './ChatHistoryMenu';
import { ChatMessageSkeleton, ChatWindow } from './ChatWindow';
import { chatApi, groupChats, type TeamChat } from './model';
import { defaultChatEmployee, rememberEmployee, usableEmployees, useChatData } from './useChatData';

export const DOCK_ICON_BUTTON =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

export function DockChatPanel({
  pickChat,
  preferredEmployee,
  issueRef,
  newDraftId,
  windowChrome,
  onChatChange,
  offerKwork,
  onClose,
  windowActions,
  minimize,
}: {
  /** 对话列表回来后选一个接着聊的对话 id；返回 null 就是新对话 */
  pickChat: (chats: TeamChat[]) => string | null;
  preferredEmployee?: string | null;
  issueRef?: ComponentProps<typeof ChatWindow>['issueRef'];
  newDraftId?: string;
  windowChrome?: boolean;
  onChatChange?: (chatId: string | null) => void;
  offerKwork?: boolean;
  onClose: () => void;
  /** 浮动面板的「展开 / 还原」，放在关闭钮前面 */
  windowActions?: ReactNode;
  /** 浮动面板：关闭钮是「最小化」（收回浮钮，照 Multica） */
  minimize?: boolean;
}) {
  const { t } = useTranslation('teamChat');
  const newChatKeys = useAppShortcutDisplay('team-new-floating-chat');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { chats, setChats, employees, employeesLoaded, running, awaiting, projects, loaded, loadChats } = useChatData(spaceId);
  /** undefined：对话列表还没回来，还不知道要不要接着上次的对话 */
  const [chatId, setChatId] = useState<string | null | undefined>(undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const [draftGen, setDraftGen] = useState(0);
  const [adopted, setAdopted] = useState<{ id: string; key: string } | null>(null);
  const pickRef = useRef(pickChat);
  pickRef.current = pickChat;
  const changeRef = useRef(onChatChange);
  changeRef.current = onChatChange;

  useEffect(() => {
    if (chatId !== undefined || !loaded) return;
    setChatId(pickRef.current(chats));
  }, [loaded, chats, chatId]);
  useEffect(() => {
    if (chatId !== undefined) changeRef.current?.(chatId);
  }, [chatId]);

  const usable = usableEmployees(employees);
  const defaultEmployee = usable.find((e) => e.id === preferredEmployee)?.id ?? defaultChatEmployee(spaceId, employees);
  const chat = chats.find((c) => c.id === chatId) ?? null;
  const employeeId = chat?.employee_id ?? picked ?? defaultEmployee;
  const employee = employees.find((e) => e.id === employeeId);
  const draftKey = `new:${draftGen}`;
  const windowKey = chat ? (adopted?.id === chat.id ? adopted.key : chat.id) : draftKey;

  const startNew = () => {
    setChatId(null);
    setPicked(null);
    setDraftGen((g) => g + 1);
  };
  const archived = (c: TeamChat) => {
    if (c.id !== chatId) return;
    const g = groupChats(chats);
    const list = [...g.pinned, ...g.recent];
    const i = list.findIndex((x) => x.id === c.id);
    const next = list[i + 1] ?? list[i - 1];
    if (next) setChatId(next.id);
    else startNew();
  };
  const closeLabel = minimize ? t('dock.minimize') : t('dock.close');
  const close = (
    <>
      {windowActions}
      <TeamTip text={closeLabel}>
        <button type="button" aria-label={closeLabel} className={DOCK_ICON_BUTTON} onClick={onClose}>
          {minimize ? <Minus size={15} /> : <X size={15} />}
        </button>
      </TeamTip>
    </>
  );

  // 对话列表 / 员工还没回来：头部和关闭钮先出来，消息区给骨架，不让整块面板空着等数据（参考 Multica #9737）
  if (chatId === undefined || !employeesLoaded) {
    return (
      <>
        <div className="flex h-12 shrink-0 items-center justify-end border-b border-[var(--border-default)] px-4">{close}</div>
        <div className="min-h-0 flex-1 overflow-hidden px-4 pt-6">
          <ChatMessageSkeleton />
        </div>
      </>
    );
  }
  const offer =
    offerKwork && !employees.some((e) => e.system_key === 'kwork') ? (
      <KworkOffer
        spaceId={spaceId}
        onEnabled={(id) => {
          startNew();
          setPicked(id);
        }}
      />
    ) : null;
  if (!chat && !employee) {
    return (
      <>
        <div className="flex h-12 shrink-0 items-center justify-end border-b border-[var(--border-default)] px-4">{close}</div>
        {offer}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Bot size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
          <p className="text-sm text-[var(--text-secondary)]">{t('window.noEmployees')}</p>
          <Button variant="cta" size="sm" compact onClick={() => navigate(`${teamPath(spaceId, 'employees')}?new=1`)}>
            {t('list.createEmployee')}
          </Button>
        </div>
      </>
    );
  }
  return (
    <>
      {offer}
      <ChatWindow
        key={windowKey}
        spaceId={spaceId}
        chat={chat}
        employee={employee}
        employees={employees}
        onPickEmployee={(id) => {
          if (chat) startNew();
          setPicked(id);
        }}
        issueRef={issueRef}
        projects={projects}
        onCreate={(projectId) =>
          chatApi.create(spaceId, { employee_id: employeeId ?? '', project_id: projectId }).then((c) => {
            setAdopted({ id: c.id, key: draftKey });
            setChats((list) => [c, ...list.filter((x) => x.id !== c.id)]);
            return c;
          })
        }
        onSent={(c) => {
          rememberEmployee(spaceId, c.employee_id);
          setChatId(c.id);
          loadChats();
        }}
        onDeleted={(id) => {
          setChats((list) => list.filter((c) => c.id !== id));
          commentDrafts.clear(draftKeys.chat(spaceId, id));
          startNew();
        }}
        onOpenEmployee={(id) => navigate(teamPath(spaceId, `employees/${id}`))}
        dock
        newDraftId={newDraftId}
        windowChrome={windowChrome}
        headerStart={
          <TeamTip text={t('dock.new')} keys={minimize ? newChatKeys : undefined}>
            <button type="button" aria-label={t('dock.new')} className={DOCK_ICON_BUTTON} onClick={startNew}>
              <SquarePen size={15} />
            </button>
          </TeamTip>
        }
        headerTitle={
          <ChatHistoryMenu
            chats={chats}
            running={running}
            awaiting={awaiting}
            activeId={chat?.id ?? null}
            title={chat ? chat.title || t('untitled') : t('window.newChat')}
            onSelect={(c) => {
              setChatId(c.id);
              setPicked(null);
            }}
            onArchived={archived}
          />
        }
        headerActions={
          <>
            <TeamTip text={t('dock.expand')}>
              <button
                type="button"
                aria-label={t('dock.expand')}
                className={DOCK_ICON_BUTTON}
                onClick={() => {
                  // 先收起：不然离开对话页时浮动面板又自己弹出来
                  onClose();
                  navigate(`${teamPath(spaceId, 'chat')}?${chat ? `session=${chat.id}` : `employee=${employeeId ?? ''}`}`);
                }}
              >
                <Maximize2 size={14} />
              </button>
            </TeamTip>
            {close}
          </>
        }
      />
    </>
  );
}
