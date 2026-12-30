// Fluxo OAuth de ponta a ponta nos Workers que usam shared/oauth.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { signToken } from '../oauth.js';

const WORKERS = ['git', 'wger', 'habitica', 'memoria', 'pushover', 'obsidian'];
const ORIGIN = 'https://mcp.example.test';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const SECRET_ENV = { MCP_SECRET: 'segredo-de-teste' };
const GOOGLE_ENV = { ...SECRET_ENV, GOOGLE_CLIENT_ID: 'cliente', GOOGLE_CLIENT_SECRET: 'x', ALLOWED_EMAIL: 'pessoa@example.test' };

const authorizeQuery = (extra = {}) => new URLSearchParams({
  client_id: 'claude', redirect_uri: CALLBACK, response_type: 'code',
  code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'abc', ...extra,
});

for (const name of WORKERS) {
  const { default: worker } = await import(`../../${name}/worker.js`);
  const call = (env, path, init) => worker.fetch(new Request(ORIGIN + path, init), env);
  const token = (env, body) => call(env, '/token', { method: 'POST', body: new URLSearchParams(body) });
  const ping = (env, access) => call(env, '/mcp', {
    method: 'POST',
    headers: access ? { Authorization: `Bearer ${access}` } : {},
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });

  test(`${name}: MCP_SECRET, tokens e renovação`, async () => {
    const approved = await call(SECRET_ENV, `/authorize?${authorizeQuery({ key: SECRET_ENV.MCP_SECRET })}`);
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get('Location')).searchParams.get('code');
    const grant = { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: VERIFIER };

    const tokens = await (await token(SECRET_ENV, grant)).json();
    assert.equal((await ping(SECRET_ENV, tokens.access_token)).status, 200);
    assert.equal((await ping(SECRET_ENV, tokens.refresh_token)).status, 401);

    const renewed = await token(SECRET_ENV, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    assert.equal(renewed.status, 200);
    const wrong = await token(SECRET_ENV, { grant_type: 'refresh_token', refresh_token: tokens.access_token });
    assert.equal(wrong.status, 400);

    // Ao ligar o Google, os tokens sem e-mail deixam de valer
    assert.equal((await ping(GOOGLE_ENV, tokens.access_token)).status, 401);
  });

  test(`${name}: sem token dá 401 e aponta os metadados`, async () => {
    const response = await ping(SECRET_ENV);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('WWW-Authenticate'), /oauth-protected-resource/);
    assert.equal((await call(SECRET_ENV, '/.well-known/oauth-protected-resource/mcp')).status, 200);
  });

  test(`${name}: recusa retorno estranho e senha pelo Google ligado`, async () => {
    const evil = authorizeQuery({ redirect_uri: 'https://evil.example/cb' });
    assert.equal((await call(SECRET_ENV, `/authorize?${evil}`)).status, 400);

    const response = await call(GOOGLE_ENV, `/authorize?${authorizeQuery({ key: GOOGLE_ENV.MCP_SECRET })}`);
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get('Location')).host, 'accounts.google.com');
  });
}

test('Google: aceita só o e-mail permitido', async (t) => {
  const { default: worker } = await import('../../git/worker.js');
  let email = 'pessoa@example.test';
  t.mock.method(globalThis, 'fetch', async () => {
    const claims = { iss: 'https://accounts.google.com', aud: 'cliente', email, email_verified: true, exp: 4e9 };
    return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y` });
  });

  const login = async () => {
    const start = await worker.fetch(new Request(`${ORIGIN}/authorize?${authorizeQuery()}`), GOOGLE_ENV);
    const state = new URL(start.headers.get('Location')).searchParams.get('state');
    return worker.fetch(new Request(`${ORIGIN}/auth/google/callback?code=g&state=${state}`, {
      headers: { Cookie: `google_state=${state}` },
    }), GOOGLE_ENV);
  };

  const ok = await login();
  assert.equal(ok.status, 302);
  assert.equal(new URL(ok.headers.get('Location')).searchParams.get('state'), 'abc');

  email = 'outra@example.test';
  assert.equal((await login()).status, 403);
});

test('token vencido é recusado', async () => {
  const { default: worker } = await import('../../git/worker.js');
  const expired = await signToken(SECRET_ENV, { typ: 'access_token', iss: ORIGIN }, -1);
  const response = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: 'POST', headers: { Authorization: `Bearer ${expired}` },
  }), SECRET_ENV);
  assert.equal(response.status, 401);
});
