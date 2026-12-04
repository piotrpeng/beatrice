// =============================================================================
// package-lib.mjs — 桌面端打包(package-desktop.mjs)的纯逻辑层
//
// 只放无副作用、可被 node --test 直接覆盖的函数:参数解析、版本解析、
// 产物目录/文件命名、build-info 组装。所有 IO(forge / 签名 / 拷贝 / 网络)
// 留在 package-desktop.mjs 编排层。
// =============================================================================
// Modified by the Kwork project.

/** 版本无关打包写入 package.json / APP_VERSION 的占位版本。
 *  必须保持纯数字段(NSIS / rcedit 的 PE FileVersion 只接受数字),且与
 *  CDN manifest 的「无有效版本」哨兵 '0.0.0' 同值——updateService 据此
 *  (isVersionlessAppVersion)禁用热更新,开源社区拉仓打的包不会被线上
 *  manifest 拉去自更。 */
export const VERSIONLESS_VERSION = '0.0.0';

/** 打包目标跟随宿主:Windows/Linux x64 或 Apple Silicon macOS。 */
export const TARGET_PLATFORM = process.platform;
export const TARGET_ARCH = TARGET_PLATFORM === 'darwin' ? 'arm64' : 'x64';
export const TARGET_PLATFORM_KEY = `${TARGET_PLATFORM}-${TARGET_ARCH}`;

export const SUPPORTED_REGIONS = Object.freeze(['cn', 'global', 'dev']);
const VERSION_BUMP_KINDS = Object.freeze(['major', 'minor', 'patch']);

/** x.y.z 显式版本(不接受前缀 v / 预发布后缀——发布版本号是 CDN 比较键,保持纯净)。 */
export function isExplicitVersion(value) {
  return /^\d+\.\d+\.\d+$/.test(value);
}

/**
 * 解析 package-desktop.mjs 的命令行参数。非法输入直接 throw(编排层统一打印)。
 * 目标平台/架构跟随宿主,传别的直接在参数层拒绝——这里放行
 * 只会把失败推迟到 forge 的原生模块 rebuild 或 smoke 启动,烧掉整个 package 阶段。
 * 返回的 archs 只含当前打包目标。
 * @param {string[]} argv  process.argv.slice(2)
 */
export function parsePackageArgs(argv) {
  const out = {
    platform: TARGET_PLATFORM,
    archs: [TARGET_ARCH],
    region: 'global',
    versionSpec: null,
    skipSmoke: false,
    allowUnsigned: false,
    noSign: false,
    purpose: 'test',
  };
  let regionSpecified = false;
  const takeValue = (flag, i) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} 需要一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      // 包管理器会把 `release:package -- --region cn` 里的 `--` 原样透传给脚本
      // (bun 对 run-script 参数不做剥离),裸 `--` 按分隔符跳过。
      case '--': break;
      case '--platform': {
        const value = takeValue(a, i);
        i++;
        if (value !== TARGET_PLATFORM) {
          throw new Error(`桌面端只支持 ${TARGET_PLATFORM}(收到 ${value});不支持交叉打包`);
        }
        break;
      }
      case '--arch': {
        const value = takeValue(a, i);
        i++;
        if (value !== TARGET_ARCH) {
          throw new Error(`桌面端只支持 ${TARGET_ARCH}(收到 ${value})`);
        }
        break;
      }
      case '--region':
        if (regionSpecified) throw new Error('--region 只能传一次');
        regionSpecified = true;
        out.region = takeValue(a, i);
        i++;
        break;
      case '--purpose':
        out.purpose = takeValue(a, i++);
        if (!['test', 'release'].includes(out.purpose)) throw new Error('无效的打包用途');
        break;
      case '--version': out.versionSpec = takeValue(a, i); i++; break;
      case '--skip-smoke': out.skipSmoke = true; break;
      case '--allow-unsigned': out.allowUnsigned = true; break;
      // 主动跳过签名(即使签名配置在手)。外部签名命令依赖发布方自己的构建
      // 环境,不具备该环境的机器打版本无关包时用它;与 --allow-unsigned
      // (放行"缺配置")语义互补。
      case '--no-sign': out.noSign = true; out.allowUnsigned = true; break;
      default:
        throw new Error(`未知参数: ${a}(支持 --platform/--arch/--region/--version/--skip-smoke/--allow-unsigned/--no-sign)`);
    }
  }

  if (out.purpose === 'release' && (!out.versionSpec || out.skipSmoke)) throw new Error('正式包必须指定版本并完成验证');
  if (!SUPPORTED_REGIONS.includes(out.region)) {
    throw new Error(`不支持的 region: ${out.region}(可选 ${SUPPORTED_REGIONS.join('/')})`);
  }
  if (out.versionSpec !== null && !regionSpecified) {
    throw new Error('版本化打包必须显式传 --region cn、global 或 dev');
  }
  if (
    out.versionSpec !== null &&
    !VERSION_BUMP_KINDS.includes(out.versionSpec) &&
    !isExplicitVersion(out.versionSpec)
  ) {
    throw new Error(`非法 --version: ${out.versionSpec}(可选 x.y.z / major / minor / patch)`);
  }
  return out;
}

