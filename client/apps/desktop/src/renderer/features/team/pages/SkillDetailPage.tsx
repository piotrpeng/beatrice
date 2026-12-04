/**
 * Skill 详情（照 Multica skill-detail-page）：标题行「Skills › 名称」；正文页头是名称（点一下就地改）、描述（点一下改，空着写「添加描述」），
 * 右边「历史版本」「从来源更新」和删除图标。
 * 左边文件分「主文件 / 支持文件」，支持文件按目录折叠；每个文件悬停出「⋯」（右键同一份菜单）：编辑 / 重命名 / 删除，SKILL.md 只有编辑；中间默认看渲染好的 Markdown，右上「预览 / 原文」切到原文才能改
 * （非 .md 文件、空文件直接是原文），预览里指向本 Skill 文件的相对链接点了就打开那个文件。有没保存的修改时文件名后标「●」，
 * 原文里出现「保存」，Ctrl+S 也能存；切文件或离开页面先问「保存并离开 / 放弃修改 / 继续编辑」；存好后亮一下「✓ 已保存」。
 * 右侧栏（照 Multica skill-properties-panel）：属性（来源、创建者、版本（点了看历史）、文件数、创建于、标签），
 * 下面是挂载它的数字员工（挂载、启用开关，卸载的 × 悬停才出现）。
 * 只有创建者和团队空间 owner/admin 能改内容；挂载看的是能不能管那个数字员工。
 * 每次保存是一个新版本（属性栏「版本」、页头「历史版本」看历史和恢复）。保存带开始编辑时的版本号，别人在这之间存过就不覆盖，
 * 编辑区上方提示「别人刚改过，已是第 N 版」，可以重新载入。
 */
import { BookOpenText, Check, ChevronDown, ChevronRight, FilePlus, FileText, Folder, FolderOpen, History, MoreHorizontal, Pencil, RefreshCw, TextCursorInput, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { agentKindToVendor, VendorIcon } from '@/components/sidebar/VendorIcon';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { DashedEmpty, PropertyGrid, PropertyLinkRow, PropertyRow } from '../components/PropertyRow';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import type { Engine } from '../employees/types';
import { useIssueCatalog } from '../issues/catalog';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { skillDetailOptions } from '../query/pageQueries';
import { employeeListOptions } from '../query/queries';
import { useTeamQuery } from '../query/useTeamQuery';
import { OriginLabel } from '../skills/OriginLabel';
import {
  REFRESHABLE,
  SKILL_MD,
  originSourceUrl,
  placeholderKey,
  skillErrorText,
  skillLinkTarget,
  versionConflictOf,
  type TeamSkillDetail,
} from '../skills/skills';
import { SkillHistoryDialog } from '../skills/SkillHistoryDialog';
import { SkillLabels } from '../skills/SkillLabels';

interface EmployeeLite {
  id: string;
  name: string;
  avatar: string;
  engine: Engine;
  can_manage?: boolean;
}

interface FileEntry {
  id: string;
  path: string;
  content: string;
}

type Mode = 'preview' | 'raw';

const isMarkdown = (path: string) => /\.mdx?$/i.test(path);
/** 有内容的 .md 先看渲染效果；空文件、脚本这类没什么可预览，直接原文 */
const modeFor = (f: FileEntry): Mode => (isMarkdown(f.path) && f.content.trim() ? 'preview' : 'raw');
/** 预览里不显示 frontmatter（名称、描述在右侧栏） */
const stripFrontmatter = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** 存好后亮 2 秒 */
function useJustSaved(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [on, () => {
    setOn(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), 2000);
  }];
}

function SavedMark() {
  const { t } = useTranslation('teamSkills');
  return (
    <span role="status" className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
      <Check size={13} />
      {t('detail.saved')}
    </span>
  );
}

export function SkillDetailPage() {
  const { t } = useTranslation('teamSkills');
  const { skillId = '' } = useParams<{ skillId: string }>();
  const spaceId = useTeamSpaceId();
  const path = `/team/v1/skills/${encodeURIComponent(skillId)}`;
  const { data: skill, loadError: error, refresh, setData } = useTeamQuery<TeamSkillDetail | null, TeamSkillDetail>(skillDetailOptions(spaceId, skillId), null);

  if (error) {
    return (
      <TeamPage title={<TeamBreadcrumb segments={[{ label: t('title'), to: teamPath(spaceId, 'skills') }]} />}>
        <p className="p-6 text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
      </TeamPage>
    );
  }
  if (!skill) return <TeamPage title={<TeamBreadcrumb segments={[{ label: t('title'), to: teamPath(spaceId, 'skills') }]} />} />;
  // 侧栏的创建者 / 使用者头像、描述从空间字典取
  return (
    <SkillDetail key={skill.id} skill={skill} path={path} refresh={refresh} setData={setData} />
  );
}

