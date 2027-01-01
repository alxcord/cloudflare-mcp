// MCP Worker — grafo de memória pessoal com Cloudflare D1
// Arquivo único, sem build/npm.
//
// Secrets necessários (Settings > Variables and Secrets do Worker):
//   MCP_SECRET  — chave de assinatura dos JWTs OAuth + senha da tela de aprovação
//   API_TOKEN   — Bearer token estático para a API REST (/api/*)
//
// D1 binding (wrangler.toml + Settings > Bindings do Worker):
//   DB          — banco criado com: wrangler d1 create memoria-db
//                 Copiar o database_id retornado e colar em wrangler.toml antes do primeiro push.
//
// Após o primeiro deploy bem-sucedido, inicializar as tabelas uma única vez:
//   curl -X POST https://mcp-memoria.<seu-dominio>/api/init \
//     -H "Authorization: Bearer <API_TOKEN>"
//
// Rotas OAuth (para o Claude via custom connector MCP):
//   GET  /.well-known/oauth-authorization-server  — metadata OAuth
//   GET  /authorize                                — tela de aprovação
//   POST /token                                    — troca code por access_token
//   POST /mcp                                      — endpoint MCP (Bearer JWT)
//
// Rotas REST (para scripts/automações, auth: Bearer <API_TOKEN>):
//   POST   /api/init               — cria tabelas (idempotente, rodar uma vez)
//   GET    /api/nodes              — lista/busca nós (?tipo=&nome=&limite=)
//   POST   /api/nodes              — grava nó
//   PATCH  /api/nodes/:id         — atualiza nó
//   DELETE /api/nodes/:id         — remove nó (+ arestas ligadas; ?remover_arestas=false bloqueia se houver arestas)
//   POST   /api/edges              — grava aresta (cria ou mescla atributos se já existir)
//   DELETE /api/edges/:id         — remove aresta por ID
//   DELETE /api/edges?origem=&tipo_relacao=&destino= — remove aresta por nomes
//   GET    /api/query              — traversal (?origem=&via_relacao=&destino=&tipo=&limite=)
//
// Nós (nodes) e arestas (edges) têm atributos livres (JSON) e timestamps
// criado_em / atualizado_em, mantidos automaticamente pelo Worker — não
// precisam ser passados manualmente em `atributos`.

const AUTH_CODE_TTL = 60;
const ACCESS_TOKEN_TTL = 60 * 60 * 24 * 30; // 30 dias

// ── JSON-RPC helpers ──────────────────────────────────────────────────────────

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// ── base64url + JWT HS256 (sem libs externas) ─────────────────────────────────

function b64urlEncode(bytes) {
  let binary = '';
  bytes.forEach(b => binary += String.fromCharCode(b));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlEncodeStr(str) {
  return b64urlEncode(new TextEncoder().encode(str));
}
function b64urlDecodeToBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function b64urlDecodeToStr(b64url) {
  return new TextDecoder().decode(b64urlDecodeToBytes(b64url));
}
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
  );
}
async function signJWT(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const h = b64urlEncodeStr(JSON.stringify(header));
  const p = b64urlEncodeStr(JSON.stringify(payload));
  const input = `${h}.${p}`;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return `${input}.${b64urlEncode(new Uint8Array(sig))}`;
}
async function verifyJWT(token, secret) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('JWT malformado');
  const [h, p, sigB64] = parts;
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify(
    'HMAC', key, b64urlDecodeToBytes(sigB64), new TextEncoder().encode(`${h}.${p}`)
  );
  if (!valid) throw new Error('Assinatura inválida');
  const payload = JSON.parse(b64urlDecodeToStr(p));
  if (typeof payload.exp === 'number' && Date.now() / 1000 > payload.exp) throw new Error('Token expirado');
  return payload;
}

// ── PKCE (S256) ───────────────────────────────────────────────────────────────

async function sha256B64url(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return b64urlEncode(new Uint8Array(digest));
}

// ── D1 — schema e helpers ─────────────────────────────────────────────────────

const INIT_SQL = [
  `CREATE TABLE IF NOT EXISTS nodes (
    id            TEXT PRIMARY KEY,
    tipo          TEXT NOT NULL,
    nome          TEXT NOT NULL,
    atributos     TEXT NOT NULL DEFAULT '{}',
    criado_em     TEXT NOT NULL DEFAULT (datetime('now')),
    atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_tipo ON nodes(tipo)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_nome ON nodes(nome)`,
  `CREATE TABLE IF NOT EXISTS edges (
    id            TEXT PRIMARY KEY,
    origem        TEXT NOT NULL,
    tipo_relacao  TEXT NOT NULL,
    destino       TEXT NOT NULL,
    atributos     TEXT NOT NULL DEFAULT '{}',
    criado_em     TEXT NOT NULL DEFAULT (datetime('now')),
    atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_edges_origem ON edges(origem)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_destino ON edges(destino)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_tipo ON edges(tipo_relacao)`
];

async function dbInit(DB) {
  await DB.batch(INIT_SQL.map(sql => DB.prepare(sql)));
}