/** major/minor/patch bump。baseline 必须是合法 x.y.z。 */
export function bumpVersion(baseline, kind) {
  if (!isExplicitVersion(baseline)) {
    throw new Error(`CDN 基线版本非法: ${baseline}`);
  }
  const [major, minor, patch] = baseline.split('.').map(Number);
  switch (kind) {
    case 'major': return `${major + 1}.0.0`;
    case 'minor': return `${major}.${minor + 1}.0`;
    case 'patch': return `${major}.${minor}.${patch + 1}`;
    default: throw new Error(`未知 bump 类型: ${kind}`);
  }
}

/**
 * 解析最终打包版本。
 * - null → 版本无关(占位 0.0.0,包不参与热更新);
 * - x.y.z → 原样;
 * - major/minor/patch → 调 fetchBaseline()(只读拉 CDN 当前版本)后 bump。
 *   只有 bump 关键字才联网——这是打包阶段仅存的 CDN 依赖。
 * @param {string|null} versionSpec
 * @param {() => Promise<string>} fetchBaseline
 * @returns {Promise<{ version: string, versionless: boolean }>}
 */
export async function resolvePackageVersion(versionSpec, fetchBaseline) {
  if (versionSpec === null) {
    return { version: VERSIONLESS_VERSION, versionless: true };
  }
  if (isExplicitVersion(versionSpec)) {
    if (versionSpec === VERSIONLESS_VERSION) {
      throw new Error(`--version ${VERSIONLESS_VERSION} 是版本无关占位符,不能作为发布版本;要打版本无关包直接省略 --version`);
    }
    return { version: versionSpec, versionless: false };
  }
  const baseline = await fetchBaseline();
  if (!baseline || baseline === VERSIONLESS_VERSION) {
    throw new Error(`CDN manifest 没有有效基线版本(got "${baseline}"),无法 ${versionSpec} bump;请显式传 --version x.y.z`);
  }
  return { version: bumpVersion(baseline, versionSpec), versionless: false };
}

/**
 * 产物目录(相对仓库根 release/):<version|unversioned>/client/<platformKey>。
 * 与服务端离线包共用同一棵 release/<版本>/ 树(服务端在 release/<版本>/server/)。
 */
export function artifactRelDir({ version, versionless, platformKey }) {
  const versionSeg = versionless ? 'unversioned' : version;
  return [versionSeg, 'client', platformKey].join('/');
}

/**
 * 新渠道产物文件基名(老 release 脚本的 xdt-maker-* 命名不动,新产物统一
 * kwork-*,与用户看到的产品名一致)。两区同名(owner 决策):发布渠道靠不同
 * OSS bucket 区分,文件名不叠区域前缀。
 *
 * 只是磁盘文件名:管理端上传只校验 .zip 后缀与字符集,热更包按整目录解压覆盖,
 * 都不按文件名判定身份,所以改名不影响已发布版本。
 */
export function artifactBaseName({ version, versionless }) {
  return `kwork-${versionless ? 'unversioned' : version}`;
}

/**
 * 组装 build-info.json 内容(发布侧未来只读它决定上传什么)。
 * 所有字段由编排层收集后传入,本函数保持纯组装。
 * @param {{
 *   version: string, versionless: boolean, region: string,
 *   platform: string, arch: string, commitSha: string, electronVersion: string,
 *   schemaVersionMax: number, migrationFiles: string[],
 *   files: Array<{ role: string, name: string, sha256: string, size: number }>,
 *   signing: Record<string, unknown>,
 * }} ctx
 */
export function buildBuildInfo(ctx) {
  return {
    // v2 移除无运行语义的 package channel；发布通道只属于 publish 阶段。
    schemaVersion: 2,
    product: 'kwork-desktop',
    // 版本无关包 version 记 null,占位符不冒充真实版本。
    version: ctx.versionless ? null : ctx.version,
    versionless: ctx.versionless,
    region: ctx.region,
    platform: ctx.platform,
    arch: ctx.arch,
    platformKey: `${ctx.platform}-${ctx.arch}`,
    commitSha: ctx.commitSha,
    buildTime: new Date().toISOString(),
    nodeVersion: process.version,
    electronVersion: ctx.electronVersion,
    schemaVersionMax: ctx.schemaVersionMax,
    migrationFiles: ctx.migrationFiles,
    files: ctx.files,
    signing: ctx.signing,
  };
}