function SkillDetail({ skill, path, refresh, setData }: {
  skill: TeamSkillDetail;
  path: string;
  refresh: () => void;
  setData: Dispatch<SetStateAction<TeamSkillDetail | null>>;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { confirm, confirmThree } = useConfirmDialog();
  const files = useMemo<FileEntry[]>(() => [{ id: '', path: SKILL_MD, content: skill.content }, ...skill.files], [skill]);
  const [selected, setSelected] = useState(SKILL_MD);
  const [mode, setMode] = useState<Mode>(() => modeFor(files[0]));
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, markSaved] = useJustSaved();
  const [refreshing, setRefreshing] = useState(false);
  const [newPath, setNewPath] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 保存时撞上别人刚存的版本：服务端现在的版本号 */
  const [conflict, setConflict] = useState<number | null>(null);
  /** 开始编辑时的版本号：期间实时事件把页面换成了别人的新版本，保存也不会盖掉它 */
  const editBase = useRef(skill.version);
  /** 服务端现在的版本号：保存一返回就更新，不等重渲染。「保存并离开」后紧接着的改名 / 新建文件要用它，
   * 用渲染时闭包里的 skill.version 会是保存前的旧号，必撞版本冲突 */
  const knownVersion = useRef(skill.version);
  if (!(knownVersion.current > skill.version)) knownVersion.current = skill.version;
  const leaving = useRef(false);

  const current = files.find((f) => f.path === selected) ?? files[0];
  const text = draft ?? current.content;
  const dirty = skill.can_manage && draft !== null && draft !== current.content;
  const fail = (e: unknown) => {
    const version = versionConflictOf(e);
    if (version !== null) setConflict(version);
    else toast.error(skillErrorText(t, e));
  };
  const edit = (value: string) => {
    if (draft === null) editBase.current = knownVersion.current;
    setDraft(value);
  };
  const reload = () => {
    setDraft(null);
    setConflict(null);
    refresh();
  };

  const save = async (): Promise<boolean> => {
    if (!dirty) return true;
    setSaving(true);
    try {
      const expected_version = editBase.current;
      let version: number;
      if (current.path === SKILL_MD) {
        const next = await teamApi.put<TeamSkillDetail>(path, { content: text, expected_version });
        version = next.version;
        setData(next);
      } else {
        ({ version } = await teamApi.put<{ version: number }>(`${path}/files`, { path: current.path, content: text, expected_version }));
        // 先就地换上新内容和版本号，免得等重取的这一下闪回旧内容
        setData((prev) => prev && {
          ...prev, version, files: prev.files.map((f) => (f.path === current.path ? { ...f, content: text } : f)),
        });
        refresh();
      }
      knownVersion.current = version;
      // 保存过程中又接着改了：留下没提交的那部分，下次按这个新版本存；没再改才清掉草稿
      editBase.current = version;
      setDraft((d) => (d === text ? null : d));
      markSaved();
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setSaving(false);
    }
  };

  /**
   * 没保存就要走：主按钮（Ctrl+Enter）「保存并离开」，红字「放弃修改」不存就走，「继续编辑」（Esc、点外面）留下。
   * 返回能不能走（保存失败也留下）。
   */
  const askLeave = async (): Promise<boolean> => {
    if (!dirty || !confirmThree) return true;
    const choice = await confirmThree({
      title: t('unsaved.title', { path: current.path }),
      description: t('unsaved.body'),
      confirmText: t('unsaved.save'),
      cancelText: t('unsaved.keep'),
      tertiaryText: t('unsaved.discard'),
      tertiaryTone: 'danger',
      autoFocusConfirm: true,
    });
    if (choice === 'confirm') return save();
    if (choice !== 'tertiary') return false;
    setDraft(null);
    return true;
  };

  // 离开这个页面（点侧栏、面包屑、去员工详情）
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    dirty && !leaving.current && currentLocation.pathname !== nextLocation.pathname);
  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void askLeave().then((ok) => (ok ? latest.current.proceed?.() : latest.current.reset?.()));
  }, [blocker.state]); // eslint-disable-line react-hooks/exhaustive-deps -- 只在刚被拦下时问一次

  // Ctrl+S / ⌘S 保存当前文件
  useEffect(() => {
    if (!skill.can_manage) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (dirty && !saving) void save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const openFile = (target: string) => {
    const go = () => {
      const f = files.find((x) => x.path === target);
      setSelected(target);
      setDraft(null);
      setMode(f ? modeFor(f) : 'raw');
    };
    if (target === current.path) return Promise.resolve(true);
    return askLeave().then((ok) => {
      if (ok) go();
      return ok;
    });
  };

  /** 文件树菜单「编辑」：打开这个文件、切到原文并把光标放进编辑区 */
  const editorBox = useRef<HTMLDivElement>(null);
  const editFile = async (target: string) => {
    if (!(await openFile(target))) return;
    setMode('raw');
    requestAnimationFrame(() => editorBox.current?.querySelector('textarea')?.focus());
  };

  /** 文件树菜单「重命名」：服务端改路径、内容和历史版本都留着；当前文件有没存的修改先问 */
  const renameFile = async (from: string, to: string): Promise<boolean> => {
    const file = files.find((f) => f.path === from);
    if (!file || !(from !== current.path || (await askLeave()))) return false;
    try {
      const { version } = await teamApi.patch<{ version: number }>(`${path}/files/${encodeURIComponent(file.id)}`, { path: to, expected_version: knownVersion.current });
      setData((prev) => prev && { ...prev, version, files: prev.files.map((f) => (f.path === from ? { ...f, path: to } : f)) });
      if (current.path === from) setSelected(to);
      refresh();
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  };

  const addFile = async () => {
    const name = (newPath ?? '').trim();
    if (!name) return setNewPath(null);
    if (!(await askLeave())) return;
    try {
      await teamApi.put(`${path}/files`, { path: name, content: '', expected_version: knownVersion.current });
      setNewPath(null);
      refresh();
      setSelected(name);
      setDraft(null);
      setMode('raw');
    } catch (e) {
      fail(e);
    }
  };

  const removeFile = async (file: FileEntry = current) => {
    const ok = await confirm({
      title: t('detail.deleteFileTitle', { path: file.path }),
      description: t('detail.deleteFileDesc'),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`${path}/files/${encodeURIComponent(file.id)}?expected_version=${knownVersion.current}`);
      if (file.path === current.path) {
        setSelected(SKILL_MD);
        setDraft(null);
        setMode(modeFor(files[0]));
      }
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  const removeSkill = async () => {
    const ok = await confirm({
      title: t('detail.deleteTitle', { name: skill.name }),
      description: t('detail.deleteDesc', { count: skill.employees.length }),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(path);
      toast.success(t('detail.deleted'));
      leaving.current = true;
      navigate(teamPath(spaceId, 'skills'));
    } catch (e) {
      fail(e);
    }
  };

  const refreshFromSource = async () => {
    const ok = await confirm({
      title: t('detail.refreshTitle'),
      description: t('detail.refreshDesc'),
      confirmText: t('detail.refresh'),
    });
    if (!ok) return;
    setRefreshing(true);
    try {
      setData(await teamApi.post<TeamSkillDetail>(`${path}/refresh`));
      setDraft(null);
      toast.success(t('detail.refreshed'));
    } catch (e) {
      fail(e);
    } finally {
      setRefreshing(false);
    }
  };

  /** 名称、描述就地改：一起提交，失败提示后退回原值 */
  const saveMeta = async (patch: { name?: string; description?: string }) => {
    try {
      setData(await teamApi.put<TeamSkillDetail>(path, {
        name: patch.name ?? skill.name, description: patch.description ?? skill.description, expected_version: knownVersion.current,
      }));
    } catch (e) {
      fail(e);
    }
  };

  // 页头「挂到数字员工」和属性栏「挂载」共用一份员工列表
  const allEmployees = useQuery(employeeListOptions(spaceId), teamQueryClient).data;
  const employees = useMemo(
    () => (allEmployees ?? []).filter((e) => !e.archived_at) as EmployeeLite[],
    [allEmployees],
  );
  const attached = new Set(skill.employees.map((e) => e.id));
  const attachable = employees.filter((e) => e.can_manage && !attached.has(e.id));
  const attach = async (id: string) => {
    try {
      await teamApi.post(`/team/v1/employees/${encodeURIComponent(id)}/skills/add`, { skill_ids: [skill.id] });
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  const canRefresh = skill.can_manage && !!skill.origin && REFRESHABLE.includes(skill.origin.type);
  const updated = new Date(skill.updated_at);
  const updatedText = Number.isNaN(updated.getTime())
    ? ''
    : updated.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const md = isMarkdown(current.path);
  const showPreview = md && mode === 'preview';
  const paths = files.map((f) => f.path);
  const renderLink = (href: string, children: ReactNode) => {
    const target = skillLinkTarget(href, current.path, paths);
    return target ? (
      <button type="button" title={target} onClick={() => openFile(target)}
        className="cursor-pointer underline underline-offset-2 [overflow-wrap:anywhere]">
        {children}
      </button>
    ) : null;
  };

  return (
    <TeamPage
      title={<TeamBreadcrumb segments={[{ label: t('title'), to: teamPath(spaceId, 'skills') }]} leaf={<span className="truncate">{skill.name}</span>} />}
      aside={(
        <SkillAside skill={skill} spaceId={spaceId} attachable={attachable} onAttach={(id) => void attach(id)}
          onChanged={refresh} fileCount={files.length} updated={updatedText} onOpenHistory={() => setHistoryOpen(true)} />
      )}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-start gap-3 border-b border-[var(--border-default)] px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-btn-secondary-bg)] text-[var(--text-secondary)]">
            <BookOpenText size={18} strokeWidth={1.75} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <SkillName name={skill.name} canEdit={skill.can_manage} onSave={(name) => void saveMeta({ name })} />
            <SkillDescription description={skill.description} canEdit={skill.can_manage}
              onSave={(description) => void saveMeta({ description })} />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => setHistoryOpen(true)}>
              <History size={14} />
              {t('history.open')}
            </Button>
            {canRefresh && (
              <Button size="sm" variant="secondary" loading={refreshing} onClick={() => void refreshFromSource()}>
                <RefreshCw size={14} />
                {t('detail.refresh')}
              </Button>
            )}
            {skill.can_manage && (
              <TeamTip text={t('detail.delete')}>
                <Button size="sm" variant="secondary" tone="quiet" compact aria-label={t('detail.delete')}
                  className="hover:text-[var(--text-danger)]" onClick={() => void removeSkill()}>
                  <Trash2 size={15} />
                </Button>
              </TeamTip>
            )}
          </div>
        </div>
        {conflict !== null && (
          <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-2 text-13">
            <span className="min-w-0 flex-1">
              {t('history.conflict', { version: conflict })}
              {dirty && ` ${t('history.conflictDraft')}`}
            </span>
            <Button size="xs" variant="secondary" onClick={reload}>{t('history.reload')}</Button>
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          <nav className="flex w-56 shrink-0 flex-col border-r border-[var(--border-default)]" aria-label={t('detail.files')}>
            <div className="flex items-center justify-between px-3 py-2 text-12 text-[var(--text-secondary)]">
              {t('detail.files')}
              {skill.can_manage && (
                <TeamTip text={t('detail.newFile')}>
                  <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.newFile')}
                    onClick={() => setNewPath('')}>
                    <FilePlus size={13} />
                  </Button>
                </TeamTip>
              )}
            </div>
            {newPath !== null && (
              <div className="px-2 pb-2">
                <Input size="sm" mono autoFocus ariaLabel={t('detail.newFile')} value={newPath} onChange={setNewPath}
                  placeholder="templates/report.md" onBlur={() => !newPath.trim() && setNewPath(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void addFile();
                    if (e.key === 'Escape') setNewPath(null);
                  }} />
              </div>
            )}
            <FileTree files={files} current={current.path} dirty={dirty} onOpen={(p) => void openFile(p)}
              manage={skill.can_manage ? {
                onEdit: (p) => void editFile(p),
                onRename: renameFile,
                onDelete: (p) => { const f = files.find((x) => x.path === p); if (f) void removeFile(f); },
              } : undefined} />
          </nav>
          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4">
              <span className="min-w-0 flex-1 truncate font-mono text-12 text-[var(--text-secondary)]">
                {current.path}
                {dirty && <span className="ml-1.5 text-[var(--warning-accent)]" title={t('detail.unsaved')}>●</span>}
              </span>
              {md && (
                <SegmentedControl<Mode>
                  aria-label={t('detail.viewMode')}
                  value={mode}
                  onValueChange={setMode}
                  height={26}
                  optionHeight={22}
                  options={[
                    { value: 'preview', label: t('detail.preview') },
                    { value: 'raw', label: t('detail.raw') },
                  ]}
                />
              )}
              {skill.can_manage && current.path !== SKILL_MD && (
                <Button size="xs" variant="secondary" tone="quiet" onClick={() => void removeFile()}>
                  {t('detail.deleteFile')}
                </Button>
              )}
              {saved && !dirty && <SavedMark />}
              {/* 只在原文里有改动时出现；预览里没东西可存 */}
              {dirty && !showPreview && (
                <TeamTip text={t('detail.save')} keys="Ctrl+S">
                  <Button size="xs" variant="primary" loading={saving} onClick={() => void save()}>
                    {t('detail.save')}
                  </Button>
                </TeamTip>
              )}
            </div>
            <div ref={editorBox} className="min-h-0 flex-1 overflow-auto">
              {/* 预览和原文同一个内容列（同宽、同左边距），来回切正文不跳 */}
              <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-8 py-6">
                {showPreview ? (
                  text.trim() ? (
                    <div className="text-15 leading-[1.6] text-[var(--msg-assistant-text)]">
                      <MarkdownRenderer content={stripFrontmatter(text)} workingDir="" allowPrivilegedLinks={false}
                        renderLink={renderLink} />
                    </div>
                  ) : (
                    <p className="text-13 text-[var(--text-tertiary)]">{t('detail.emptyPreview')}</p>
                  )
                ) : (
                  // 编辑区不垫白 / 黑框，直接落在面板上，和右侧属性栏一个质感
                  <Textarea aria-label={current.path} value={text} onChange={edit} readOnly={!skill.can_manage}
                    placeholder={skill.can_manage ? t(placeholderKey(current.path)) : undefined}
                    className="min-h-80 flex-1 resize-none rounded-none border-0 bg-transparent p-0 font-mono text-13 leading-[1.6] focus:ring-0" />
                )}
              </div>
            </div>
          </section>
        </div>
      </div>
      <SkillHistoryDialog skill={skill} open={historyOpen} onOpenChange={setHistoryOpen} onRestored={(next) => {
        setData(next);
        setDraft(null);
        setConflict(null);
      }} />
    </TeamPage>
  );
}

interface TreeNode {
  name: string;
  path: string;
  children: TreeNode[] | null;
}

/** 支持文件的路径拼成目录树：目录在前、同级按名字排 */
function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode[] = [];
  for (const full of paths) {
    const parts = full.split('/');
    let level = root;
    parts.forEach((name, i) => {
      const leaf = i === parts.length - 1;
      const at = parts.slice(0, i + 1).join('/');
      let node = level.find((n) => n.name === name && (n.children === null) === leaf);
      if (!node) {
        node = { name, path: at, children: leaf ? null : [] };
        level.push(node);
      }
      if (node.children) level = node.children;
    });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => Number(!a.children) - Number(!b.children) || a.name.localeCompare(b.name));
    nodes.forEach((n) => n.children && sort(n.children));
    return nodes;
  };
  return sort(root);
}

/** 文件树的行和 Solo 技能详情（SkillhubDetailView 的 FileTreeRow）同款：等宽 14px、选中是实心圆角块、文件行留出箭头位和目录名对齐 */
interface FileActions {
  onEdit: (path: string) => void;
  /** 返回改成了没有 */
  onRename: (from: string, to: string) => Promise<boolean>;
  onDelete: (path: string) => void;
}

/** 重命名的新路径：返回错误文案的 key，合法返回 null（服务端同款规则，省一次往返） */
function renameProblem(to: string, from: string, paths: readonly string[]): string | null {
  if (!to) return 'tree.errEmpty';
  if (to.startsWith('/') || to.endsWith('/') || to.split('/').some((seg) => seg === '..' || seg === '')) return 'tree.errInvalid';
  if (to === SKILL_MD || (to !== from && paths.includes(to))) return 'tree.errExists';
  return null;
}

function FileTree({ files, current, dirty, onOpen, manage }: {
  files: FileEntry[];
  current: string;
  dirty: boolean;
  onOpen: (path: string) => void;
  /** 有管理权限才给：悬停「⋯」和右键菜单（编辑 / 重命名 / 删除），SKILL.md 只能编辑 */
  manage?: FileActions;
}) {
  const { t } = useTranslation('teamSkills');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const ctx = useContextMenu();
  const [menuPath, setMenuPath] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; draft: string; error: string | null } | null>(null);
  const submitRename = async () => {
    if (!renaming || !manage) return;
    const to = renaming.draft.trim();
    if (to === renaming.path) return setRenaming(null);
    const problem = renameProblem(to, renaming.path, files.map((f) => f.path));
    if (problem) return setRenaming({ ...renaming, error: problem });
    if (await manage.onRename(renaming.path, to)) setRenaming(null);
  };
  const items = (path: string) => manage && (
    <>
      <DropdownMenuItem onSelect={() => manage.onEdit(path)}><Pencil size={14} />{t('tree.edit')}</DropdownMenuItem>
      {path !== SKILL_MD && (
        <>
          <DropdownMenuItem onSelect={() => setRenaming({ path, draft: path, error: null })}>
            <TextCursorInput size={14} />{t('tree.rename')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => manage.onDelete(path)}>
            <Trash2 size={14} />{t('tree.delete')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
  const support = useMemo(() => buildTree(files.filter((f) => f.path !== SKILL_MD).map((f) => f.path)), [files]);
  const row = (depth: number) => ({ paddingLeft: 4 + depth * 16 });
  const rowClass = 'flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-[var(--msg-assistant-text)] transition-colors';

  const fileRow = (path: string, name: string, depth: number) => {
    if (renaming?.path === path) {
      return (
        <li key={path} style={row(depth)}>
          <Input size="sm" mono autoFocus ariaLabel={t('tree.renameLabel', { path })} value={renaming.draft}
            onChange={(draft) => setRenaming({ ...renaming, draft, error: null })}
            onBlur={() => setRenaming(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitRename();
              if (e.key === 'Escape') setRenaming(null);
            }} />
          {renaming.error && <p role="alert" className="mt-1 px-1 text-11 text-[var(--error-fg)]">{t(renaming.error)}</p>}
        </li>
      );
    }
    return (
      <li key={path} className="group relative"
        onContextMenu={manage ? (e) => {
          setMenuPath(path);
          ctx.onContextMenu(e);
        } : undefined}>
        <button type="button" onClick={() => onOpen(path)} title={path} style={manage ? { ...row(depth), paddingRight: 32 } : row(depth)}
          aria-current={path === current || undefined}
          className={cn(rowClass, path === current ? 'bg-[var(--settings-btn-secondary-bg)]' : 'hover:bg-[var(--surface-hover)]')}>
          <span aria-hidden className="inline-block w-[13px] shrink-0" />
          <FileText size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
          <span className="truncate font-mono text-sm">{name}</span>
          {dirty && path === current && <span className="shrink-0 text-[var(--warning-accent)]" aria-hidden>●</span>}
        </button>
        {manage && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('tree.actions', { path })}
                className="absolute right-1 top-1/2 inline-flex size-5 -translate-y-1/2 items-center after:absolute after:-inset-1 justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-[var(--surface-hover)] group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100">
                <MoreHorizontal size={14} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36" onCloseAutoFocus={(e) => e.preventDefault()}>{items(path)}</DropdownMenuContent>
          </DropdownMenu>
        )}
      </li>
    );
  };
  const nodes = (list: TreeNode[], depth: number): ReactNode => list.map((n) => {
    if (!n.children) return fileRow(n.path, n.name, depth);
    const open = !collapsed.has(n.path);
    const Caret = open ? ChevronDown : ChevronRight;
    const Icon = open ? FolderOpen : Folder;
    return (
      <li key={n.path}>
        <button type="button" aria-expanded={open} style={row(depth)}
          onClick={() => setCollapsed((prev) => {
            const next = new Set(prev);
            if (!next.delete(n.path)) next.add(n.path);
            return next;
          })}
          className={cn(rowClass, 'hover:bg-[var(--surface-hover)]')}>
          <Caret size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
          <Icon size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
          <span className="truncate font-mono text-sm">{n.name}</span>
        </button>
        {open && <ul className="mt-[2px] flex flex-col gap-[2px]">{nodes(n.children, depth + 1)}</ul>}
      </li>
    );
  });
  const heading = 'px-1 pb-1 pt-2 text-11 font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]';

  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 pb-2">
      <div className={heading}>{t('detail.mainFile')}</div>
      <ul className="flex flex-col gap-[2px]">{fileRow(SKILL_MD, SKILL_MD, 0)}</ul>
      {support.length > 0 && (
        <>
          <div className={cn(heading, 'mt-2')}>{t('detail.supportFiles', { count: files.length - 1 })}</div>
          <ul className="flex flex-col gap-[2px]">{nodes(support, 0)}</ul>
        </>
      )}
      {menuPath && ctx.menu(items(menuPath))}
    </div>
  );
}

/** 页头名称：平时是标题文字，点一下变输入框；回车 / 失焦保存，Esc 放弃，清空不改 */
function SkillName({ name, canEdit, onSave }: { name: string; canEdit: boolean; onSave: (name: string) => void }) {
  const { t } = useTranslation('teamSkills');
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const next = draft?.trim();
    setDraft(null);
    if (next && next !== name) onSave(next);
  };
  const text = 'text-lg font-medium leading-tight text-[var(--msg-assistant-text)]';
  if (draft !== null) {
    return (
      <input autoFocus aria-label={t('fields.name')} value={draft} maxLength={128}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
          if (e.key === 'Escape') setDraft(null);
        }}
        className={cn('-mx-1.5 min-w-0 rounded-md bg-[var(--surface-elevated)] px-1.5 outline-none ring-1 ring-[var(--border-default)]', text)} />
    );
  }
  return (
    <h2 className={cn('min-w-0', text)} title={name}>
      {canEdit ? (
        <button type="button" onClick={() => setDraft(name)}
          className="-mx-1.5 block max-w-full cursor-text truncate rounded-md px-1.5 text-left hover:bg-[var(--surface-hover)]">
          {name}
        </button>
      ) : (
        <span className="block truncate">{name}</span>
      )}
    </h2>
  );
}

/** 页头描述：点一下改；空着时灰字「添加描述」。回车 / 失焦保存，Shift+回车换行，Esc 放弃 */
function SkillDescription({ description, canEdit, onSave }: {
  description: string;
  canEdit: boolean;
  onSave: (description: string) => void;
}) {
  const { t } = useTranslation('teamSkills');
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const next = (draft ?? '').trim();
    setDraft(null);
    if (next !== description) onSave(next);
  };
  if (draft !== null) {
    return (
      <Textarea autoFocus rows={2} aria-label={t('fields.description')} value={draft} onChange={setDraft} onBlur={commit}
        placeholder={t('detail.addDescription')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            commit();
          }
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className="-mx-1.5 w-[calc(100%+0.75rem)] resize-none px-1.5 py-0.5 text-13" />
    );
  }
  if (!canEdit) {
    return description ? <p className="line-clamp-2 text-13 text-[var(--text-secondary)]" title={description}>{description}</p> : null;
  }
  return (
    <button type="button" onClick={() => setDraft(description)} title={description || undefined}
      className={cn('-mx-1.5 line-clamp-2 self-start rounded-md px-1.5 text-left text-13 hover:bg-[var(--surface-hover)]',
        description ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
      {description || t('detail.addDescription')}
    </button>
  );
}

/** 挑一名数字员工挂上：页头「挂到数字员工」和属性栏「挂载」是同一个选择器 */
function AttachPicker({ employees, label, trigger, onAttach }: {
  employees: EmployeeLite[];
  label: string;
  trigger: ReactNode;
  onAttach: (id: string) => void;
}) {
  return (
    <OptionsPicker
      align="end"
      width="w-80"
      selected={[]}
      ariaLabel={label}
      trigger={trigger}
      options={employees.map((e) => ({
        value: e.id,
        label: e.name,
        hint: e.name,
        icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />,
        trailing: (
          <span aria-hidden>
            <VendorIcon vendor={agentKindToVendor(e.engine)} size={12} />
          </span>
        ),
      }))}
      onSelect={onAttach}
    />
  );
}

function SkillAside({ skill, spaceId, attachable, onAttach, onChanged, fileCount, updated, onOpenHistory }: {
  skill: TeamSkillDetail;
  spaceId: string;
  attachable: EmployeeLite[];
  onAttach: (id: string) => void;
  onChanged: () => void;
  fileCount: number;
  /** 更新时间，已按界面语言排好；取不到是空串 */
  updated: string;
  onOpenHistory: () => void;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const [propsOpen, setPropsOpen] = useState(true);
  const [employeesOpen, setEmployeesOpen] = useState(true);
  const call = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (e) {
      toast.error(skillErrorText(t, e));
    }
  };
  const emp = (id: string) => `/team/v1/employees/${encodeURIComponent(id)}/skills`;
  const origin = skill.origin;
  // 链接不合格（不是 http(s)）或带仓库内路径时，跟在来源名后面，悬停看全
  const sourceNote = [originSourceUrl(origin) ? '' : origin?.source_url, origin?.source_path].filter(Boolean).join(' · ');
  // 创建者可能是数字员工（它自己建的 Skill），按字典认出来才能给对的头像
  const creatorType = catalog.employees.some((e) => e.id === skill.created_by) ? 'employee' : 'member';

  return (
    <div className="flex flex-col gap-3 py-3 pl-3">
      <section aria-label={t('detail.properties')}>
        <SidebarSectionHeader title={t('detail.properties')} open={propsOpen} onToggle={() => setPropsOpen((v) => !v)} />
        {propsOpen && (
          <PropertyGrid aligned>
            <PropertyRow label={t('detail.source')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <OriginLabel origin={origin} />
                {sourceNote && (
                  <span className="min-w-0 truncate font-mono text-[var(--text-secondary)]" title={sourceNote}>{sourceNote}</span>
                )}
              </span>
            </PropertyRow>
            <PropertyRow label={t('detail.creator')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar name={skill.created_by_name} type={creatorType} id={skill.created_by} hoverCard size="sm" />
                <span className="truncate">{skill.created_by_name}</span>
              </span>
            </PropertyRow>
            <PropertyLinkRow label={t('detail.version')} onClick={onOpenHistory}>
              <span className="truncate">
                {t('history.version', { version: skill.version })}
                {updated && <span className="text-[var(--text-secondary)]"> · {t('detail.updatedShort', { when: updated })}</span>}
              </span>
            </PropertyLinkRow>
            <PropertyRow label={t('detail.files')}>{t('detail.fileCount', { count: fileCount })}</PropertyRow>
            <PropertyRow label={t('detail.createdOn')}>
              <span className="text-[var(--text-primary)]">{new Date(skill.created_at).toLocaleDateString(i18n.language)}</span>
            </PropertyRow>
            <SkillLabels spaceId={spaceId} skillId={skill.id} labels={skill.labels ?? []} canManage={skill.can_manage}
              onChanged={onChanged} />
          </PropertyGrid>
        )}
      </section>

      <section aria-label={t('detail.employees', { count: skill.employees.length })} className="flex flex-col">
        <SidebarSectionHeader
          title={t('detail.employees', { count: skill.employees.length })}
          open={employeesOpen}
          onToggle={() => setEmployeesOpen((v) => !v)}
          actions={attachable.length > 0 && (
            <AttachPicker employees={attachable} label={t('detail.attach')} onAttach={onAttach}
              trigger={<Button size="xs" variant="secondary">{t('detail.attach')}</Button>} />
          )}
        />
        {employeesOpen && (
          <div className="flex flex-col gap-2 pl-2">
            {skill.employees.length === 0 && <DashedEmpty>{t('detail.noEmployees')}</DashedEmpty>}
            <ul className="flex flex-col gap-0.5">
              {skill.employees.map((e) => {
                const description = catalog.employees.find((x) => x.id === e.id)?.description;
                return (
                  <li key={e.id} className="group -mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-[var(--surface-hover)]">
                    <button type="button" title={e.name}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left"
                      onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(e.id)}`))}>
                      <ActorFace type="employee" id={e.id} name={e.name} size="md" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-[var(--text-primary)]">{e.name}</span>
                        {description && <span className="block truncate text-[var(--text-secondary)]">{description}</span>}
                      </span>
                    </button>
                    <Switch checked={e.enabled} disabled={!e.can_manage} aria-label={t('detail.enabledFor', { name: e.name })}
                      onCheckedChange={(enabled) => void call(() =>
                        teamApi.put(`${emp(e.id)}/${encodeURIComponent(skill.id)}/enabled`, { enabled }))} />
                    {/* 卸载平时藏着，悬停或键盘移到这一行才出现，免得和开关挤在一起 */}
                    {e.can_manage && (
                      <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                        <TeamTip text={t('detail.detach', { name: e.name })}>
                          <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.detach', { name: e.name })}
                            onClick={() => void call(() => teamApi.del(`${emp(e.id)}/${encodeURIComponent(skill.id)}`))}>
                            <X size={13} />
                          </Button>
                        </TeamTip>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
