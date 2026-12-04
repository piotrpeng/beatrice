/**
 * 添加 / 编辑项目资源（Multica project-resources-section + github-ref-dialog 的 Kwork 版）：
 *
 * - 共享文件夹（默认）：不用填，Kwork 存一份、所有数字员工共用；可选一个本机文件夹作初始内容。一个项目只能一个，
 *   编辑时只能改名称（服务端不让它和别的资源互换，里面的文件会丢）
 * - 已有 Git 仓库：地址 + 可选 ref
 * - 在 GitLab 上新建：在「Git 仓库」页签里点「还没有仓库？在 GitLab 上新建」切过去（再点「填已有仓库的地址」切回）。
 *   仓库名（空 = 用项目名）+ 可选一个本机文件夹作第一次提交（main 打 zip 传 blob）；
 *   空间设置里没连 GitLab 或没设「新建仓库的组」时写明去哪设。只在添加时有，编辑时没有
 * - SVN 仓库：主机 id + 仓库地址；每名员工用自己在这台主机上的账号 checkout 一份（ADR-0039）。暂时隐藏：添加时不出这个页签，
 *   只有编辑已有的 SVN 资源时才出
 * - SSH 机器（ADR-0045）：地址、端口、账号、登录方式 + 密码 / 私钥，可选常用目录；凭证存在项目上，项目里的数字员工
 *   跑任务时都能连。服务端登录一次才存、凭证不回；编辑时密码留空 = 沿用（只在地址、端口、账号、登录方式都没改时）。
 *   只有空间 owner / admin 和真人项目负责人能填（canManageSshMachine），别人连页签都看不到；服务端还会再拒一次（错误码换成说人话的原因）
 *
 * 编辑能在 Git / SVN / SSH 之间换（服务端不让改 AWB / SSH，跨这两类时由调用方用新资源替换旧的）；
 * 资源最近一次拉取失败过（failure）时，把出问题的字段标红、下面写原因，改了这个字段就不再标。
 * Git 地址格式不对（或带了令牌）时字段下面写红字，保存按钮不可点。
 * 输入框里按回车 = 点保存；地址框里贴浏览器地址栏的 `…/tree/分支`（GitLab 是 `…/-/tree/分支`）、或敲完离开输入框时，会自动拆成仓库地址和 ref
 * （手敲过程中不拆，免得敲到 `/tree/m` 就被截断）。
 */
import { Folder } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { AwbSshBrowseDialog } from '@/components/settings/AwbSshBrowseDialog';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { notifySkippedDirs } from '@/lib/folderSkippedDirsNotice';

import { SoloSshHostSelect, type SoloSshHost } from '../SoloSshHostPicker';
import type { TeamRun } from '../issues/types';
import { teamApi, TeamApiError } from '../api';
import { teamQueryClient } from '../query/client';
import { sshHostCandidatesOptions, vcsConnectionsOptions, type HostCandidate } from '../query/pageQueries';
import { Field, ProjectDialog } from './controls';
import { type ResourceInput, type SshAuth, type TeamProjectResource, gitUrlProblem, isShared, resourceMode, runErrorDetail, splitGitUrlRef } from './model';

type Choice = 'shared' | 'git' | 'new' | 'svn' | 'ssh';

/** 服务端这几种错误码换成说人话的原因；其余照原文 */
const ERROR_CODES = ['team_gitlab_repo_not_configured', 'team_gitlab_repo_exists', 'team_resource_duplicate', 'team_ssh_machine_forbidden'] as const;

const NO_HOSTS: HostCandidate[] = [];

function initialChoice(res?: ResourceInput): Choice {
  if (!res) return 'shared';
  if (res.kind !== 'awb') return res.kind;
  return isShared(res) ? 'shared' : 'git';
}

