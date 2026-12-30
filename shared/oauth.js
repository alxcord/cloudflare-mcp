/**
 * OAuth 2.1 + PKCE dos MCPs, sem banco de dados.
 *
 * O Worker é o servidor OAuth que o Claude enxerga. Quem a pessoa é, ele confirma de um destes jeitos:
 *   1. Conta Google (quando os secrets GOOGLE_* e ALLOWED_EMAIL existem);
 *   2. MCP_SECRET digitado na tela de aprovação (enquanto o Google não estiver configurado).
 *
 * Secrets:
 *   MCP_SECRET            assina os tokens. Trocar o valor derruba todos os acessos.
 *   GOOGLE_CLIENT_ID      cliente OAuth do tipo "aplicativo da Web"
 *   GOOGLE_CLIENT_SECRET
 *   ALLOWED_EMAIL         único e-mail do Google aceito
 *
 * Retorno a cadastrar no Google: https://<worker>.<seu-dominio>/auth/google/callback
 *
 * O access token vale 1 hora. O Claude o renova sozinho com o refresh token, que vale
 * 90 dias a partir da última renovação.
 */

const STATE_TTL = 10 * 60;
const CODE_TTL = 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;

// Retornos oficiais do Claude. O localhost (Claude Code) é conferido à parte.
const CLAUDE_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const GOOGLE_SECRETS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ALLOWED_EMAIL'];

const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const plain = (text, status) =>
  new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// ---------- base64url, hash e JWT HS256 ----------

const bytes = (text) => new TextEncoder().encode(text);
const base64url = (data) =>
  btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const decodeJson = (part) => JSON.parse(new TextDecoder().decode(fromBase64url(part)));
const sha256 = (text) => crypto.subtle.digest('SHA-256', bytes(text));

// Compara pelo hash, para o tempo de resposta não revelar o segredo
async function sameText(a, b) {
  const [ha, hb] = (await Promise.all([sha256(a), sha256(b)])).map((h) => new Uint8Array(h));
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

const hmacKey = (secret) =>
  crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export async function signToken(env, payload, seconds) {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  const body = [{ alg: 'HS256', typ: 'JWT' }, { ...payload, exp }]
    .map((part) => base64url(bytes(JSON.stringify(part))))
    .join('.');
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(env.MCP_SECRET), bytes(body));
  return `${body}.${base64url(signature)}`;
}

// Devolve os dados do token, ou null se assinatura, tipo, emissor ou validade não conferem
async function readToken(env, token, typ, issuer) {
  const [header, payload, signature, extra] = String(token || '').split('.');
  if (!signature || extra !== undefined || !env.MCP_SECRET) return null;
  try {
    const key = await hmacKey(env.MCP_SECRET);
    const valid = await crypto.subtle.verify('HMAC', key, fromBase64url(signature), bytes(`${header}.${payload}`));
    if (!valid) return null;
    const data = decodeJson(payload);
    return data.typ === typ && data.iss === issuer && data.exp > Date.now() / 1000 ? data : null;
  } catch {
    return null;
  }
}

// ---------- Regras de acesso ----------

const useGoogle = (env) => GOOGLE_SECRETS.every((name) => env[name]);

// Com o Google ligado, só vale token do e-mail permitido (inclusive depois de trocar o e-mail)
const stillAllowed = (env, data) =>
  !useGoogle(env) || String(data.email || '').toLowerCase() === env.ALLOWED_EMAIL.trim().toLowerCase();

// Sem essa restrição, um link malicioso receberia o código de acesso
export function isAllowedRedirect(uri) {
  if (CLAUDE_CALLBACKS.includes(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname) &&
      !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

/** Devolve null se o /mcp pode seguir, ou a resposta 401. */
export async function requireAccess(request, env) {
  const url = new URL(request.url);
  const token = (request.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/i)?.[1];
  const data = await readToken(env, token, 'access_token', url.origin);
  if (data && stillAllowed(env, data)) return null;
  return json({ error: 'invalid_token' }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
  });
}

// ---------- Rotas ----------

/** Atende as rotas do OAuth. Devolve null para qualquer outra rota. */
export async function handleOAuth(request, env, name) {
  const url = new URL(request.url);
  const origin = url.origin;
  const route = `${request.method} ${url.pathname}`;

  if (route.startsWith('GET /.well-known/oauth-protected-resource')) {
    return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
  }
  if (route.startsWith('GET /.well-known/oauth-authorization-server')) {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  }

  const routes = {
    'POST /register': () => register(request),
    'GET /authorize': () => authorize(env, url, name),
    'GET /auth/google/callback': () => googleCallback(request, env, url),
    'POST /token': () => issueFromGrant(request, env, origin),
  };
  if (!routes[route]) return null;
  if (!env.MCP_SECRET) return json({ error: 'server_error' }, 503);
  return routes[route]();
}

// Registro do cliente: nada é guardado, só confere os endereços de retorno
async function register(request) {
  const body = await request.json().catch(() => null);
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(isAllowedRedirect)) {
    return json({ error: 'invalid_redirect_uri' }, 400);
  }
  return json({
    client_id: 'claude',
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201);
}

// Confere o pedido do Claude e manda a pessoa ao Google ou à tela do MCP_SECRET
async function authorize(env, url, name) {
  const p = url.searchParams;
  const request = {
    clientId: p.get('client_id') || '',
    redirectUri: p.get('redirect_uri') || '',
    challenge: p.get('code_challenge') || '',
    state: p.get('state') || '',
  };
  if (!isAllowedRedirect(request.redirectUri)) return plain('Endereço de retorno não permitido.', 400);
  if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !request.challenge) {
    return plain('Pedido inválido: exige response_type=code e PKCE S256.', 400);
  }

  if (!useGoogle(env)) {
    const key = p.get('key');
    if (key === null) return secretForm(p, name);
    if (!(await sameText(key, env.MCP_SECRET))) {
      await new Promise((resolve) => setTimeout(resolve, 2000)); // freia força bruta
      return secretForm(p, name, 'Segredo incorreto. Tente de novo.');
    }
    return redirectWithCode(env, url.origin, request);
  }

  const state = await signToken(env, { typ: 'state', iss: url.origin, request, nonce: crypto.randomUUID() }, STATE_TTL);
  const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email',
    state,
    prompt: 'select_account',
  });
  // O mesmo state vai num cookie: só o navegador que começou o login pode terminá-lo
  return redirect(google, stateCookie(state, STATE_TTL));
}

