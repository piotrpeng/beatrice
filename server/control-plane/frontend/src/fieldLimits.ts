// 管理端表单的字段上限和格式，和后端 awb_cp 的校验一致；后端改了这里要跟着改。
// 长度上限用在 input 的 maxLength 上；格式（正则）在提交前判断，不合规时禁用提交并给提示。

export const LIMITS = {
  /** 账号名（仅新建账号时用） */
  username: 64,
  displayName: 256,
  nodeName: 128,
  nodePublicUrl: 2048,
  modelId: 128,
  modelDisplayName: 128,
  workspaceName: 128,
  releaseTopicTitle: 1000,
  releaseTopicText: 4000,
  releaseIntro: 2000,
  /** 每个贡献者的名字 */
  releaseContributor: 64,
  ldapLabel: 100,
  ldapHost: 255,
  ldapDn: 1024,
  ldapAttr: 64,
  ldapFilter: 2048,
  cleanupRuleName: 100,
} as const;

export const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
/** 严格 SemVer 2.0，与 awb_cp/client_release.py 的 SEMVER_RE 相同 */
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
