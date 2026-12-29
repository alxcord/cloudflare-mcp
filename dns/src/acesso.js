// Quem pode entrar.
//   MikroTik: Bearer INGEST_TOKEN, que só serve para gravar.
//   Pessoa:   conector do Claude por OAuth 2.1 com PKCE, confirmada pela conta Google.
// Nada fica em banco: o estado, o código e os tokens são assinados com MCP_SECRET.
// Trocar o MCP_SECRET derruba todos os acessos; trocar o ALLOWED_EMAIL derruba os do e-mail antigo.

const VALIDADE_ESTADO = 10 * 60;
const VALIDADE_CODIGO = 60;
const VALIDADE_ACESSO = 60 * 60;
const VALIDADE_RENOVACAO = 90 * 24 * 60 * 60;

const SECRETS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_EMAIL", "MCP_SECRET"];

const json = (dados, status = 200, headers = {}) => Response.json(dados, { status, headers });
const pagina = (texto, status) =>
  new Response(texto, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

// ---------- Texto, base64url e assinatura ----------

const bytes = (texto) => new TextEncoder().encode(texto);

function base64url(dados) {
  return btoa(String.fromCharCode(...new Uint8Array(dados)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function deBase64url(texto) {
  return Uint8Array.from(atob(texto.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

const sha256 = (texto) => crypto.subtle.digest("SHA-256", bytes(texto));

/** Compara pelo hash, para o tempo de resposta não revelar o segredo. */
async function iguais(a, b) {
  const [ha, hb] = (await Promise.all([sha256(a), sha256(b)])).map((h) => new Uint8Array(h));
  let diferenca = 0;
  for (let i = 0; i < ha.length; i++) diferenca |= ha[i] ^ hb[i];
  return diferenca === 0;
}

function chaveHmac(env) {
  return crypto.subtle.importKey("raw", bytes(env.MCP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Token "dados.assinatura", com o tipo e a validade dentro dos dados. */
export async function assinar(env, tipo, dados, segundos) {
  const exp = Math.floor(Date.now() / 1000) + segundos;
  const corpo = base64url(bytes(JSON.stringify({ ...dados, tipo, exp })));
  const assinatura = await crypto.subtle.sign("HMAC", await chaveHmac(env), bytes(corpo));
  return `${corpo}.${base64url(assinatura)}`;
}

/** Dados do token, ou null se a assinatura, o tipo ou a validade não conferem. */
async function lerToken(env, token, tipo) {
  const [corpo, assinatura, sobra] = String(token || "").split(".");
  if (!corpo || !assinatura || sobra !== undefined) return null;
  try {
    const valido = await crypto.subtle.verify("HMAC", await chaveHmac(env), deBase64url(assinatura), bytes(corpo));
    if (!valido) return null;
    const dados = JSON.parse(new TextDecoder().decode(deBase64url(corpo)));
    return dados.tipo === tipo && dados.exp > Date.now() / 1000 ? dados : null;
  } catch {
    return null;
  }
}

// ---------- Conferência das chamadas ----------

const bearer = (request) => (request.headers.get("Authorization") || "").match(/^Bearer\s+(\S+)$/i)?.[1] || "";
const emailPermitido = (env, email) => String(email).toLowerCase() === env.ALLOWED_EMAIL.trim().toLowerCase();

/** O MikroTik apresentou a chave de escrita? */
export async function podeGravar(request, env) {
  return Boolean(env.INGEST_TOKEN) && (await iguais(bearer(request), env.INGEST_TOKEN));
}

/** Chave do script que cria os nomes no MikroTik: só lê a lista de aparelhos. */
export async function podeLerNomes(request, env) {
  return Boolean(env.NOMES_TOKEN) && (await iguais(bearer(request), env.NOMES_TOKEN));
}

/** Devolve null se a pessoa pode consultar, ou a resposta 401. */
export async function barrarConsulta(request, env, url) {
  if (SECRETS.every((s) => env[s])) {
    const dados = await lerToken(env, bearer(request), "acesso");
    if (dados && emailPermitido(env, dados.email)) return null;
  }
  return json({ error: "invalid_token" }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
  });
}

/**
 * Só o retorno oficial do Claude e o localhost (Claude Code, em qualquer porta).
 * Sem isso, um link malicioso poderia receber o código de acesso.
 */
export function retornoPermitido(uri) {
  if (uri === "https://claude.ai/api/mcp/auth_callback") return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname) &&
      u.pathname === "/callback" && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

// ---------- Rotas do OAuth ----------

export async function atenderOauth(request, env, url) {
  const rota = `${request.method} ${url.pathname}`;
  if (rota.startsWith("GET /.well-known/oauth-protected-resource")) {
    return json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
  }
  if (rota.startsWith("GET /.well-known/oauth-authorization-server")) {
    return json({
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/authorize`,
      token_endpoint: `${url.origin}/token`,
      registration_endpoint: `${url.origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }

  const faltando = SECRETS.filter((s) => !env[s]);
  if (faltando.length) return json({ error: "server_error", error_description: "login não configurado" }, 503);
  switch (rota) {
    case "POST /register": return registrar(request);
    case "GET /authorize": return irAoGoogle(env, url);
    case "GET /auth/google/callback": return voltarDoGoogle(request, env, url);
    case "POST /token": return trocarPorTokens(request, env);
    default: return null;
  }
}

/** Registro do cliente: nada é guardado, só confere os endereços de retorno. */
async function registrar(request) {
  const pedido = await request.json().catch(() => ({}));
  const uris = pedido.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(retornoPermitido)) {
    return json({ error: "invalid_redirect_uri" }, 400);
  }
  return json({
    client_id: "claude",
    redirect_uris: uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }, 201);
}

/** Confere o pedido do Claude e manda a pessoa ao Google. */
async function irAoGoogle(env, url) {
  const p = url.searchParams;
  const pedido = { retorno: p.get("redirect_uri"), desafio: p.get("code_challenge"), state: p.get("state") || "" };
  if (!retornoPermitido(pedido.retorno)) return pagina("Endereço de retorno não permitido.", 400);
  if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !pedido.desafio) {
    return pagina("Pedido inválido: exige response_type=code e PKCE S256.", 400);
  }
  const estado = await assinar(env, "estado", { ...pedido, unico: crypto.randomUUID() }, VALIDADE_ESTADO);
  const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/google/callback`,
    response_type: "code",
    scope: "openid email",
    state: estado,
    prompt: "select_account",
  });
  // O mesmo estado vai num cookie: só o navegador que começou o login pode terminá-lo
  return redirecionar(google, estado, VALIDADE_ESTADO);
}

/** Volta do Google: confere a conta e entrega o código ao Claude. */
async function voltarDoGoogle(request, env, url) {
  const recebido = url.searchParams.get("state") || "";
  const guardado = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)estado_google=([^;]+)/)?.[1] || "";
  const estado = guardado && (await iguais(guardado, recebido)) ? await lerToken(env, recebido, "estado") : null;
  if (!estado) return pagina("O login expirou. Volte ao Claude e vincule de novo.", 400);

  const codigoGoogle = url.searchParams.get("code");
  if (!codigoGoogle) return pagina("O Google não autorizou a entrada.", 403);
  const email = await emailDoGoogle(env, url, codigoGoogle);
  if (!email || !emailPermitido(env, email)) return pagina("Essa conta não tem acesso.", 403);

  const codigo = await assinar(env, "codigo", { email, retorno: estado.retorno, desafio: estado.desafio }, VALIDADE_CODIGO);
  const destino = new URL(estado.retorno);
  destino.searchParams.set("code", codigo);
  if (estado.state) destino.searchParams.set("state", estado.state);
  return redirecionar(destino, "", 0);
}

/** Troca o código do Google pelo e-mail verificado da conta, ou null. */
async function emailDoGoogle(env, url, codigo) {
  const resposta = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      code: codigo,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/auth/google/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!resposta.ok) return null;
  // O id_token veio direto do Google por HTTPS, então basta conferir o conteúdo
  const { id_token } = await resposta.json();
  const dados = JSON.parse(new TextDecoder().decode(deBase64url(String(id_token).split(".")[1])));
  const emissorOk = ["https://accounts.google.com", "accounts.google.com"].includes(dados.iss);
  const valido = emissorOk && dados.aud === env.GOOGLE_CLIENT_ID && dados.exp > Date.now() / 1000;
  return valido && dados.email_verified === true ? dados.email : null;
}

/** Entrega os tokens em troca do código (com PKCE) ou do token de renovação. */
async function trocarPorTokens(request, env) {
  const f = new URLSearchParams(await request.text());
  let email = null;
  if (f.get("grant_type") === "authorization_code") {
    const codigo = await lerToken(env, f.get("code"), "codigo");
    const desafio = base64url(await sha256(f.get("code_verifier") || ""));
    if (codigo && codigo.retorno === f.get("redirect_uri") && codigo.desafio === desafio) email = codigo.email;
  } else if (f.get("grant_type") === "refresh_token") {
    email = (await lerToken(env, f.get("refresh_token"), "renovacao"))?.email;
  } else {
    return json({ error: "unsupported_grant_type" }, 400);
  }
  if (!email || !emailPermitido(env, email)) return json({ error: "invalid_grant" }, 400);
  return json({
    access_token: await assinar(env, "acesso", { email }, VALIDADE_ACESSO),
    token_type: "Bearer",
    expires_in: VALIDADE_ACESSO,
    refresh_token: await assinar(env, "renovacao", { email }, VALIDADE_RENOVACAO),
  }, 200, { "Cache-Control": "no-store" });
}

function redirecionar(destino, estado, segundos) {
  const cookie = `estado_google=${estado}; Max-Age=${segundos}; Path=/auth/google; HttpOnly; Secure; SameSite=Lax`;
  return new Response(null, { status: 302, headers: { Location: destino.toString(), "Set-Cookie": cookie } });
}