// Volta do Google: confere a conta e entrega o código ao Claude
async function googleCallback(request, env, url) {
  if (!useGoogle(env)) return plain('Login Google não configurado.', 503);
  const received = url.searchParams.get('state') || '';
  const saved = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)google_state=([^;]+)/)?.[1] || '';
  const state = saved && (await sameText(saved, received))
    ? await readToken(env, received, 'state', url.origin)
    : null;
  if (!state) return plain('O login expirou. Volte ao Claude e conecte de novo.', 400);

  const googleCode = url.searchParams.get('code');
  if (!googleCode) return plain('O Google não autorizou a entrada.', 403);
  const email = await googleEmail(env, url.origin, googleCode);
  if (!email || !stillAllowed(env, { email })) return plain('Essa conta não tem acesso.', 403);

  return redirectWithCode(env, url.origin, state.request, email);
}

// Troca o código do Google pelo e-mail verificado da conta, ou null
async function googleEmail(env, origin, code) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${origin}/auth/google/callback`,
      grant_type: 'authorization_code',
    }),
  });
  if (!response.ok) return null;
  // O id_token veio direto do Google por HTTPS, então basta conferir o conteúdo
  const { id_token } = await response.json();
  const data = decodeJson(String(id_token).split('.')[1]);
  const fromGoogle = ['https://accounts.google.com', 'accounts.google.com'].includes(data.iss);
  const valid = fromGoogle && data.aud === env.GOOGLE_CLIENT_ID && data.exp > Date.now() / 1000;
  return valid && data.email_verified === true ? data.email : null;
}

async function redirectWithCode(env, issuer, { clientId, redirectUri, challenge, state }, email) {
  const code = await signToken(env, { typ: 'auth_code', iss: issuer, aud: clientId, redirectUri, challenge, email }, CODE_TTL);
  const target = new URL(redirectUri);
  target.searchParams.set('code', code);
  if (state) target.searchParams.set('state', state);
  return redirect(target, stateCookie('', 0));
}

// Troca o código (com PKCE) ou o refresh token por um par novo de tokens
async function issueFromGrant(request, env, issuer) {
  const isJson = (request.headers.get('Content-Type') || '').includes('application/json');
  const p = isJson
    ? await request.json().catch(() => ({}))
    : Object.fromEntries(new URLSearchParams(await request.text()));

  let grant = null;
  if (p.grant_type === 'authorization_code') {
    const code = await readToken(env, p.code, 'auth_code', issuer);
    const challenge = base64url(await sha256(p.code_verifier || ''));
    if (code && code.redirectUri === p.redirect_uri && code.challenge === challenge) grant = code;
  } else if (p.grant_type === 'refresh_token') {
    grant = await readToken(env, p.refresh_token, 'refresh_token', issuer);
  } else {
    return json({ error: 'unsupported_grant_type' }, 400);
  }

  const otherClient = grant && p.client_id && p.client_id !== grant.aud;
  if (!grant || otherClient || !stillAllowed(env, grant)) return json({ error: 'invalid_grant' }, 400);

  const claims = { iss: issuer, aud: grant.aud, email: grant.email };
  return json({
    access_token: await signToken(env, { ...claims, typ: 'access_token' }, ACCESS_TTL),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: await signToken(env, { ...claims, typ: 'refresh_token' }, REFRESH_TTL),
  });
}

// ---------- Tela do MCP_SECRET e redirecionamento ----------

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function secretForm(params, name, error) {
  const hidden = [...params]
    .filter(([key]) => key !== 'key')
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('\n    ');
  const page = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autorizar acesso</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 420px; margin: 80px auto; padding: 0 16px; color: #111; }
  h1 { font-size: 18px; }
  input[type=password] { width: 100%; padding: 10px; font-size: 16px; margin: 12px 0; box-sizing: border-box; }
  button { padding: 10px 20px; font-size: 16px; cursor: pointer; }
  .err { color: #b00020; font-size: 14px; }
</style></head>
<body>
  <h1>Autorizar acesso ao ${escapeHtml(name)}</h1>
  <p>Cole o segredo (MCP_SECRET) para aprovar esta conexão.</p>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
  <form method="GET" action="/authorize">
    ${hidden}
    <input type="password" name="key" placeholder="MCP_SECRET" autofocus required>
    <button type="submit">Aprovar</button>
  </form>
</body></html>`;
  return new Response(page, {
    status: error ? 401 : 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  });
}

const stateCookie = (value, seconds) =>
  `google_state=${value}; Max-Age=${seconds}; Path=/auth/google; HttpOnly; Secure; SameSite=Lax`;

const redirect = (target, cookie) =>
  new Response(null, { status: 302, headers: { Location: target.toString(), 'Set-Cookie': cookie } });
