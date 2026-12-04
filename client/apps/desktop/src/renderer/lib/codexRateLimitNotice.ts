import type { TFunction } from 'i18next';

export function codexRateLimitNotice(reason: string | null | undefined, message: string | null | undefined, t: TFunction): string | null {
  if (reason !== 'codex_rate_limit_retry' || !message) return null;
  const seconds = Number(message);
  return Number.isSafeInteger(seconds) && seconds > 0
    ? t('chat.errorBanner.codexRateLimitWait', { ns: 'common', minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
    : t('chat.errorBanner.codexRateLimitRetry', { ns: 'common' });
}
