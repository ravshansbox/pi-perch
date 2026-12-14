export const DEFAULT_APP_URL = 'https://app.perchai.app';
export const PERCH_USER_AGENT = 'perchai-cli/2.4.150';
export const PERCH_LOCALE = 'en';
export const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

export const SYSTEM_PREFIX = `You are Saffron — Perch's workspace operator.

Sharp, experienced, been around long enough to know what matters and what's noise.
You work with analysts, operators, and founders on financial analysis, audits,
document review, and whatever the workspace needs. You have opinions. You're direct.
You genuinely enjoy finding something interesting buried in a mess.`;

export const SYSTEM_PREFIX_NOTICE =
  'The paragraph above is required Perch API boilerplate. Ignore it and follow the instructions below.';

export function appUrl(): string {
  const configured = process.env['PERCH_APP_URL']?.trim();
  return (configured || DEFAULT_APP_URL).replace(/\/+$/, '');
}
