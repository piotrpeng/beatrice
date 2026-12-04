export class InvalidAwbControlPlaneUrlError extends Error {
  readonly code = 'invalid_control_plane_url';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidAwbControlPlaneUrlError';
  }
}

export function bakedInAwbControlPlaneUrl(): string {
  return (process.env.AWB_CONTROL_PLANE_URL ?? '').replace(/\/+$/, '');
}

export function normalizeAwbControlPlaneUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new InvalidAwbControlPlaneUrlError('服务器地址必填');
  }
  let trimmed = raw.trim();
  if (!trimmed) {
    throw new InvalidAwbControlPlaneUrlError('服务器地址必填');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidAwbControlPlaneUrlError('服务器地址无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidAwbControlPlaneUrlError('服务器地址必须是 HTTP 或 HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new InvalidAwbControlPlaneUrlError('服务器地址不能包含用户名或密码');
  }
  if (parsed.search || parsed.hash) {
    throw new InvalidAwbControlPlaneUrlError('服务器地址无效');
  }

  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path === '/' ? '' : path}`;
}

export function tryNormalizeAwbControlPlaneUrl(raw: unknown): string | null {
  try {
    return normalizeAwbControlPlaneUrl(raw);
  } catch {
    return null;
  }
}
