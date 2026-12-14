import assert from 'node:assert/strict';
import { get } from 'node:http';
import { test } from 'node:test';

import { loginPerch, refreshPerchToken } from '../src/auth.ts';

const config = {
  ok: true,
  appUrl: 'https://app.perchai.app',
  supabaseUrl: 'https://app.perchai.app/data-edge',
  supabaseAnonKey: 'anon-key',
  providers: ['google', 'github'],
  redirectHost: '127.0.0.1',
  authUrl: 'https://supabase.example',
};

function httpGet(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      response.resume();
      response.on('end', () => resolve());
    }).on('error', reject);
  });
}

test('user signs in with Google and receives Perch credentials', async () => {
  const originalFetch = globalThis.fetch;
  let exchangedBody: Record<string, unknown> = {};
  let authorizeUrl: URL | null = null;
  let tokenUrl = '';

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/perch-terminal/cli-auth/config')) {
      assert.equal(new Headers(init?.headers).get('user-agent'), 'perchai-cli/2.4.150');
      return Response.json(config);
    }
    if (url.includes('/auth/v1/token?grant_type=pkce')) {
      tokenUrl = url;
      assert.equal(new Headers(init?.headers).get('user-agent'), 'perchai-cli/2.4.150');
      exchangedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_at: 2_000_000_000,
        user: { id: 'user-1', email: 'user@example.com' },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const credentials = await loginPerch({
      onAuth: (info) => {
        authorizeUrl = new URL(info.url);
        const redirect = authorizeUrl.searchParams.get('redirect_to');
        assert.ok(redirect);
        const callback = new URL(redirect);
        callback.searchParams.set('code', 'auth-code');
        setTimeout(() => void httpGet(callback.toString()), 10);
      },
      onSelect: async () => 'google',
      onPrompt: async () => '',
      onDeviceCode: () => {},
      signal: new AbortController().signal,
    });

    assert.ok(authorizeUrl);
    assert.equal(authorizeUrl.origin, 'https://supabase.example');
    assert.equal(tokenUrl, 'https://app.perchai.app/data-edge/auth/v1/token?grant_type=pkce');
    assert.equal(authorizeUrl.pathname, '/auth/v1/authorize');
    assert.equal(authorizeUrl.searchParams.get('provider'), 'google');
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 's256');
    assert.ok(authorizeUrl.searchParams.get('code_challenge'));
    assert.equal(authorizeUrl.searchParams.get('apikey'), 'anon-key');
    assert.equal(authorizeUrl.searchParams.get('prompt'), 'select_account');

    assert.equal(exchangedBody['auth_code'], 'auth-code');
    assert.ok(typeof exchangedBody['code_verifier'] === 'string');
    assert.equal(credentials.access, 'access-token');
    assert.equal(credentials.refresh, 'refresh-token');
    assert.equal(credentials.expires, 2_000_000_000 * 1000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('user refreshes expired Perch credentials through Supabase', async () => {
  const originalFetch = globalThis.fetch;
  let refreshBody: Record<string, unknown> = {};
  let refreshUrl = '';

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/perch-terminal/cli-auth/config')) {
      return Response.json(config);
    }
    if (url.includes('/auth/v1/token?grant_type=refresh_token')) {
      refreshUrl = url;
      refreshBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const credentials = await refreshPerchToken(
      { access: 'old-access', refresh: 'old-refresh', expires: 0 },
      new AbortController().signal,
    );
    assert.equal(
      refreshUrl,
      'https://app.perchai.app/data-edge/auth/v1/token?grant_type=refresh_token',
    );
    assert.equal(refreshBody['refresh_token'], 'old-refresh');
    assert.equal(credentials.access, 'new-access');
    assert.equal(credentials.refresh, 'new-refresh');
    assert.ok(credentials.expires > Date.now());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('user sees refresh failure when Perch session has no refresh token', async () => {
  await assert.rejects(
    refreshPerchToken(
      { access: 'old-access', refresh: '', expires: 0 },
      new AbortController().signal,
    ),
    /refresh token/,
  );
});