// ── MCP tools — definição ─────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'gravar_entidade',
    description: 'Cria ou atualiza um nó no grafo de memória. Se já existir um nó com o mesmo nome e tipo, mescla os atributos novos com os existentes. Use para registrar pessoas, artistas, livros, filmes, lugares, conceitos, gêneros musicais, etc.',
    inputSchema: {
      type: 'object',
      properties: {
        nome: { type: 'string', description: 'Nome da entidade (ex: "Silva", "MPB", "Dom Casmurro")' },
        tipo: { type: 'string', description: 'Categoria da entidade (ex: "artista", "genero", "livro", "pessoa", "lugar", "filme")' },
        atributos: { type: 'object', description: 'Atributos livres do tipo da entidade (ex: {"decada": "1970", "pais": "BR", "nota": "recomendado por Joao"})' }
      },
      required: ['nome', 'tipo']
    }
  },
  {
    name: 'gravar_aresta',
    description: 'Cria ou atualiza uma relação entre dois nós existentes. Use nomes de entidades (não IDs). Se a aresta já existir (mesma origem, tipo_relacao e destino), mescla os atributos novos com os existentes — mesmo comportamento de gravar_entidade. Ambas as entidades devem existir — use gravar_entidade primeiro se necessário.',
    inputSchema: {
      type: 'object',
      properties: {
        origem: { type: 'string', description: 'Nome da entidade de origem' },
        tipo_relacao: { type: 'string', description: 'Tipo da relação em maiúsculas (ex: "GOSTEI", "GENERO", "AUTOR", "INDICADO_POR", "MORA_EM", "TRABALHA_EM", "PARENTESCO", "AMIGO_DE")' },
        destino: { type: 'string', description: 'Nome da entidade de destino' },
        atributos: { type: 'object', description: 'Atributos livres da relação (ex: {"parentesco": "irmao"} ou {"desde": "2015", "contexto": "faculdade"} numa amizade)' }
      },
      required: ['origem', 'tipo_relacao', 'destino']
    }
  },
  {
    name: 'consultar',
    description: 'Busca nós e arestas no grafo. Para busca simples, use tipo e/ou nome. Para traversal ("artistas de MPB", "livros do mesmo autor"), use via_relacao junto com origem ou destino.',
    inputSchema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', description: 'Filtra nós pelo tipo (ex: "artista", "livro")' },
        nome: { type: 'string', description: 'Busca por nome parcial, case-insensitive (ex: "sil" encontra "Silva")' },
        via_relacao: { type: 'string', description: 'Tipo de relação para traversal (ex: "GENERO"). Requer origem ou destino.' },
        origem: { type: 'string', description: 'Nome do nó de origem para traversal de arestas' },
        destino: { type: 'string', description: 'Nome do nó de destino para traversal reverso' },
        limite: { type: 'number', description: 'Máximo de resultados retornados (padrão 50, máximo 200)' }
      }
    }
  },
  {
    name: 'remover_entidade',
    description: 'Remove um nó do grafo pelo nome e tipo. Por padrão remove também todas as arestas ligadas a ele (entrada e saída). Se remover_arestas for false e existirem arestas ligadas, a remoção é bloqueada com erro em vez de apagar o nó e deixar arestas órfãs.',
    inputSchema: {
      type: 'object',
      properties: {
        nome: { type: 'string', description: 'Nome da entidade a remover' },
        tipo: { type: 'string', description: 'Tipo da entidade (necessário para evitar ambiguidade entre entidades de mesmo nome)' },
        remover_arestas: { type: 'boolean', description: 'Se true (padrão), apaga junto todas as arestas ligadas ao nó. Se false, bloqueia a remoção quando existirem arestas ligadas.' }
      },
      required: ['nome', 'tipo']
    }
  },
  {
    name: 'remover_aresta',
    description: 'Remove uma relação específica entre dois nós, identificada por origem, tipo_relacao e destino (não precisa saber o ID da aresta).',
    inputSchema: {
      type: 'object',
      properties: {
        origem: { type: 'string', description: 'Nome da entidade de origem' },
        tipo_relacao: { type: 'string', description: 'Tipo da relação (ex: "GOSTEI", "PARENTESCO")' },
        destino: { type: 'string', description: 'Nome da entidade de destino' }
      },
      required: ['origem', 'tipo_relacao', 'destino']
    }
  }
];

// ── MCP tools — implementação ─────────────────────────────────────────────────

async function toolGravarEntidade(DB, { nome, tipo, atributos = {} }) {
  const existing = await DB.prepare(
    'SELECT id, atributos FROM nodes WHERE nome = ? AND tipo = ?'
  ).bind(nome, tipo).first();

  if (existing) {
    const merged = { ...JSON.parse(existing.atributos || '{}'), ...atributos };
    await DB.prepare(
      "UPDATE nodes SET atributos = ?, atualizado_em = datetime('now') WHERE id = ?"
    ).bind(JSON.stringify(merged), existing.id).run();
    return { acao: 'atualizado', id: existing.id, nome, tipo, atributos: merged };
  }

  const id = crypto.randomUUID();
  await DB.prepare(
    'INSERT INTO nodes (id, tipo, nome, atributos) VALUES (?, ?, ?, ?)'
  ).bind(id, tipo, nome, JSON.stringify(atributos)).run();
  return { acao: 'criado', id, nome, tipo, atributos };
}

