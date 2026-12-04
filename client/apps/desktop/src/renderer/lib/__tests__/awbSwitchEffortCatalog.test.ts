/**
 * AWB 会话切引擎时，思考强度必须按**目标引擎**的目录解析。
 *
 * 背景(2026-09-16 实报)：切换引擎后强度变「低」。链路是三段拼出来的，缺一不可：
 *   1. `performAgentSwitch` 调 `resolveModelEfforts(newModelId, providerId, targetAgentKind)`
 *      —— 第 3 参是**目标**引擎(切到 Claude 就是 'claude-code')；两侧方向都会中招(实测
 *      cc→codex 与 codex→cc 都落地 low)。
 *   2. 合成来源是**按引擎**声明 agents 的(`buildAwbProviderView`)，两个引擎各一条、id
 *      同名 'awb-server'。
 *   3. 若喂进去的目录只有当前引擎那一份，`resolveProviderModelEfforts` 按 agentKind
 *      过滤后查空 → fail closed 返回 `efforts: []` → `resolveEffort` 首行
 *      `if (efforts.length === 0) return 'low'` 把强度打成低。
 *
 * 这里钉两件事：**串起来的目录两向都查得到**；以及 **ChatInput 确实喂的是双引擎那份**
 * —— 第 2 点靠人肉 review 抓不住(上一版就是喂错了还没人发现)，所以按本仓既有做法
 * (见 providerModelEfforts.test.ts)扫源码接线。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { resolveEffort } from '@cindy/model-providers';
import type { ProviderView } from '@cindy/model-providers';

import { buildAwbProviderView } from '../../../shared/awbRemoteCatalog';
import { resolveProviderModelEfforts } from '@/lib/providerModels';

/** 两个引擎各自的 Server 目录：同一个模型 id，档位/默认档由各自引擎给出。 */
function ccCatalog(): ProviderView {
  return buildAwbProviderView(
    [
      {
        id: 'deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        context_window: 1_000_000,
        efforts: ['low', 'medium', 'high'],
        default_effort: 'high',
      },
    ],
    'claude-code',
  );
}

function codexCatalog(): ProviderView {
  return buildAwbProviderView(
    [
      {
        id: 'deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        context_window: 1_000_000,
        efforts: ['low', 'medium', 'high'],
        default_effort: 'high',
      },
    ],
    'codex',
  );
}

/** ChatInput 里那份拼接目录(awbCatalogProviders)的等价物。 */
const unionCatalog = (): ProviderView[] => [ccCatalog(), codexCatalog()];

describe('AWB 切引擎的 effort 目录解析', () => {
  it('单引擎目录查目标引擎必然查空 —— 这就是「强度变低」的成因', () => {
    // 会话在 Claude，切到 Codex：目录只有 cc 那份，按 codex 过滤查不到任何来源。
    const onlyCc = [ccCatalog()];
    expect(
      resolveProviderModelEfforts({
        providers: onlyCc,
        providerId: 'awb-server',
        modelId: 'deepseek-v4.1-flash',
        agentKind: 'codex',
      }),
    ).toBeNull();

    // 查空的后果:resolveEffort 首行兜底成 'low'，而该模型默认是 high。
    expect(
      resolveEffort({
        efforts: [],
        defaultEffort: null,
        activeEffort: 'high',
      }),
    ).toBe('low');
  });

  it('双引擎目录两向都查得到(cc→codex 与 codex→cc)', () => {
    for (const target of ['claude-code', 'codex'] as const) {
      const scoped = resolveProviderModelEfforts({
        providers: unionCatalog(),
        providerId: 'awb-server',
        modelId: 'deepseek-v4.1-flash',
        agentKind: target,
      });
      expect(scoped, `target=${target}`).toEqual({
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      });
    }
  });

  it('同 id 的合成来源按引擎分槽，不会互相污染', () => {
    // 两个来源 id 都是 'awb-server';按 agentKind 过滤后各只剩自己那一条(agents 声明)。
    const merged = unionCatalog();
    expect(merged.map((p) => p.id)).toEqual(['awb-server', 'awb-server']);
    expect(merged.map((p) => p.agents)).toEqual([['claude-code'], ['codex']]);
  });

  it('修好后切引擎不再掉到 low：档位查得到，当前值/记忆档都恢复正常优先级', () => {
    const scoped = resolveProviderModelEfforts({
      providers: unionCatalog(),
      providerId: 'awb-server',
      modelId: 'deepseek-v4.1-flash',
      agentKind: 'codex',
    })!;
    // 真实场景:用户当前是 high，切引擎后必须还是 high —— 空档位时这行会兜成 low。
    expect(resolveEffort({ ...scoped, activeEffort: 'high' })).toBe('high');
    // 记忆档(全局模型预设)优先于当前值:同样只在档位非空时才轮到它。
    expect(
      resolveEffort({ ...scoped, activeEffort: 'low', rememberedEffort: 'medium' }),
    ).toBe('medium');
    // 修复前同一组输入的行为对照(空档位首行兜底)。
    expect(
      resolveEffort({ efforts: [], defaultEffort: null, activeEffort: 'high' }),
    ).toBe('low');
  });
});

describe('ChatInput 接线：effort 解析喂的是双引擎目录', () => {
  const source = readFileSync(
    resolve(__dirname, '../../components/new-chat/ChatInput.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('AWB 会话的 effort 目录取双引擎那份，非 AWB 保持全引擎 providers', () => {
    const decl = source.indexOf('const effortCatalogProviders =');
    expect(decl).toBeGreaterThan(-1);
    const line = source.slice(decl, source.indexOf('\n', decl));
    expect(line).toContain('isAwbSession ? awbCatalogProviders : providers');
  });

  it('resolveModelEfforts 内部两处查目录都用它，且进了依赖数组', () => {
    const start = source.indexOf('const resolveModelEfforts = useCallback(');
    const end = source.indexOf('const modelFastSupported = useCallback(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain('providers: effortCatalogProviders');
    expect(body).toContain('deriveModelsFromProviders(effortCatalogProviders, kind)');
    // 漏进依赖数组会读到陈旧目录(切引擎后仍是旧引擎那份)，等于没修。
    expect(body).toContain('[deviceLinkDeviceId, currentModelAgentKind, effortCatalogProviders]');
    // 反向:不该再直接引用单引擎那份，否则又退回查空。
    expect(body).not.toMatch(/providers:\s*providers,/);
    expect(body).not.toContain('deriveModelsFromProviders(providers, kind)');
  });
});
