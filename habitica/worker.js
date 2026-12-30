// MCP Worker - leitura e escrita real na API do Habitica (habitica.com) via Cloudflare Workers
// Arquivo unico, sem build/npm.
//
// Secrets necessarios (aba Settings > Variables and Secrets do Worker):
//   HABITICA_USER_ID    - User ID da conta Habitica (Settings > API no site, ou Settings >
//                          Authentication no app). Nao e segredo por natureza, mas fica como
//                          secret aqui por simplicidade e porque acompanha o token.
//   HABITICA_API_TOKEN  - API Token da mesma tela. Este sim e sensivel, equivalente a senha.
//
// Rotas: OAuth (ver ../shared/oauth.js) e POST /mcp
//
// A API v3 do Habitica exige tres headers em toda chamada autenticada: x-api-user, x-api-key e
// (desde jul/2025) x-client, no formato "<user-id>-nome-da-ferramenta". Omitir o x-client faz o
// Habitica rejeitar a chamada. Este Worker monta os tres automaticamente a partir dos secrets.
//
// Como a API do Habitica e grande (User, Tasks, Tags, Group, Challenge, Content, Member,
// Inbox...) e alguns recursos tem corpo/formato proprio, o Worker mistura os dois estilos:
// ferramentas DEDICADAS para as acoes do dia a dia (ver tarefas, pontuar habito/tarefa) e
// ferramentas GENERICAS (api_get/api_post/api_put/api_delete) para o resto, no mesmo espirito
// do mcp-wger.
//
// Autenticacao: OAuth 2.1 + PKCE sem estado, no modulo ../shared/oauth.js
//   MCP_SECRET  - assina os tokens (trocar o valor revoga tudo)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_EMAIL - login com a conta Google.
//   Sem esses tres, a tela de aprovacao pede o MCP_SECRET.

import { handleOAuth, requireAccess } from '../shared/oauth.js';

const HABITICA_API = 'https://habitica.com/api/v3';

// ---------- JSON-RPC helpers ----------

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// ---------- Tools ----------

const TOOLS = [
  {
    name: 'whoami',
    description: 'Retorna o perfil e stats (HP, MP, XP, nivel, gold) do usuario Habitica autenticado pelo token configurado.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'listar_tarefas',
    description: 'Lista as tarefas do usuario (habits, dailies, todos ou rewards). Sem filtro, retorna tudo.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: 'Filtro opcional de tipo: "habits", "dailys", "todos", "rewards", ou "completedTodos" para to-dos ja concluidos.',
          enum: ['habits', 'dailys', 'todos', 'rewards', 'completedTodos']
        }
      }
    }
  },
  {
    name: 'pontuar_tarefa',
    description: 'Marca uma habit/daily/todo como feita (up) ou nao feita / habito negativo (down). Para todos e dailies normalmente so faz sentido "up"; para habits com os dois lados, "up" ou "down" conforme o botao clicado.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Id da tarefa (uuid retornado por listar_tarefas)' },
        direction: { type: 'string', description: 'Direcao da pontuacao', enum: ['up', 'down'] }
      },
      required: ['id', 'direction']
    }
  },
  {
    name: 'api_get',
    description: 'Faz um GET generico num endpoint da API v3 do Habitica (ex: path="tags", path="content", path="group/party"). Use para qualquer recurso sem ferramenta dedicada.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho do recurso, sem barras nas pontas. Ex: "tags", "challenges/user", "group/party"' },
        query: { type: 'object', description: 'Parametros de query string, ex: {"type": "public"}' }
      },
      required: ['path']
    }
  },
  {
    name: 'api_post',
    description: 'Cria um novo recurso na API v3 do Habitica (ex: criar tarefa, criar tag, entrar num desafio).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho do recurso, sem barras nas pontas. Ex: "tasks/user", "tags"' },
        body: { type: 'object', description: 'Corpo JSON do novo registro, campos dependem do recurso' }
      },
      required: ['path', 'body']
    }
  },
  {
    name: 'api_put',
    description: 'Atualiza um recurso existente na API v3 do Habitica, dado o caminho completo (a API do Habitica usa PUT para update, nao PATCH). Ex: path="tasks/<id>" para editar uma tarefa.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho completo do recurso, incluindo id. Ex: "tasks/7d4a623d-...", "tags/abc123"' },
        body: { type: 'object', description: 'Campos a atualizar' }
      },
      required: ['path', 'body']
    }
  },
  {
    name: 'api_delete',
    description: 'Apaga um recurso existente na API v3 do Habitica, dado o caminho completo (ex: path="tasks/<id>").',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho completo do recurso, incluindo id. Ex: "tasks/7d4a623d-..."' }
      },
      required: ['path']
    }
  }
];

