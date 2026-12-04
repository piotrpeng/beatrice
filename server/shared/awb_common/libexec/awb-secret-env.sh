# Platform credential names stripped from every operator-facing shell/env entry
# point. Sourced (never executed) by awb-clean-{env,shell,exec}.sh, all four
# files land together under /opt/awb/libexec via one --ro-bind of this dir.
#
# 这份清单是引擎中立的：两个引擎的平台凭证名都在里面,加引擎只改这一处。
# 三个 overlay 各抄一份的话,新增一个引擎的凭证名必然漏掉其中一两个,而失败方式
# 是「operator 的 shell 里能 printenv 出平台凭证」——不报错,只是泄漏。
#
# 只列**凭证**。CODEX_HOME 这类路径变量不在此列:codex 子进程要靠它找配置,
# unset 掉会把能用的功能拆了。
AWB_SECRET_ENV_NAMES="
CLAUDE_CODE_OAUTH_TOKEN
CLAUDE_CODE_OAUTH_SCOPES
CLAUDE_CODE_SUBSCRIPTION_TYPE
CLAUDE_CODE_RATE_LIMIT_TIER
ANTHROPIC_API_KEY
ANTHROPIC_AUTH_TOKEN
OPENAI_API_KEY
XDT_CODEX_API_KEY
AWB_OAUTH_REFRESH_SECRET
AWB_OAUTH_REFRESH_URL
"

awb_strip_secret_env() {
  for awb_secret_name in $AWB_SECRET_ENV_NAMES; do
    unset "$awb_secret_name"
  done
  unset awb_secret_name
}
