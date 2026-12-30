// MCP Worker - envia notificacoes push via Pushover (pushover.net) usando Cloudflare Workers
// Arquivo unico, sem build/npm.
//
// Secrets necessarios (aba Settings > Variables and Secrets do Worker):
//   PUSHOVER_TOKEN  - token do "Application" criado no painel do Pushover
//   PUSHOVER_USER   - user key da conta Pushover
//
// Rotas: OAuth (ver ../shared/oauth.js) e POST /mcp
//
// A API do Pushover e pequena e estavel (um unico endpoint de envio), entao este Worker expoe
// uma ferramenta dedicada (send_notification) em vez de ferramentas genericas tipo api_get/post.
//
// Autenticacao: OAuth 2.1 + PKCE sem estado, no modulo ../shared/oauth.js
//   MCP_SECRET  - assina os tokens (trocar o valor revoga tudo)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_EMAIL - login com a conta Google.
//   Sem esses tres, a tela de aprovacao pede o MCP_SECRET.

import { handleOAuth, requireAccess } from '../shared/oauth.js';

const PUSHOVER_API = 'https://api.pushover.net/1/messages.json';

// ---------- JSON-RPC helpers ----------

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// ---------- Tool ----------

const TOOLS = [
  {
    name: 'send_notification',
    description: 'Envia uma notificacao push imediata para o celular do usuario via Pushover.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Texto principal da notificacao.' },
        title: { type: 'string', description: 'Titulo opcional da notificacao.' },
        priority: {
          type: 'integer',
          description: 'Prioridade Pushover: -2 (silenciosa) a 2 (emergencia, exige confirmacao). Padrao 0.',
          minimum: -2,
          maximum: 2
        },
        url: { type: 'string', description: 'URL opcional para anexar a notificacao.' },
        url_title: { type: 'string', description: "Texto do link, usado so se 'url' for informado." }
      },
      required: ['message']
    }
  }
];

async function toolSendNotification(env, args) {
  const params = new URLSearchParams({
    token: env.PUSHOVER_TOKEN,
    user: env.PUSHOVER_USER,
    message: args.message
  });
  if (args.title) params.set('title', args.title);
  if (typeof args.priority === 'number') params.set('priority', String(args.priority));
  if (args.url) params.set('url', args.url);
  if (args.url_title) params.set('url_title', args.url_title);

  const res = await fetch(PUSHOVER_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });
  const data = await res.json();

  if (!res.ok || data.status !== 1) {
    // Pushover devolve detalhes do erro em data.errors (ex: token/user invalido, message vazia)
    const detail = Array.isArray(data.errors) ? data.errors.join(', ') : `HTTP ${res.status}`;
    throw new Error(`Pushover recusou o envio: ${detail}`);
  }
  return { enviado: true, request_id: data.request };
}

async function callTool(env, name, args) {
  switch (name) {
    case 'send_notification': return toolSendNotification(env, args);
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
      serverInfo: { name: 'alexcordeiro-pushover-mcp', version: '1.0.0' }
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
    if (!args || !args.message) {
      return jsonRpcResult(id, { content: [{ type: 'text', text: "O campo 'message' e obrigatorio." }], isError: true });
    }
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

    const oauth = await handleOAuth(request, env, 'MCP Pushover');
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