function str(ref: unknown, key: string): string {
  const value = (ref as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : '';
}

export function ResourceDialog({
  open,
  onOpenChange,
  spaceId,
  projectId,
  initial,
  failure,
  onSubmit,
  canManageSsh,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  projectId?: string;
  /** 能不能填 SSH 机器（见 canManageSshMachine）；不能就不出「SSH 机器」页签 */
  canManageSsh: boolean;
  /** 编辑时传入 */
  initial?: TeamProjectResource;
  /** 这个资源最近一次拉取失败的运行（见 resourceFailure） */
  failure?: TeamRun;
  onSubmit: (input: ResourceInput) => Promise<void>;
}) {
  const { t } = useTranslation('teamProjects');
  return (
    <ProjectDialog open={open} onOpenChange={onOpenChange} title={initial ? t('resource.edit') : t('resource.add')}>
      <ResourceForm
        spaceId={spaceId}
        projectId={projectId}
        initial={initial}
        failure={failure}
        onSubmit={onSubmit}
        onDone={() => onOpenChange(false)}
        canManageSsh={canManageSsh}
      />
    </ProjectDialog>
  );
}

/**
 * 资源表单本体（类型、地址 / 文件夹 / 主机目录、名称、模式说明 + 取消 / 保存）：弹窗里用，新建项目时直接嵌在对话框里
 * （那里按钮叫「移除此资源 / 完成」，和对话框底部的「取消 / 创建」分开；不点「完成」，填好的资源也随「创建」一起提交，
 * 所以用 onDraft 把当前填的资源和「还不能提交」实时交给对话框）。
 */
export function ResourceForm({
  spaceId,
  projectId,
  initial,
  failure,
  onSubmit,
  onDone,
  cancelLabel,
  submitLabel,
  onDraft,
  canManageSsh,
}: {
  spaceId: string;
  projectId?: string;
  initial?: TeamProjectResource;
  failure?: TeamRun;
  /** 能不能填 SSH 机器（见 canManageSshMachine）；不能就不出「SSH 机器」页签 */
  canManageSsh: boolean;
  onSubmit: (input: ResourceInput) => Promise<void>;
  /** 取消或保存成功后 */
  onDone: () => void;
  cancelLabel?: string;
  submitLabel?: string;
  /** 每次填写变化：当前能提交的资源（没填完是 null）、现在还不能提交（Git 地址格式不对，或本机文件夹还在上传） */
  onDraft?: (input: ResourceInput | null, invalid: boolean) => void;
}) {
  const { t } = useTranslation(['teamProjects', 'common']);
  const ref = initial?.ref;
  const [choice, setChoice] = useState<Choice>(initialChoice(initial));
  const [gitUrl, setGitUrl] = useState(str(ref, 'git_url'));
  const [gitRef, setGitRef] = useState(str(ref, 'ref'));
  const [blob, setBlob] = useState<{ id: string; name: string } | null>(null);
  const [repoName, setRepoName] = useState('');
  const [hostId, setHostId] = useState(str(ref, 'host_id'));
  const [dir, setDir] = useState(str(ref, 'dir'));
  const [pickingDir, setPickingDir] = useState(false);
  const [soloMode, setSoloMode] = useState(false);
  const [soloHost, setSoloHost] = useState<SoloSshHost>();
  const [svnUrl, setSvnUrl] = useState(str(ref, 'url'));
  const [sshHost, setSshHost] = useState(str(ref, 'host'));
  const initialPort = initial?.kind === 'ssh' && typeof (ref as { port?: number } | undefined)?.port === 'number' ? String((ref as { port: number }).port) : '22';
  const [port, setPort] = useState(initialPort);
  const [sshUser, setSshUser] = useState(str(ref, 'user'));
  const [auth, setAuth] = useState<SshAuth>(str(ref, 'auth') === 'key' ? 'key' : 'password');
  const [secret, setSecret] = useState('');
  const [label, setLabel] = useState(initial?.label ?? '');
  const hosts = useQuery(sshHostCandidatesOptions(spaceId, choice === 'ssh' || choice === 'svn'), teamQueryClient).data ?? NO_HOSTS;
  const connections = useQuery({ ...vcsConnectionsOptions(spaceId), enabled: !initial }, teamQueryClient).data;
  const repoGroup = connections?.find((c) => c.repo_namespace);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const pickFolder = async () => {
    setError('');
    const picked = await window.electronAPI.showOpenDirectoryDialog();
    if (picked.canceled || !picked.path) return;
    setBusy(true);
    try {
      const { blob, skippedDirs } = await window.electronAPI.team.uploadFolder(spaceId, picked.path);
      notifySkippedDirs(skippedDirs, t);
      const uploaded = blob as { id: string; filename: string };
      const name = picked.path.split(/[\\/]/).filter(Boolean).pop() ?? uploaded.filename;
      setBlob({ id: uploaded.id, name });
      if (!repoName) setRepoName(name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const urlProblem = choice === 'git' ? gitUrlProblem(gitUrl) : '';
  const input = useMemo((): ResourceInput | null => {
    const base = { label: label.trim() || undefined };
    if (choice === 'shared') return { ...base, kind: 'awb', ref: { source: 'shared', ...(blob && !initial ? { blob_id: blob.id } : {}) } };
    if (choice === 'git')
      return gitUrl.trim() && !urlProblem
        ? { ...base, kind: 'awb', ref: { source: 'git', git_url: gitUrl.trim(), ...(gitRef.trim() ? { ref: gitRef.trim() } : {}) } }
        : null;
    if (choice === 'new')
      return repoGroup
        ? { ...base, kind: 'awb', ref: { source: 'new', ...(repoName.trim() ? { name: repoName.trim() } : {}), ...(blob ? { blob_id: blob.id } : {}) } }
        : null;
    const host = hosts.find((h) => h.id === hostId.trim());
    const hostRef = { host_id: hostId.trim(), ...(host ? { host_label: host.label } : {}) };
    if (choice === 'svn') return hostId.trim() && svnUrl.trim() ? { ...base, kind: 'svn', ref: { ...hostRef, url: svnUrl.trim() } } : null;
    if (soloMode) return soloHost ? {
      ...base,
      kind: 'ssh',
      source_host_id: soloHost.id,
      ref: dir.trim() ? { dir: dir.trim() } : {},
    } : null;
    const portNum = Number(port.trim() || '22');
    if (!sshHost.trim() || !sshUser.trim() || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    // 编辑时登录方式没变、已存过凭证，密码可以留空沿用
    const keepSecret = initial?.kind === 'ssh' && !!initial.has_secret && sshHost.trim() === str(ref, 'host')
      && sshUser.trim() === str(ref, 'user') && String(portNum) === initialPort && auth === str(ref, 'auth');
    if (!secret.trim() && !keepSecret) return null;
    return {
      ...base,
      kind: 'ssh',
      ref: { host: sshHost.trim(), port: portNum, user: sshUser.trim(), auth, ...(dir.trim() ? { dir: dir.trim() } : {}) },
      ...(secret.trim() ? { secret } : {}),
    };
  }, [choice, gitUrl, gitRef, urlProblem, repoGroup, repoName, blob, hostId, dir, svnUrl, label, hosts, initial, sshHost, port, sshUser, auth, secret, ref, initialPort, soloMode, soloHost]);
  // 本机文件夹还在打包上传（busy）时也算没填好：不然父弹窗点「创建」会建出一个空的共享文件夹
  useEffect(() => onDraft?.(input, !!urlProblem || busy || pickingDir || (choice === 'ssh' && soloMode && !soloHost)), [input, urlProblem, busy, pickingDir, choice, soloMode, soloHost]); // eslint-disable-line react-hooks/exhaustive-deps

  const sshInput = input?.kind === 'ssh' ? input : null;
  const pickerHost = sshInput ? {
    id: soloMode && soloHost ? soloHost.id : sshHost.trim(),
    host: soloMode && soloHost ? soloHost.host : sshHost.trim(),
    port: soloMode && soloHost ? soloHost.port : Number(port.trim() || '22'),
    user: soloMode && soloHost ? soloHost.user : sshUser.trim(),
    projects: [],
  } : null;

  // 拉取失败过：Git 标地址；SVN 标地址。SSH 机器不当工作目录，不会拉取失败。改了那个字段就不再标
  const problemField = !failure || initial?.kind === 'ssh' ? null : initial?.kind === 'svn' ? 'svnUrl' : 'gitUrl';
  const untouched = {
    gitUrl: gitUrl === str(ref, 'git_url'),
    host: hostId === str(ref, 'host_id'),
    svnUrl: svnUrl === str(ref, 'url'),
  };
  const problem = (field: keyof typeof untouched) =>
    problemField === field && untouched[field] && choice === initialChoice(initial)
      ? t('resource.lastFailure', { reason: runErrorDetail(failure?.error, t) })
      : '';

  const submit = async () => {
    if (!input) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(input);
      onDone();
    } catch (e) {
      const code = e instanceof TeamApiError ? e.code : '';
      const message = e instanceof Error ? e.message : String(e);
      setError(
        code === 'team_solo_ssh_host_not_found'
          ? t('common:teamSoloSsh.missing')
          : (ERROR_CODES as readonly string[]).includes(code)
          ? t(`resource.error.${code}`)
          : code === 'team_ssh_login_failed'
            ? t('resource.error.team_ssh_login_failed', { reason: message })
            : message,
      );
    } finally {
      setBusy(false);
    }
  };

  // 回车提交（输入法选字的回车、Ctrl/⌘+Enter 不算：后者留给外层对话框的「创建」）
  const enterSubmits = {
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || !input || busy) return;
      e.preventDefault();
      void submit();
    },
  };
  /** 地址是 `…/tree/分支` 就拆成地址 + ref，拆了返回 true */
  const splitGitUrl = (raw: string) => {
    const split = splitGitUrlRef(raw);
    if (!split.ref) return false;
    setGitUrl(split.url);
    setGitRef(split.ref);
    return true;
  };
  const gitUrlKeys = {
    // 敲完直接回车：先拆开，让用户看一眼地址和 ref 再回车保存
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing && splitGitUrl(gitUrl)) return e.preventDefault();
      enterSubmits.onKeyDown(e);
    },
    onPaste: (e: ClipboardEvent<HTMLInputElement>) => {
      if (splitGitUrl(e.clipboardData.getData('text'))) e.preventDefault();
    },
    onBlur: () => void splitGitUrl(gitUrl),
  };

  // 不用 Field：<label> 包住按钮会把整段说明变成按钮的名字，点说明文字也会弹选择框
  const folderPicker = (hint: string) => (
    <div role="group" aria-label={t('resource.folder')} className="mb-3">
      <span className="mb-1 block text-xs text-muted-foreground">{t('resource.folder')}</span>
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm" loading={busy} onClick={() => void pickFolder()}>
          {t('resource.pickFolder')}
        </Button>
        {blob && <span className="truncate text-sm">{blob.name || blob.id}</span>}
      </div>
      <p className="mt-1 text-xs text-[var(--text-secondary)]">{t(hint)}</p>
    </div>
  );

  // SVN 暂时隐藏（ADR-0039）：只有编辑已有的 SVN 资源时才出这个页签
  const svn: Choice[] = initial?.kind === 'svn' ? ['svn'] : [];
  const ssh: Choice[] = canManageSsh ? ['ssh'] : [];
  const tabs: Choice[] = initial && isShared(initial) ? ['shared'] : initial ? ['git', ...svn, ...ssh] : ['shared', 'git', ...ssh];
  // 「在 GitLab 上新建」在 Git 仓库页签里切换（只在添加时有）
  const switchRepo = (to: 'git' | 'new') => (
    <button type="button" className="mb-3 text-xs text-[var(--text-secondary)] underline-offset-2 hover:underline" onClick={() => setChoice(to)}>
      {t(to === 'new' ? 'resource.createOnGitlab' : 'resource.useExistingRepo')}
    </button>
  );

  return (
    <>
      <div className="mb-3">
        <SegmentedControl<Choice>
          value={choice === 'new' ? 'git' : choice}
          onValueChange={setChoice}
          options={tabs.map((c) => ({ value: c, label: t(`resource.choice.${c}`) }))}
          fullWidth
          aria-label={t('resource.type')}
        />
      </div>

      {choice === 'git' && (
        <>
          <Field
            label={t('resource.gitUrl')}
            error={urlProblem ? t(`resource.urlProblem.${urlProblem}`) : problem('gitUrl')}
          >
            <Input
              value={gitUrl}
              onChange={(value) => {
                setGitUrl(value);
                if (value.trim() !== gitUrl.trim()) setGitRef('');
              }}
              {...gitUrlKeys}
              size="md"
              placeholder="https://gitlab.example.com/team/app.git"
              ariaLabel={t('resource.gitUrl')}
              error={!!urlProblem || !!problem('gitUrl')}
            />
          </Field>
          <Field label={t('resource.gitRef')}>
            <Input value={gitRef} onChange={setGitRef} {...enterSubmits} size="md" placeholder="main" ariaLabel={t('resource.gitRef')} />
          </Field>
          {!initial && switchRepo('new')}
        </>
      )}

      {choice === 'new' && !repoGroup && connections && (
        <p className="mb-3 text-sm text-[var(--text-secondary)]" data-testid="new-repo-not-configured">
          {t('resource.newRepoNotConfigured')}
        </p>
      )}
      {choice === 'new' && !repoGroup && switchRepo('git')}

      {choice === 'shared' && !initial && folderPicker('resource.sharedFolderHint')}

      {choice === 'new' && repoGroup && (
        <>
          <Field label={t('resource.repoName')} hint={t('resource.repoNameHint', { group: repoGroup.repo_namespace })}>
            <Input value={repoName} onChange={setRepoName} {...enterSubmits} size="md" ariaLabel={t('resource.repoName')} />
          </Field>
          {folderPicker('resource.folderHint')}
          {switchRepo('git')}
        </>
      )}

      {choice === 'ssh' && (
        <>
          {!initial && (
            <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="text-xs text-muted-foreground">{t('common:teamSoloSsh.source')}</span>
              <SegmentedControl<'solo' | 'manual'>
                value={soloMode ? 'solo' : 'manual'}
                options={[
                  { value: 'solo', label: t('common:teamSoloSsh.chooseFromSolo') },
                  { value: 'manual', label: t('common:teamSoloSsh.manualFill') },
                ]}
                onValueChange={(value) => {
                  setSoloMode(value === 'solo');
                  setError('');
                }}
                disabled={busy}
                aria-label={t('common:teamSoloSsh.source')}
                className="min-w-0 flex-1"
                fullWidth
              />
            </div>
          )}
          {soloMode ? (
            <div className="mb-3">
              <SoloSshHostSelect host={soloHost} disabled={busy} onSelect={(host) => {
                setSoloHost(host);
                setError('');
              }} />
            </div>
          ) : (
            <>
              <div className="flex gap-2">
                <div className="min-w-0 flex-1">
                  <Field label={t('resource.sshHost')}>
                    <Input value={sshHost} onChange={setSshHost} {...enterSubmits} size="md" mono placeholder="192.0.2.50" ariaLabel={t('resource.sshHost')} />
                  </Field>
                </div>
                <div className="w-24 shrink-0">
                  <Field label={t('resource.port')}>
                    <Input value={port} onChange={setPort} {...enterSubmits} size="md" mono placeholder="22" ariaLabel={t('resource.port')} />
                  </Field>
                </div>
              </div>
              <Field label={t('resource.sshUser')}>
                <Input value={sshUser} onChange={setSshUser} {...enterSubmits} size="md" mono placeholder="deploy" ariaLabel={t('resource.sshUser')} />
              </Field>
              <div className="mb-3">
                <SegmentedControl<SshAuth>
                  value={auth}
                  onValueChange={setAuth}
                  options={[
                    { value: 'password', label: t('resource.auth.password') },
                    { value: 'key', label: t('resource.auth.key') },
                  ]}
                  fullWidth
                  aria-label={t('resource.auth.label')}
                />
              </div>
              <Field
                label={t(auth === 'key' ? 'resource.auth.key' : 'resource.auth.password')}
                hint={initial?.kind === 'ssh' && initial.has_secret ? t('resource.secretKeepHint') : undefined}
              >
                {auth === 'key' ? (
                  <Textarea
                    value={secret}
                    onChange={setSecret}
                    rows={4}
                    spellCheck={false}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    aria-label={t('resource.auth.key')}
                    className="font-mono text-xs"
                  />
                ) : (
                  <Input value={secret} onChange={setSecret} {...enterSubmits} size="md" secret secretTipContentClassName="z-[10001]" ariaLabel={t('resource.auth.password')} />
                )}
              </Field>
            </>
          )}
          <Field label={t('resource.sshDir')} hint={t('resource.dirHint')}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input value={dir} onChange={setDir} {...enterSubmits} size="md" mono placeholder="/srv/app" ariaLabel={t('resource.sshDir')} />
              </div>
              <Button variant="secondary" size="sm" disabled={!pickerHost || busy} onClick={() => setPickingDir(true)}>
                <Folder size={14} aria-hidden /> {t('resource.chooseSshDir')}
              </Button>
            </div>
          </Field>
        </>
      )}

      {pickingDir && sshInput && pickerHost && (
        <AwbSshBrowseDialog
          open
          host={pickerHost}
          onOpenChange={setPickingDir}
          picker={{
            title: t('resource.chooseSshDir'),
            hint: t('resource.chooseSshDirHint'),
            confirmLabel: t('resource.useSshDir'),
            initialPath: dir.trim().startsWith('/') ? dir.trim() : '',
            list: async (path) => {
              try {
                return await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/project-ssh-directories`, {
                  project_id: projectId ?? initial?.project_id,
                  resource_id: initial?.kind === 'ssh' ? initial.id : undefined,
                  ...(soloMode && soloHost
                    ? { source_host_id: soloHost.id }
                    : { ref: { host: pickerHost.host, port: pickerHost.port, user: pickerHost.user, auth }, secret: sshInput.secret }),
                  path,
                });
              } catch (error) {
                const key = error instanceof TeamApiError && error.code === 'team_project_ssh_host_key_changed'
                  ? 'files.error.team_project_ssh_host_key_changed' : 'files.error.team_project_ssh_unavailable';
                throw new Error(t(key));
              }
            },
            select: setDir,
          }}
        />
      )}

      {choice === 'svn' && (
        <>
          <Field label={t('resource.host')} hint={t('resource.svnHostHint')} error={problem('host')}>
            <Input
              value={hostId}
              onChange={setHostId}
              {...enterSubmits}
              size="md"
              mono
              ariaLabel={t('resource.host')}
              list="team-project-ssh-hosts"
              error={!!problem('host')}
            />
            <datalist id="team-project-ssh-hosts">
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </datalist>
          </Field>
          <Field label={t('resource.svnUrl')} hint={t('resource.svnUrlHint')} error={problem('svnUrl')}>
              <Input
                value={svnUrl}
                onChange={setSvnUrl}
                {...enterSubmits}
                size="md"
                mono
                placeholder="svn://svn.example.com/usb_phy/trunk"
                ariaLabel={t('resource.svnUrl')}
                error={!!problem('svnUrl')}
              />
            </Field>
        </>
      )}

      <Field label={t('resource.label')}>
        <Input value={label} onChange={setLabel} {...enterSubmits} size="md" ariaLabel={t('resource.label')} maxLength={256} />
      </Field>

      {/* SSH 机器没填完也先说清它怎么用、谁能填 */}
      {choice === 'ssh' && soloMode ? (
        <p className="mt-1 text-12 text-[var(--text-secondary)]">{t('common:teamSoloSsh.projectAccess')}</p>
      ) : (input || choice === 'ssh') && <ModeHint input={input ?? { kind: 'ssh', ref: {} }} />}
      {error && <p className="mt-2 text-sm text-[var(--error-fg)]">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onDone}>
          {cancelLabel ?? t('action.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={!input || busy} loading={busy} onClick={() => void submit()}>
          {submitLabel ?? t('action.save')}
        </Button>
      </div>
    </>
  );
}

/** 这种资源数字员工怎么用（模式由类型决定：共享文件夹共用、Git 并行、SVN 每人一份、SSH 机器大家都能连），对话框底部的一句说明。 */
function ModeHint({ input }: { input: ResourceInput }) {
  const { t } = useTranslation('teamProjects');
  return (
    <p className="mt-1 text-xs text-[var(--text-secondary)]" data-testid="resource-mode-hint">
      {t(`mode.${resourceMode(input)}Hint`)}
    </p>
  );
}

/** 资源的类型名和完整地址：Git 地址+ref、SVN 主机 · 地址、SSH 机器 id（user@host）:常用目录；共享文件夹、待新建的 GitLab 仓库没有地址。 */
export function resourceSummary(res: ResourceInput, t: (key: string) => string): { kind: string; detail: string } {
  const ref = res.ref as Record<string, string>;
  if (res.kind === 'svn') return { kind: t('resource.kind.svn'), detail: `${ref.host_label || ref.host_id} · ${ref.url}` };
  if (res.kind === 'ssh') {
    const id = res.source_host_id || ref.host_id || (ref.user && ref.host ? `${ref.user}@${ref.host}` : ref.host_label || '');
    return { kind: t('resource.kind.ssh'), detail: ref.dir ? `${id}:${ref.dir}` : id };
  }
  if (ref.source === 'git') return { kind: t('resource.kind.git'), detail: ref.ref ? `${ref.git_url} @ ${ref.ref}` : ref.git_url };
  if (ref.source === 'new') return { kind: t('resource.kind.git'), detail: '' };
  return { kind: t('resource.kind.shared'), detail: '' };
}
