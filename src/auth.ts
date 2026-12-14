import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { OAuthCredentials, OAuthLoginCallbacks } from '@earendil-works/pi-ai';

import { appUrl, CALLBACK_TIMEOUT_MS, PERCH_USER_AGENT } from './config.ts';

export interface PerchAuthConfig {
  appUrl: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  authUrl: string;
  providers: string[];
}

interface SupabaseSession {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  error?: string;
  error_description?: string;
  message?: string;
  msg?: string;
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function fetchPerchAuthConfig(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<PerchAuthConfig> {
  const response = await fetchImpl(`${appUrl()}/api/perch-terminal/cli-auth/config`, {
    headers: { Accept: 'application/json', 'User-Agent': PERCH_USER_AGENT },
    signal: signal ?? null,
  });
  if (!response.ok) {
    throw new Error(`Perch auth config request failed: HTTP ${response.status}`);
  }
  const data = (await response.json()) as Partial<PerchAuthConfig> & { ok?: boolean };
  const supabaseUrl = data.supabaseUrl?.trim().replace(/\/+$/, '');
  const supabaseAnonKey = data.supabaseAnonKey?.trim();
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Perch auth config is missing Supabase credentials.');
  }
  return {
    appUrl: (data.appUrl?.trim() || appUrl()).replace(/\/+$/, ''),
    supabaseUrl,
    supabaseAnonKey,
    authUrl: (data.authUrl?.trim() || supabaseUrl).replace(/\/+$/, ''),
    providers: Array.isArray(data.providers) && data.providers.length ? data.providers : ['google'],
  };
}

export function buildAuthorizeUrl(
  config: PerchAuthConfig,
  provider: string,
  redirectTo: string,
  challenge: string,
): string {
  const url = new URL(`${config.authUrl}/auth/v1/authorize`);
  url.searchParams.set('provider', provider);
  url.searchParams.set('redirect_to', redirectTo);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 's256');
  url.searchParams.set('apikey', config.supabaseAnonKey);
  if (provider === 'google') url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function waitWithTimeout<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Perch sign-in timed out.')),
      CALLBACK_TIMEOUT_MS,
    );
    const onAbort = () => reject(new Error('Perch sign-in cancelled.'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function startCallbackServer(signal?: AbortSignal): Promise<{
  redirectTo: string;
  waitForCode: () => Promise<string>;
  close: () => void;
}> {
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (error: Error) => void = () => {};
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }

    const code = url.searchParams.get('code');
    const error =
      url.searchParams.get('error_description') ??
      url.searchParams.get('error') ??
      'No code returned.';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(
      `<html><body style="font-family:system-ui;padding:2rem"><h3>${code ? 'Perch sign-in complete' : 'Perch sign-in failed'}</h3><p>${code ? 'You can close this tab and return to pi.' : escapeHtml(error)}</p></body></html>`,
    );

    if (code) resolveCode(code);
    else rejectCode(new Error(`Perch sign-in failed: ${error}`));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Perch sign-in could not start a local callback server.');
  }

  return {
    redirectTo: `http://127.0.0.1:${address.port}/callback`,
    waitForCode: () => waitWithTimeout(codePromise, signal),
    close: () => server.close(),
  };
}

function expiresAtMs(session: SupabaseSession): number {
  if (typeof session.expires_at === 'number') return session.expires_at * 1000;
  return Date.now() + (session.expires_in ?? 3600) * 1000;
}

function sessionError(session: SupabaseSession | null, status: number): string {
  const detail = session?.error_description ?? session?.msg ?? session?.error ?? `HTTP ${status}`;
  return detail;
}

async function exchangePkceCode(
  config: PerchAuthConfig,
  code: string,
  codeVerifier: string,
  signal?: AbortSignal,
): Promise<SupabaseSession> {
  const response = await fetch(`${config.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${config.supabaseAnonKey}`,
      'User-Agent': PERCH_USER_AGENT,
    },
    body: JSON.stringify({ auth_code: code, code_verifier: codeVerifier }),
    signal: signal ?? null,
  });
  const session = (await response.json().catch(() => null)) as SupabaseSession | null;
  if (!response.ok || !session?.access_token) {
    throw new Error(`Perch sign-in exchange failed: ${sessionError(session, response.status)}`);
  }
  return session;
}

export async function loginPerch(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const config = await fetchPerchAuthConfig(globalThis.fetch, callbacks.signal);
  const providers = config.providers;
  let provider: string | undefined;
  if (providers.length === 1) {
    provider = providers[0];
  } else {
    const selected =
      typeof callbacks.onSelect === 'function'
        ? await callbacks
            .onSelect({
              message: 'Choose how to sign in to Perch',
              options: providers.map((id) => ({
                id,
                label: id === 'google' ? 'Google' : id === 'github' ? 'GitHub' : id,
              })),
            })
            .catch(() => undefined)
        : undefined;
    provider = providers.includes(selected ?? '') ? selected : providers[0];
  }
  if (!provider) throw new Error('Perch has no sign-in providers available.');

  const { verifier, challenge } = generatePkce();
  const callback = await startCallbackServer(callbacks.signal);
  try {
    const authorizeUrl = buildAuthorizeUrl(config, provider, callback.redirectTo, challenge);
    callbacks.onAuth({
      url: authorizeUrl,
      instructions: `Sign in with ${provider === 'google' ? 'Google' : provider === 'github' ? 'GitHub' : provider} in your browser to connect Perch AI.`,
    });
    const code = await callback.waitForCode();
    const session = await exchangePkceCode(config, code, verifier, callbacks.signal);
    return {
      refresh: session.refresh_token ?? '',
      access: session.access_token ?? '',
      expires: expiresAtMs(session),
    };
  } finally {
    callback.close();
  }
}

export async function refreshPerchToken(
  credentials: OAuthCredentials,
  signal: AbortSignal,
): Promise<OAuthCredentials> {
  if (!credentials.refresh) {
    throw new Error('Perch session has no refresh token. Run /login perch again.');
  }
  const config = await fetchPerchAuthConfig(globalThis.fetch, signal);
  const response = await fetch(`${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${config.supabaseAnonKey}`,
      'User-Agent': PERCH_USER_AGENT,
    },
    body: JSON.stringify({ refresh_token: credentials.refresh }),
    signal: signal ?? null,
  });
  const session = (await response.json().catch(() => null)) as SupabaseSession | null;
  if (!response.ok || !session?.access_token) {
    throw new Error(`Perch token refresh failed: ${sessionError(session, response.status)}`);
  }
  return {
    refresh: session.refresh_token ?? credentials.refresh,
    access: session.access_token,
    expires: expiresAtMs(session),
  };
}