async function toolGravarAresta(DB, { origem, tipo_relacao, destino, atributos = {} }) {
  const nOrigem = await DB.prepare(
    'SELECT id FROM nodes WHERE nome = ?'
  ).bind(origem).first();
  if (!nOrigem) throw new Error(`Entidade de origem não encontrada: "${origem}". Use gravar_entidade primeiro.`);

  const nDestino = await DB.prepare(
    'SELECT id FROM nodes WHERE nome = ?'
  ).bind(destino).first();
  if (!nDestino) throw new Error(`Entidade de destino não encontrada: "${destino}". Use gravar_entidade primeiro.`);

  const existing = await DB.prepare(
    'SELECT id, atributos FROM edges WHERE origem = ? AND tipo_relacao = ? AND destino = ?'
  ).bind(nOrigem.id, tipo_relacao, nDestino.id).first();

  if (existing) {
    const merged = { ...JSON.parse(existing.atributos || '{}'), ...atributos };
    await DB.prepare(
      "UPDATE edges SET atributos = ?, atualizado_em = datetime('now') WHERE id = ?"
    ).bind(JSON.stringify(merged), existing.id).run();
    return { acao: 'atualizado', id: existing.id, origem, tipo_relacao, destino, atributos: merged };
  }

  const id = crypto.randomUUID();
  await DB.prepare(
    'INSERT INTO edges (id, origem, tipo_relacao, destino, atributos) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, nOrigem.id, tipo_relacao, nDestino.id, JSON.stringify(atributos)).run();
  return { acao: 'criado', id, origem, tipo_relacao, destino, atributos };
}

function parseNodes(rows) {
  return rows.map(r => ({
    id: r.id, tipo: r.tipo, nome: r.nome,
    atributos: JSON.parse(r.atributos || '{}'),
    criado_em: r.criado_em,
    atualizado_em: r.atualizado_em,
    ...(r.tipo_relacao ? {
      via: r.tipo_relacao,
      via_atributos: JSON.parse(r.via_atributos || '{}'),
      via_criado_em: r.via_criado_em,
      via_atualizado_em: r.via_atualizado_em
    } : {})
  }));
}

async function toolConsultar(DB, { tipo, nome, via_relacao, origem, destino, limite = 50 }) {
  const lim = Math.min(Number(limite) || 50, 200);

  // Traversal direto: origem --[via_relacao]--> ?
  if (via_relacao && origem) {
    const nOrigem = await DB.prepare('SELECT id FROM nodes WHERE nome = ?').bind(origem).first();
    if (!nOrigem) return { nodes: [], info: `Nó "${origem}" não encontrado` };
    const binds = [nOrigem.id, via_relacao];
    const tipoClause = tipo ? 'AND n.tipo = ?' : '';
    if (tipo) binds.push(tipo);
    binds.push(lim);
    const rows = await DB.prepare(
      `SELECT n.id, n.tipo, n.nome, n.atributos, n.criado_em, n.atualizado_em,
              e.tipo_relacao, e.atributos AS via_atributos, e.criado_em AS via_criado_em, e.atualizado_em AS via_atualizado_em
       FROM edges e JOIN nodes n ON n.id = e.destino
       WHERE e.origem = ? AND e.tipo_relacao = ? ${tipoClause} LIMIT ?`
    ).bind(...binds).all();
    return { nodes: parseNodes(rows.results), query: { origem, via_relacao, tipo } };
  }

  // Traversal reverso: ? --[via_relacao]--> destino
  if (via_relacao && destino) {
    const nDestino = await DB.prepare('SELECT id FROM nodes WHERE nome = ?').bind(destino).first();
    if (!nDestino) return { nodes: [], info: `Nó "${destino}" não encontrado` };
    const binds = [nDestino.id, via_relacao];
    const tipoClause = tipo ? 'AND n.tipo = ?' : '';
    if (tipo) binds.push(tipo);
    binds.push(lim);
    const rows = await DB.prepare(
      `SELECT n.id, n.tipo, n.nome, n.atributos, n.criado_em, n.atualizado_em,
              e.tipo_relacao, e.atributos AS via_atributos, e.criado_em AS via_criado_em, e.atualizado_em AS via_atualizado_em
       FROM edges e JOIN nodes n ON n.id = e.origem
       WHERE e.destino = ? AND e.tipo_relacao = ? ${tipoClause} LIMIT ?`
    ).bind(...binds).all();
    return { nodes: parseNodes(rows.results), query: { destino, via_relacao, tipo } };
  }

  // Busca simples por tipo e/ou nome
  const clauses = [];
  const binds = [];
  if (tipo) { clauses.push('tipo = ?'); binds.push(tipo); }
  if (nome) { clauses.push('nome LIKE ?'); binds.push(`%${nome}%`); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  binds.push(lim);
  const rows = await DB.prepare(
    `SELECT id, tipo, nome, atributos, criado_em, atualizado_em FROM nodes ${where} ORDER BY atualizado_em DESC LIMIT ?`
  ).bind(...binds).all();
  return { nodes: parseNodes(rows.results), total: rows.results.length };
}

async function toolRemoverEntidade(DB, { nome, tipo, remover_arestas = true }) {
  const node = await DB.prepare(
    'SELECT id FROM nodes WHERE nome = ? AND tipo = ?'
  ).bind(nome, tipo).first();
  if (!node) throw new Error(`Entidade não encontrada: "${nome}" (tipo: ${tipo})`);

  const countRow = await DB.prepare(
    'SELECT COUNT(*) AS n FROM edges WHERE origem = ? OR destino = ?'
  ).bind(node.id, node.id).first();
  const arestasLigadas = countRow?.n ?? 0;

  if (arestasLigadas > 0 && remover_arestas === false) {
    throw new Error(
      `Entidade "${nome}" (tipo: ${tipo}) tem ${arestasLigadas} aresta(s) ligada(s). ` +
      `Remoção bloqueada porque remover_arestas=false. Remova as arestas primeiro (remover_aresta) ` +
      `ou chame remover_entidade novamente com remover_arestas=true.`
    );
  }

  const edgesResult = await DB.prepare(
    'DELETE FROM edges WHERE origem = ? OR destino = ?'
  ).bind(node.id, node.id).run();
  await DB.prepare('DELETE FROM nodes WHERE id = ?').bind(node.id).run();

  return {
    acao: 'removido', id: node.id, nome, tipo,
    arestas_removidas: edgesResult.meta?.changes ?? 0
  };
}

async function toolRemoverAresta(DB, { origem, tipo_relacao, destino }) {
  const nOrigem = await DB.prepare('SELECT id FROM nodes WHERE nome = ?').bind(origem).first();
  if (!nOrigem) throw new Error(`Entidade de origem não encontrada: "${origem}".`);

  const nDestino = await DB.prepare('SELECT id FROM nodes WHERE nome = ?').bind(destino).first();
  if (!nDestino) throw new Error(`Entidade de destino não encontrada: "${destino}".`);

  const edge = await DB.prepare(
    'SELECT id FROM edges WHERE origem = ? AND tipo_relacao = ? AND destino = ?'
  ).bind(nOrigem.id, tipo_relacao, nDestino.id).first();

  if (!edge) return { acao: 'nao_encontrada', origem, tipo_relacao, destino };

  await DB.prepare('DELETE FROM edges WHERE id = ?').bind(edge.id).run();
  return { acao: 'removido', id: edge.id, origem, tipo_relacao, destino };
}

async function callTool(DB, name, args) {
  switch (name) {
    case 'gravar_entidade':  return toolGravarEntidade(DB, args);
    case 'gravar_aresta':    return toolGravarAresta(DB, args);
    case 'consultar':        return toolConsultar(DB, args);
    case 'remover_entidade': return toolRemoverEntidade(DB, args);
    case 'remover_aresta':    return toolRemoverAresta(DB, args);
    default: throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

// ── MCP JSON-RPC handler ──────────────────────────────────────────────────────

async function handleRpc(env, body) {
  const { id, method, params } = body;
  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'alexcordeiro-memoria-mcp', version: '1.0.0' }
    });
  }
  if (method === 'notifications/initialized') return null;
  if (method === 'tools/list') return jsonRpcResult(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    try {
      const result = await callTool(env.DB, name, args || {});
      return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      return jsonRpcResult(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
    }
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

// ── REST API handler ──────────────────────────────────────────────────────────

function requireApiToken(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !env.API_TOKEN || match[1] !== env.API_TOKEN) {
    throw new Error('unauthorized');
  }
}

// ── Salvar links pelo celular ─────────────────────────────────────────────────
//
// POST /api/links, auth: Bearer <LINKS_TOKEN>
// Body JSON: { link, titulo?, descricao?, tags? }
//
// O LINKS_TOKEN é um secret separado do API_TOKEN e só vale nesta rota. Quem
// tiver esse token grava links, mas não lê nem apaga nada do grafo.

// Separa a URL do texto compartilhado. Alguns apps mandam "Título https://...".
function separarLink(texto) {
  const achado = String(texto || '').match(/https?:\/\/[^\s<>"]+/i);
  if (!achado) return null;
  const resto = texto.replace(achado[0], ' ').replace(/\s+/g, ' ').trim();
  return { url: achado[0], resto };
}

// Deixa as tags sempre no mesmo formato: "Impressão 3D, #Gato" -> "impressao-3d, gato"
function normalizarTags(tags) {
  const lista = Array.isArray(tags) ? tags : String(tags || '').split(',');
  const limpas = lista
    .map(t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase())
    .map(t => t.trim().replace(/^#/, '').replace(/\s+/g, '-'))
    .filter(Boolean);
  return [...new Set(limpas)].join(', ');
}

// ---- Dados da página do link (título, legenda e autor) ----

// Sites com oEmbed: devolvem os dados em JSON, sem precisar ler a página.
const OEMBED = [
  { dominio: 'tiktok.com', api: 'https://www.tiktok.com/oembed?url=' },
  { dominio: 'youtube.com', api: 'https://www.youtube.com/oembed?format=json&url=' },
  { dominio: 'youtu.be', api: 'https://www.youtube.com/oembed?format=json&url=' }
];
const LIMITE_PAGINA = 300000; // caracteres lidos de uma página, no máximo

function doDominio(url, dominio) {
  const host = new URL(url).hostname;
  return host === dominio || host.endsWith(`.${dominio}`);
}

// fetch com prazo, para um site lento não travar o atalho do celular
function buscar(url) {
  return fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(5000),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mcp-memoria/1.0)' }
  });
}

// Lê só o começo da página, onde ficam o <title> e as meta tags
async function lerComeco(res) {
  if (!res.body) return '';
  const leitor = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let html = '';
  while (html.length < LIMITE_PAGINA) {
    const { done, value } = await leitor.read();
    if (done) break;
    html += value;
  }
  await leitor.cancel();
  return html;
}

// Converte entidades como &amp; e &#233; em texto
function decodificar(texto) {
  const nomes = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return texto.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (tudo, e) => {
    if (e[0] !== '#') return nomes[e.toLowerCase()] ?? tudo;
    const codigo = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return codigo <= 0x10ffff ? String.fromCodePoint(codigo) : tudo;
  });
}

// Valor do content de uma meta tag (og:title, og:description...)
function metaTag(html, nome) {
  const tag = (html.match(/<meta\s[^>]*>/gi) || [])
    .find(t => new RegExp(`(property|name)=["']${nome}["']`, 'i').test(t));
  const valor = tag?.match(/content=(?:"([^"]*)"|'([^']*)')/i);
  return valor ? decodificar(valor[1] ?? valor[2]).trim() : '';
}

// Procura, em qualquer nível do JSON, o objeto do vídeo com este número
function acharVideo(no, id) {
  if (!no || typeof no !== 'object') return null;
  if (no.itemInfos?.id === id) {
    return { legenda: no.itemInfos.text, perfil: no.authorInfos?.uniqueId, autor: no.authorInfos?.nickName };
  }
  if (no.id === id && typeof no.desc === 'string') return { legenda: no.desc, perfil: no.authorUniqueId };
  for (const filho of Object.values(no)) {
    const achado = acharVideo(filho, id);
    if (achado) return achado;
  }
  return null;
}

// Plano B: a página de incorporação traz a legenda num bloco JSON.
// Não é uma API oficial, então pode parar de funcionar se o TikTok mudar o site.
async function lerEmbedTikTok(id, log) {
  try {
    const res = await buscar(`https://www.tiktok.com/embed/v2/${id}`);
    log(`embed: status ${res.status}`);
    if (!res.ok) return {};
    const html = await lerComeco(res);
    const json = html.match(/<script[^>]*id="__FRONTITY_CONNECT_STATE__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
    const video = json && acharVideo(JSON.parse(json), id);
    log(`embed: ${html.length} caracteres, bloco de dados ${json ? 'sim' : 'não'}, vídeo ${video ? 'sim' : 'não'}`);
    if (!video) {
      // Ajuda a descobrir se o formato mudou ou se veio uma página de bloqueio
      const ids = [...html.matchAll(/<script[^>]*\sid="([^"]+)"/g)].map(m => m[1]);
      log(`embed: título "${html.match(/<title[^>]*>([^<]*)/i)?.[1] || ''}", scripts [${ids.join(', ')}]`);
    }
    return video || {};
  } catch (erro) {
    log(`embed: erro ${erro.message}`);
    return {};
  }
}

// Perfil, tipo de mídia e origem saem do próprio endereço do vídeo, sem consultar ninguém
function dadosDoEndereco(url) {
  const { pathname } = new URL(url);
  const [, perfil, tipo, id] = pathname.match(/\/(@[^/]+)\/(video|photo)\/(\d+)/) || [];
  return { perfil, id, midia: tipo && (tipo === 'photo' ? 'foto' : 'video') };
}

// Devolve { titulo, legenda, autor, autor_url, plataforma, url_final, hashtags }.
// Só vêm os campos encontrados. Qualquer erro devolve {} e o link é salvo mesmo assim.
async function buscarMetadados(url, log) {
  try {
    const dados = {};
    let alvo = url;
    let pagina = null;
    const site = OEMBED.find(s => doDominio(url, s.dominio));

    // Link curto do TikTok: segue o redirecionamento até o endereço do vídeo
    if (site?.dominio === 'tiktok.com') {
      pagina = await buscar(url);
      const final = new URL(pagina.url || url);
      if (final.pathname.includes('/video/') || final.pathname.includes('/photo/')) {
        alvo = final.origin + final.pathname; // sem parâmetros de rastreio
        if (alvo !== url) dados.url_final = alvo;
      }
      log(`link: status ${pagina.status}, destino ${final.hostname}${final.pathname}`);
    }

    if (site) {
      const res = await buscar(site.api + encodeURIComponent(alvo));
      log(`oembed: status ${res.status}`);
      if (res.ok) {
        const o = await res.json();
        log(`oembed: campos [${Object.keys(o).join(', ')}]`);
        // No TikTok o "title" é a legenda do vídeo; no YouTube é o título.
        if (site.dominio === 'tiktok.com') dados.legenda = o.title;
        else dados.titulo = o.title;
        dados.autor = o.author_name;
        dados.autor_url = o.author_url;
        if (site.dominio !== 'tiktok.com') dados.plataforma = o.provider_name;
      }
      if (site.dominio === 'tiktok.com') {
        const { perfil, id, midia } = dadosDoEndereco(alvo);
        dados.origem = 'tiktok';
        dados.midia = midia;
        dados.perfil = perfil;
        if (!dados.legenda && id) {
          const extra = await lerEmbedTikTok(id, log);
          dados.legenda = extra.legenda;
          dados.autor ||= extra.autor;
          dados.perfil ||= extra.perfil && `@${extra.perfil}`;
        }
      }
    } else {
      pagina = await buscar(url);
      log(`pagina: status ${pagina.status}`);
      if (pagina.ok && (pagina.headers.get('Content-Type') || '').includes('text/html')) {
        const html = await lerComeco(pagina);
        const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
        dados.titulo = metaTag(html, 'og:title') || decodificar(title || '').replace(/\s+/g, ' ').trim();
        dados.legenda = metaTag(html, 'og:description') || metaTag(html, 'description');
        dados.plataforma = metaTag(html, 'og:site_name');
      }
    }

    if (dados.legenda) dados.hashtags = normalizarTags(separarHashtags(dados.legenda).tags);
    return Object.fromEntries(Object.entries(dados).filter(([, v]) => v));
  } catch (erro) {
    log(`erro: ${erro.message}`);
    return {};
  }
}

// "treino de pernas #calistenia" -> { texto: "treino de pernas", tags: ["calistenia"] }
function separarHashtags(texto) {
  const padrao = /(^|\s)#([\p{L}\p{N}_-]*\p{L}[\p{L}\p{N}_-]*)/gu;
  const tags = [...texto.matchAll(padrao)].map(m => m[2]);
  return { texto: texto.replace(padrao, ' ').replace(/[ \t]+/g, ' ').trim(), tags };
}

// Nome curto a partir do texto do vídeo, sem as hashtags
function resumirTexto(texto) {
  const limpo = separarHashtags(texto || '').texto.replace(/\s+/g, ' ').trim();
  return limpo.length > 100 ? `${limpo.slice(0, 99).trim()}…` : limpo;
}

async function gravarLink(DB, body) {
  const separado = separarLink(body.link);
  if (!separado) return { status: 400, dados: { error: 'nenhum link encontrado no campo link' } };

  const { url, resto } = separado;
  const titulo = String(body.titulo || '').trim();

  // Hashtags digitadas na descrição viram tags
  const digitado = separarHashtags(String(body.descricao || ''));
  const tags = normalizarTags([...normalizarTags(body.tags).split(', '), ...digitado.tags]);

  // Só entram os campos preenchidos, para não apagar o que já existe.
  // "descricao" é o texto do usuário; "legenda" é o que veio do site.
  // Modo debug ("debug": true no corpo): registra cada passo no log do Worker e no registro
  const debug = String(body.debug) === 'true';
  const passos = [];
  const log = (passo) => {
    if (!debug) return;
    passos.push(passo);
    console.log(`[links] ${passo}`);
  };
  const { titulo: tituloPagina, ...meta } = await buscarMetadados(url, log);
  const atributos = { url, ...meta };
  if (digitado.texto) atributos.descricao = digitado.texto;
  if (tags) atributos.tags = tags;
  if (passos.length) atributos.diagnostico = passos.join(' | ');

  // Mesmo link de novo: completa o registro que já existe.
  const existente = await DB.prepare(
    "SELECT nome, atributos FROM nodes WHERE tipo = 'link' AND json_extract(atributos, '$.url') = ?"
  ).bind(url).first();

  // Marca se a legenda do TikTok foi obtida
  if (meta.origem === 'tiktok') {
    const jaTinha = existente && JSON.parse(existente.atributos || '{}').legenda;
    atributos.marcador = meta.legenda || jaTinha ? 'completo' : 'incompleto';
  }

  if (existente) {
    const dados = await toolGravarEntidade(DB, { nome: existente.nome, tipo: 'link', atributos });
    return { status: 200, dados };
  }

  // Link novo com título já usado por outro link: a URL no nome evita sobrescrever o antigo.
  const padrao = meta.perfil && `${meta.midia === 'foto' ? 'Fotos' : 'Vídeo'} de ${meta.perfil}`;
  let nome = titulo || resumirTexto(tituloPagina || meta.legenda) || padrao || resto || url;
  const repetido = await DB.prepare(
    "SELECT id FROM nodes WHERE tipo = 'link' AND nome = ?"
  ).bind(nome).first();
  if (repetido) nome = `${nome} (${url})`;

  const dados = await toolGravarEntidade(DB, {
    nome, tipo: 'link', atributos: { descricao: '', ...atributos, status: 'nao_lido' }
  });
  return { status: 201, dados };
}

async function handleLinks(env, request) {
  const auth = request.headers.get('Authorization') || '';
  if (!env.LINKS_TOKEN || auth !== `Bearer ${env.LINKS_TOKEN}`) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  if (request.method !== 'POST') return jsonResponse({ error: 'use POST' }, 405);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return jsonResponse({ error: 'JSON inválido' }, 400);

  const { status, dados } = await gravarLink(env.DB, body);
  return jsonResponse(dados, status);
}

async function handleApi(env, request, url) {
  // Rota com token próprio, conferida antes do API_TOKEN
  if (url.pathname === '/api/links') return handleLinks(env, request);

  try { requireApiToken(env, request); }
  catch { return jsonResponse({ error: 'unauthorized' }, 401); }

  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method;

  // POST /api/init
  if (path === '/init' && method === 'POST') {
    await dbInit(env.DB);
    return jsonResponse({ ok: true, message: 'Tabelas criadas (ou já existiam)' });
  }
  // GET /api/nodes
  if (path === '/nodes' && method === 'GET') {
    const result = await toolConsultar(env.DB, {
      tipo: url.searchParams.get('tipo') || undefined,
      nome: url.searchParams.get('nome') || undefined,
      limite: Number(url.searchParams.get('limite')) || 50
    });
    return jsonResponse(result);
  }
  // POST /api/nodes
  if (path === '/nodes' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (!body.nome || !body.tipo) return jsonResponse({ error: 'nome e tipo são obrigatórios' }, 400);
    const result = await toolGravarEntidade(env.DB, { nome: body.nome, tipo: body.tipo, atributos: body.atributos || {} });
    return jsonResponse(result, result.acao === 'criado' ? 201 : 200);
  }

  const nodeMatch = path.match(/^\/nodes\/([^/]+)$/);
  // PATCH /api/nodes/:id
  if (nodeMatch && method === 'PATCH') {
    const id = nodeMatch[1];
    const node = await env.DB.prepare('SELECT * FROM nodes WHERE id = ?').bind(id).first();
    if (!node) return jsonResponse({ error: 'Nó não encontrado' }, 404);
    const body = await request.json().catch(() => ({}));
    const merged = { ...JSON.parse(node.atributos || '{}'), ...(body.atributos || {}) };
    const nome = body.nome || node.nome;
    const tipo = body.tipo || node.tipo;
    await env.DB.prepare(
      "UPDATE nodes SET nome = ?, tipo = ?, atributos = ?, atualizado_em = datetime('now') WHERE id = ?"
    ).bind(nome, tipo, JSON.stringify(merged), id).run();
    return jsonResponse({ id, nome, tipo, atributos: merged });
  }
  // DELETE /api/nodes/:id
  if (nodeMatch && method === 'DELETE') {
    const id = nodeMatch[1];
    const node = await env.DB.prepare('SELECT nome, tipo FROM nodes WHERE id = ?').bind(id).first();
    if (!node) return jsonResponse({ error: 'Nó não encontrado' }, 404);
    const removerArestasParam = url.searchParams.get('remover_arestas');
    const remover_arestas = removerArestasParam === null ? true : removerArestasParam !== 'false';
    try {
      const result = await toolRemoverEntidade(env.DB, { nome: node.nome, tipo: node.tipo, remover_arestas });
      return jsonResponse(result);
    } catch (e) {
      return jsonResponse({ error: e.message }, 409);
    }
  }

  // POST /api/edges
  if (path === '/edges' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (!body.origem || !body.tipo_relacao || !body.destino) {
      return jsonResponse({ error: 'origem, tipo_relacao e destino são obrigatórios' }, 400);
    }
    const result = await toolGravarAresta(env.DB, body);
    return jsonResponse(result, result.acao === 'criado' ? 201 : 200);
  }

  // DELETE /api/edges?origem=&tipo_relacao=&destino=
  if (path === '/edges' && method === 'DELETE') {
    const origem = url.searchParams.get('origem');
    const tipo_relacao = url.searchParams.get('tipo_relacao');
    const destino = url.searchParams.get('destino');
    if (!origem || !tipo_relacao || !destino) {
      return jsonResponse({ error: 'origem, tipo_relacao e destino são obrigatórios (query string)' }, 400);
    }
    const result = await toolRemoverAresta(env.DB, { origem, tipo_relacao, destino });
    return jsonResponse(result, result.acao === 'removido' ? 200 : 404);
  }

  const edgeMatch = path.match(/^\/edges\/([^/]+)$/);
  // DELETE /api/edges/:id
  if (edgeMatch && method === 'DELETE') {
    const id = edgeMatch[1];
    const edge = await env.DB.prepare('SELECT id FROM edges WHERE id = ?').bind(id).first();
    if (!edge) return jsonResponse({ error: 'Aresta não encontrada' }, 404);
    await env.DB.prepare('DELETE FROM edges WHERE id = ?').bind(id).run();
    return jsonResponse({ acao: 'removido', id });
  }

  // GET /api/query
  if (path === '/query' && method === 'GET') {
    const result = await toolConsultar(env.DB, {
      tipo:        url.searchParams.get('tipo')        || undefined,
      nome:        url.searchParams.get('nome')        || undefined,
      via_relacao: url.searchParams.get('via_relacao') || undefined,
      origem:      url.searchParams.get('origem')      || undefined,
      destino:     url.searchParams.get('destino')     || undefined,
      limite:      Number(url.searchParams.get('limite')) || 50
    });
    return jsonResponse(result);
  }

  return jsonResponse({ error: 'Rota não encontrada' }, 404);
}

// ── OAuth 2.1 + PKCE ──────────────────────────────────────────────────────────

function htmlResponse(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
function jsonResponse(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', ...extra }
  });
}

function approveForm(params, error) {
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v || '').replace(/"/g, '&quot;')}">`)
    .join('\n    ');
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Autorizar acesso</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 420px; margin: 80px auto; padding: 0 16px; color: #111; }
  h1 { font-size: 18px; }
  input[type=password] { width: 100%; padding: 10px; font-size: 16px; margin: 12px 0; box-sizing: border-box; }
  button { padding: 10px 20px; font-size: 16px; cursor: pointer; }
  .err { color: #b00020; font-size: 14px; }
</style></head>
<body>
  <h1>Autorizar acesso ao MCP Memória</h1>
  <p>Cole o segredo (MCP_SECRET) para aprovar esta conexão.</p>
  ${error ? `<p class="err">${error}</p>` : ''}
  <form method="GET" action="/authorize">
    ${hidden}
    <input type="password" name="key" placeholder="MCP_SECRET" autofocus required>
    <button type="submit">Aprovar</button>
  </form>
</body></html>`;
}

async function handleAuthorize(env, url) {
  const p = url.searchParams;
  const redirect_uri = p.get('redirect_uri');
  const code_challenge = p.get('code_challenge');
  const code_challenge_method = p.get('code_challenge_method') || 'S256';
  const response_type = p.get('response_type') || 'code';
  const client_id = p.get('client_id') || '';
  const state = p.get('state') || '';
  const key = p.get('key');

  if (!redirect_uri || response_type !== 'code' || !code_challenge || code_challenge_method !== 'S256') {
    return htmlResponse('Requisição OAuth inválida.', 400);
  }

  const issuer = url.origin;
  const formParams = { client_id, redirect_uri, state, code_challenge, code_challenge_method, response_type };

  if (key === null) return htmlResponse(approveForm(formParams));
  if (!env.MCP_SECRET || key !== env.MCP_SECRET) {
    await new Promise(r => setTimeout(r, 2000));
    return htmlResponse(approveForm(formParams, 'Segredo incorreto. Tente de novo.'), 401);
  }

  const code = await signJWT({
    iss: issuer, aud: client_id, redirect_uri, code_challenge,
    typ: 'auth_code',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL
  }, env.MCP_SECRET);

  const redirect = new URL(redirect_uri);
  redirect.searchParams.set('code', code);
  if (state) redirect.searchParams.set('state', state);
  return Response.redirect(redirect.toString(), 302);
}

async function handleToken(env, request) {
  const contentType = request.headers.get('Content-Type') || '';
  let params;
  if (contentType.includes('application/json')) {
    params = await request.json();
  } else {
    params = Object.fromEntries((await request.formData()).entries());
  }
  const { grant_type, code, redirect_uri, code_verifier, client_id } = params;
  if (grant_type !== 'authorization_code') return jsonResponse({ error: 'unsupported_grant_type' }, 400);
  if (!code || !redirect_uri || !code_verifier) return jsonResponse({ error: 'invalid_request' }, 400);

  let payload;
  try { payload = await verifyJWT(code, env.MCP_SECRET); }
  catch (e) { return jsonResponse({ error: 'invalid_grant', error_description: e.message }, 400); }

  if (payload.typ !== 'auth_code' || payload.redirect_uri !== redirect_uri) {
    return jsonResponse({ error: 'invalid_grant' }, 400);
  }
  if (await sha256B64url(code_verifier) !== payload.code_challenge) {
    return jsonResponse({ error: 'invalid_grant', error_description: 'PKCE code_verifier não confere' }, 400);
  }

  const issuer = new URL(request.url).origin;
  const accessToken = await signJWT({
    iss: issuer, aud: client_id || payload.aud, sub: 'user',
    typ: 'access_token',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL
  }, env.MCP_SECRET);

  return jsonResponse({ access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL });
}

async function requireBearerJWT(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error('missing bearer token');
  const payload = await verifyJWT(match[1], env.MCP_SECRET);
  if (payload.typ !== 'access_token') throw new Error('token type inválido');
  return payload;
}

// ── Router ────────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const issuer = url.origin;

    if (url.pathname === '/.well-known/oauth-authorization-server' && request.method === 'GET') {
      return jsonResponse({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none']
      });
    }
    if (url.pathname === '/authorize' && request.method === 'GET') {
      return handleAuthorize(env, url);
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      return handleToken(env, request);
    }
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(env, request, url); }
      catch (e) { return jsonResponse({ error: e.message }, 500); }
    }
    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      try { await requireBearerJWT(env, request); }
      catch (e) {
        return jsonResponse({ error: 'invalid_token', error_description: e.message }, 401, {
          'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-authorization-server"`
        });
      }
      let body;
      try { body = await request.json(); }
      catch { return jsonResponse(jsonRpcError(null, -32700, 'Parse error'), 400); }

      const isBatch = Array.isArray(body);
      const messages = isBatch ? body : [body];
      const results = [];
      for (const msg of messages) {
        const result = await handleRpc(env, msg);
        if (result) results.push(result);
      }
      if (results.length === 0) return new Response(null, { status: 204 });
      return jsonResponse(isBatch ? results : results[0]);
    }
    return new Response('Not found', { status: 404 });
  }
};
