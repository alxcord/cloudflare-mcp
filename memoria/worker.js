// MCP Worker — grafo de memória pessoal com Cloudflare D1
// Arquivo único, sem build/npm.
//
// Secrets necessários (Settings > Variables and Secrets do Worker):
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
//
// Autenticacao: OAuth 2.1 + PKCE sem estado, no modulo ../shared/oauth.js
//   MCP_SECRET  - assina os tokens (trocar o valor revoga tudo)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_EMAIL - login com a conta Google.
//   Sem esses tres, a tela de aprovacao pede o MCP_SECRET.

import { handleOAuth, requireAccess } from '../shared/oauth.js';

// ── JSON-RPC helpers ──────────────────────────────────────────────────────────

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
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

async function handleApi(env, request, url) {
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

function jsonResponse(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', ...extra }
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const oauth = await handleOAuth(request, env, 'MCP Memória');
    if (oauth) return oauth;

    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(env, request, url); }
      catch (e) { return jsonResponse({ error: e.message }, 500); }
    }
    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const denied = await requireAccess(request, env);
      if (denied) return denied;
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