function buildUrl(path, query) {
  const cleanPath = String(path).replace(/^\/+|\/+$/g, '');
  const url = new URL(`${HABITICA_API}/${cleanPath}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function habitica(env, path, opts = {}) {
  const res = await fetch(path.startsWith('http') ? path : buildUrl(path, opts.query), {
    method: opts.method || 'GET',
    headers: {
      'x-api-user': env.HABITICA_USER_ID,
      'x-api-key': env.HABITICA_API_TOKEN,
      'x-client': `${env.HABITICA_USER_ID}-mcp-habitica`,
      'Accept': 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {})
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || JSON.stringify(data))) || `Habitica API error ${res.status}`;
    throw new Error(`${res.status} ${msg}`);
  }
  // Habitica sempre embrulha em { success, data, ... } - devolvemos so o "data" util quando existe
  return (data && typeof data === 'object' && 'data' in data) ? data.data : data;
}

async function toolWhoami(env) {
  return habitica(env, 'user');
}
async function toolListarTarefas(env, args) {
  const { type } = args || {};
  return habitica(env, 'tasks/user', { method: 'GET', query: type ? { type } : undefined });
}
async function toolPontuarTarefa(env, args) {
  const { id, direction } = args;
  return habitica(env, `tasks/${id}/score/${direction}`, { method: 'POST' });
}
async function toolApiGet(env, args) {
  const { path, query } = args;
  return habitica(env, path, { method: 'GET', query });
}
async function toolApiPost(env, args) {
  const { path, body } = args;
  return habitica(env, path, { method: 'POST', body });
}
async function toolApiPut(env, args) {
  const { path, body } = args;
  return habitica(env, path, { method: 'PUT', body });
}
async function toolApiDelete(env, args) {
  const { path } = args;
  return habitica(env, path, { method: 'DELETE' });
}

async function callTool(env, name, args) {
  switch (name) {
    case 'whoami': return toolWhoami(env);
    case 'listar_tarefas': return toolListarTarefas(env, args);
    case 'pontuar_tarefa': return toolPontuarTarefa(env, args);
    case 'api_get': return toolApiGet(env, args);
    case 'api_post': return toolApiPost(env, args);
    case 'api_put': return toolApiPut(env, args);
    case 'api_delete': return toolApiDelete(env, args);
    default: throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

// ---------- MCP JSON-RPC ----------

async function handleRpc(env, body) {
  const { id, method, params } = body;

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'alexcordeiro-habitica-mcp', version: '1.0.0' }
    });
  }
  if (method === 'notifications/initialized') {
    return null;
  }
  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: TOOLS });
  }
  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    try {
      const result = await callTool(env, name, args || {});
      return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      return jsonRpcResult(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
    }
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}

// ---------- Router ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const oauth = await handleOAuth(request, env, 'MCP Habitica');
    if (oauth) return oauth;

    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }
      const denied = await requireAccess(request, env);
      if (denied) return denied;

      let body;
      try {
        body = await request.json();
      } catch {
        return json(jsonRpcError(null, -32700, 'Parse error'), 400);
      }

      const isBatch = Array.isArray(body);
      const messages = isBatch ? body : [body];
      const results = [];
      for (const msg of messages) {
        const result = await handleRpc(env, msg);
        if (result) results.push(result);
      }
      if (results.length === 0) return new Response(null, { status: 204 });
      return json(isBatch ? results : results[0]);
    }

    return new Response('Not found', { status: 404 });
  }
};
