/**
 * Remove credentials and credential-like values from user-visible or persisted
 * error text while keeping the surrounding diagnostic context.
 */
// Modified by the Kwork project.
export function redactSensitiveText(input: string): string {
  if (!input) return input;

  // Authorization values may use non-Bearer schemes (for example
  // `Basic <base64>`). Scan these fields directly so an attacker cannot make
  // a regex retry an unbounded value match at many `authorization(` offsets.
  let output = redactCredentialHeaderFields(input);

  // `token` is intentionally conservative here: error payloads frequently
  // carry credentials under this generic name. This may redact non-secret
  // cursors, but avoids leaking an unknown token-shaped credential. `key` is
  // included for opaque custom-provider keys and OAuth client secrets that do
  // not use a known prefix.
  output = output.replace(
    /((?:["']?)key(?:["']?)\s*(?:\([^)\r\n]{0,256}\)\s*)?(?:=|:)\s*)(?:sk|pk|rk)-[A-Za-z0-9][A-Za-z0-9._-]{6,}\b/gi,
    '$1[REDACTED_KEY]',
  );
  output = output.replace(
    /((?:["']?)(?:x-api-key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|proxy[-_ ]?token|client[-_ ]?secret|received\s+api\s+key|key\s+hash|key|secret|password|passwd|token)(?:["']?)\s*(?:\([^)\r\n]{0,256}\)\s*)?(?:=|:)\s*)(?!\[REDACTED(?:_KEY)?\])(?:"[^"]*"|'[^']*'|<[^>]*>|Bearer\s+[A-Za-z0-9._~+/=-]+|[^\s,;}\]]+)/gi,
    '$1[REDACTED]',
  );
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  output = output.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9][A-Za-z0-9._-]{6,}\b/g, '[REDACTED_KEY]');
  output = output.replace(/(https?:\/\/)[^/\s?@"#]+@/gi, '$1[REDACTED]@');
  output = output.replace(
    /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|(?:x-amz-|x-goog-)?signature|sig)=)[^&#\s"']+/gi,
    '$1[REDACTED]',
  );
  // Gateway principals (`aigw:...`) are stable per-user identifiers; quota and
  // routing errors embed them verbatim. Strip the whole value so persisted or
  // displayed errors cannot leak an internal user id. The negative lookahead
  // keeps this idempotent: without it a second pass matches `aigw:[REDACTED`
  // (`]` is in the excluded set) and grows the placeholder to `[REDACTED]]`.
  output = output.replace(/\baigw:(?!\[REDACTED\])[^\s"'`,;)\]}]+/gi, 'aigw:[REDACTED]');
  return output;
}

/** Recursively redact credential fields and string leaves without changing diagnostic structure. */
export function redactSensitiveTextDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactSensitiveTextDeep(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        /^(?:authorization|proxy[-_]?authorization|www[-_]?authenticate|set[-_]?cookie|cookie|x[-_]?api[-_]?key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|proxy[-_ ]?token|client[-_ ]?secret|key|secret|password|passwd|token)$/i.test(key)
          ? '[REDACTED]'
          : redactSensitiveTextDeep(item),
      ]),
    );
  }
  return value;
}

export interface NonSecretErrorSignals {
  errorStatus?: 401 | 429 | 529;
  usageLimit: boolean;
}

const DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS = [
  // #8705: LiteLLM may retain only the structured error type in the message.
  /\binsufficient_balance_error\b/i,
  /\binsufficient[-_ ]?quota\b/i,
  /\binsufficient.{0,12}\b(?:balance|credit|funds)\b/i,
  /\bquota\b.{0,24}\b(?:exhausted|exceeded)\b/i,
  /\b(?:exhausted|exceeded)\b.{0,24}\bquota\b/i,
  /\busage\s+limit\b/i,
  /\b(?:exceeded[-_]?budget|budget[-_]?exceeded)\b/i,
  /\b(?:account|session|usage)\s+budget\b.{0,16}\b(?:exhausted|exceeded)\b/i,
  /\b(?:exhausted|exceeded)\b.{0,16}\b(?:account|session|usage)\s+budget\b/i,
  // ChatGPT workspace member spend cap (Codex): "You hit your spend cap set by the
  // owner of your workspace". The owner must raise it; waiting does not help.
  /\bspend(?:ing)?[-_ ]?cap\b/i,
  /余额不足|欠费/i,
];

/**
 * Match only explicit account/quota/budget exhaustion text whose recovery
 * requires more capacity or a reset. Unlike `usageLimit` below, this strict
 * signal deliberately excludes transient rate limiting (`429`, `Too Many
 * Requests`, `rate limit`) and retry-budget exhaustion.
 */
export function isAccountUsageLimitReachedText(input: string): boolean {
  if (/\binsufficient|budget|\bspend(?:ing)?[-_ ]?cap\b|\bbilling|余额不足|欠费/i.test(input)) return false;
  return /\byou(?:(?:'|’)ve|\s+have)\s+hit\s+your\s+(?:(?:claude session|session|chatgpt usage|usage|daily|weekly|monthly|\d+-hour)\s+)?limit\b/i.test(input) ||
    /\busage[\s_-]?limit[\s_-]?(?:reached|exceeded)\b/i.test(input);
}

export function matchesDeterministicUsageExhaustionText(input: string): boolean {
  return DETERMINISTIC_USAGE_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(input));
}

/** Claude can report the quota window only in its user-facing message. */
export function isClaudeUsageLimitMessage(text: string): boolean {
  return /\byou(?:'|’)ve\s+hit\s+your\s+(?:(?:session|weekly|5[- ]hour)\s+)?limit\b/i.test(text);
}

/**
 * Preserve explicit, non-secret routing signals before the surrounding error
 * text is redacted. Requiring a field/phrase boundary avoids interpreting
 * status-like fragments inside opaque credentials such as `tok-401-x`.
 */
export function extractNonSecretErrorSignals(input: string): NonSecretErrorSignals {
  const statusMatch =
    /(?:^|[\s,{;])["']?(?:status(?:[-_ ]?code)?|http(?:[-_ ]?status)?|code)["']?\s*(?:[:=]\s*)?["']?(401|429|529)["']?(?=$|[\s,;:}\]])/i.exec(
      input,
    ) ?? /\brequest\s+rejected\s*\(\s*(401|429|529)\s*\)/i.exec(input);
  const usageLimit =
    /(?:^|[\s,{;])(?:rate\s+limit(?:ed|s|ing)?|usage\s+limit(?:ed|s|ing)?|too\s+many\s+requests|quota(?:["']?\s*[:=]\s*["']?|\s+)(?:exhausted|exceeded)|(?:["']?(?:code|type|error|message)["']?\s*[:=]\s*["']?)?(?:rate_limit_exceeded|insufficient_quota|exceeded[-_ ]?budget|budget[-_ ]?exceeded))\b/i.test(
      input,
    );

  return {
    ...(statusMatch ? { errorStatus: Number(statusMatch[1]) as 401 | 429 | 529 } : {}),
    usageLimit,
  };
}

function redactCredentialHeaderFields(input: string): string {
  return redactHeaderFields(
    redactHeaderFields(input, ['www-authenticate', 'authorization', 'proxy-authorization'], true),
    ['set-cookie', 'cookie'],
    false,
  );
}

function redactHeaderFields(
  input: string,
  names: readonly string[],
  stopAtSemicolon: boolean,
): string {
  let output = '';
  let copyFrom = 0;
  let cursor = 0;

  while (cursor < input.length) {
    const valueStart = matchHeaderField(input, cursor, names);
    if (valueStart === null) {
      cursor += 1;
      continue;
    }

    let boundary = valueStart;
    while (
      boundary < input.length &&
      (!stopAtSemicolon || input[boundary] !== ';') &&
      input[boundary] !== '\r' &&
      input[boundary] !== '\n'
    ) {
      boundary += 1;
    }
    output += input.slice(copyFrom, valueStart);
    output += '[REDACTED]';
    copyFrom = boundary;
    cursor = boundary;
  }

  return copyFrom === 0 ? input : output + input.slice(copyFrom);
}

function matchHeaderField(
  input: string,
  start: number,
  names: readonly string[],
): number | null {
  const quote = input[start];
  const quoted = quote === '"' || quote === "'";
  const nameStart = quoted ? start + 1 : start;
  const maxNameLength = names.reduce((max, candidate) => Math.max(max, candidate.length), 0);
  const lower = input.slice(nameStart, nameStart + maxNameLength).toLowerCase();
  const name = names.find((candidate) => lower.startsWith(candidate)) ?? null;
  if (!name) return null;

  let cursor = nameStart + name.length;
  if (quoted) {
    if (input[cursor] !== quote) return null;
    cursor += 1;
  }
  while (/\s/.test(input[cursor] ?? '')) cursor += 1;

  if (input[cursor] === '(') {
    let closing = -1;
    for (let offset = 1; offset <= 256 && cursor + offset < input.length; offset += 1) {
      if (input[cursor + offset] === ')') {
        closing = cursor + offset;
        break;
      }
    }
    if (closing < 0) return null;
    cursor = closing + 1;
    while (/\s/.test(input[cursor] ?? '')) cursor += 1;
  }

  if (input[cursor] !== '=' && input[cursor] !== ':') return null;
  cursor += 1;
  while (/\s/.test(input[cursor] ?? '')) cursor += 1;
  return cursor;
}

const AGENT_CHAT_ERROR_CODES: ReadonlySet<string> = new Set([
  'SSH_HARNESS_SWITCH_UNSUPPORTED',
  'MODEL_SELECTION_UNAVAILABLE',
  'HARNESS_SWITCH_NOT_READY',
  'DEVICE_LINK_CONTROL_DISABLED',
  'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
  'AUTO_REVIEW_UNAVAILABLE',
  'AUTO_REVIEW_NO_AVAILABLE_MODEL',
  'AUTO_REVIEW_CONFIRM_UNDELIVERED',
  'MCP_APPROVAL_AUTO_BLOCKED',
  'MCP_APPROVAL_CONFIRMATION_TIMEOUT',
  'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
]);

const MCP_REVIEW_BLOCK_PREFIX = 'Automatic approval review blocked this tool call. No user rejection was received. ';
const MCP_REVIEW_BLOCK_REASON_CODES = new Map([
  ['File-write review needs a concrete destination path.', 'MISSING_EVIDENCE'],
  ['Command review needs concrete command text.', 'MISSING_EVIDENCE'],
  ['Network review needs a concrete destination or query.', 'MISSING_EVIDENCE'],
  ['Unknown actions cannot be reviewed without concrete action details.', 'MISSING_EVIDENCE'],
  ['File-change review needs concrete paths.', 'MISSING_EVIDENCE'],
  ['User instructions changed; retry against the current request.', 'AUTHORIZATION_CHANGED'],
  ['User instructions changed; retry against the latest authorization.', 'AUTHORIZATION_CHANGED'],
  ['Current user instructions are not synchronized with task history; automatic authorization is blocked.', 'AUTHORIZATION_CHANGED'],
  ['Directory permissions changed; retry with the current scope.', 'AUTHORIZATION_CHANGED'],
  ['Delegated authorization changed; retry against the current scope.', 'AUTHORIZATION_CHANGED'],
  ['Plugin or task Auto authorization is no longer active.', 'AUTHORIZATION_CHANGED'],
  ['No user request authorizes this action; only reads may run without one.', 'NO_AUTHORIZATION'],
  ['Team plan exceeds the supported size; automatic authorization is blocked.', 'PLAN_NOT_CURRENT'],
  ['Coordinator does not match its registered route.', 'PLAN_NOT_CURRENT'],
  ['Worker does not match the active registered plan.', 'PLAN_NOT_CURRENT'],
  ['Task working directory changed.', 'AUTHORIZATION_CHANGED'],
  ['Host-registered delegated task scope is missing or invalid.', 'NO_AUTHORIZATION'],
]);

/** Parse the runtime envelope, including Electron and device-link IPC wrappers.
 * A parsed code is only a translation candidate: unknown REMOTE codes must not
 * promote their upstream fallback text into localized user-facing guidance.
 */
export function parseAgentErrorCode(message: string): { code: string; fallback: string } | null {
  // Host send failures wrap the original startup error in a stable
  // `LAZY_CREATE_FAILED:` envelope. Keep accepting that wrapper here so the
  // renderer can still select the actionable remote-provider guidance instead
  // of collapsing the whole failure to the generic "reply failed" card.
  const match = /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:LAZY_CREATE_FAILED:\s*)?\[([A-Z0-9_]+)\]\s*([\s\S]*)$/.exec(message);
  if (!match || (!/^REMOTE_[A-Z_]+$/.test(match[1]) && !AGENT_CHAT_ERROR_CODES.has(match[1]))) {
    return null;
  }
  let code = match[1];
  if (code === 'MCP_APPROVAL_AUTO_BLOCKED' && match[2].startsWith(MCP_REVIEW_BLOCK_PREFIX)) {
    const alias = MCP_REVIEW_BLOCK_REASON_CODES.get(match[2].slice(MCP_REVIEW_BLOCK_PREFIX.length).trim());
    if (alias) code = `${code}_${alias}`;
  }
  return { code, fallback: match[2] || message };
}

/**
 * AWB Server 额度闸拒发的信封标记，与 Server `awb_common/quota/token.py` 的
 * `QUOTA_EXCEEDED_CODE`、`maker-cc-manager` 的 `QUOTA_EXCEEDED_ERROR_CODE` 逐字相同。
 * 标记后面是 Server 给用户看的完整中文提示（含重置时间）。
 */
const QUOTA_REJECTION_ENVELOPE = '[QUOTA_EXCEEDED] ';

/** 额度拒发 → Server 给用户看的提示（外层不管包了几层内部码都剥掉）；不是 → null。 */
export function parseQuotaRejection(message: string): string | null {
  const index = message.indexOf(QUOTA_REJECTION_ENVELOPE);
  if (index < 0) return null;
  return message.slice(index + QUOTA_REJECTION_ENVELOPE.length).trim() || null;
}

/** 额度拒发统一成 `[QUOTA_EXCEEDED] 提示` 的信封往界面传，界面据此直接显示提示；不是 → null。 */
export function normalizeQuotaRejection(message: string): string | null {
  const hint = parseQuotaRejection(message);
  return hint ? QUOTA_REJECTION_ENVELOPE + hint : null;
}

/** Resending unchanged content cannot fix these explicit configuration failures. */
export function requiresAgentErrorConfigurationChange(message: string): boolean {
  const code = parseAgentErrorCode(message)?.code;
  return code === 'REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED'
    || code === 'REMOTE_COMPAT_MODE_UNSUPPORTED'
    || code === 'REMOTE_LOCAL_ONLY_PROVIDER'
    || code === 'DEVICE_LINK_CONTROL_DISABLED'
    || readProviderAccountAccessDenial(message) !== null;
}

export const ACCOUNT_ACCESS_DENIED_REASON = 'account_access_denied';

const ACCOUNT_ACCESS_DENIED_CODE = 'ACCOUNT_SHARING_ACCESS_DENIED';
const PROVIDER_MESSAGE_FIELDS = ['user_message', 'detail', 'message', 'error'] as const;
const MAX_PROVIDER_ERROR_CHARS = 8192;
const MAX_PROVIDER_EXPLANATION_CHARS = 1500;
const ERROR_ENVELOPE_PREFIX =
  /^(?:(?:Azure )?OpenAI API error \(\d{3}\):|API Error\s*:?\s*\d{3}\s*:?|(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|unexpected\s+status(?:\s+code)?|last\s+status(?:\s+code)?)\s*:?\s*\d{3}(?:\s+[\w -]+)?\s*:?|\d{3}:|[\w.]*(?:Error|Exception)\s*(?:-|:))$/i;

function providerErrorRecords(value: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 8) return [];
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_CHARS) return [];
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    const prefix = value.slice(0, start).trim();
    if (prefix && !ERROR_ENVELOPE_PREFIX.test(prefix)) return [];
    try {
      return providerErrorRecords(JSON.parse(value.slice(start, end + 1)), depth + 1);
    } catch {
      return [];
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  return [
    ...providerErrorRecords(record.error, depth + 1),
    ...providerErrorRecords(record.message, depth + 1),
    record,
  ];
}

function providerGuidanceFromRecord(record: Record<string, unknown>): string | null {
  for (const field of PROVIDER_MESSAGE_FIELDS) {
    const value = record[field];
    if (typeof value !== 'string' || value.length > MAX_PROVIDER_EXPLANATION_CHARS) continue;
    const text = value.trim();
    if (!text || /^[\[{]/.test(text) || /\b(?:HTTP\s*\d{3}|litellm\.[\w.]+Error)\b/i.test(text)
        || /^\w*(?:Error|Exception)\s*[-:]|\n\s+at\s+\S/m.test(text)
        || /^[A-Za-z0-9_.:-]+$/.test(text)) continue;
    return redactSensitiveText(text);
  }
  return null;
}

/** Only explicitly structured provider guidance may be shown outside error details. */
export function readProviderErrorExplanation(message: string): string | null {
  for (const record of providerErrorRecords(message)) {
    const guidance = providerGuidanceFromRecord(record);
    if (guidance !== null) return guidance;
  }
  return null;
}

/** Return a bounded, credential-free envelope only for an explicit account denial. */
export function readProviderAccountAccessDenial(message: string): string | null {
  const denial = providerErrorRecords(message).find((record) => record.code === ACCOUNT_ACCESS_DENIED_CODE);
  if (!denial) return null;
  return JSON.stringify({
    error: {
      code: ACCOUNT_ACCESS_DENIED_CODE,
      message: providerGuidanceFromRecord(denial) ?? undefined,
    },
  });
}
