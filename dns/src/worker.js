/**
 * mcp-dns
 *
 * Guarda no Backblaze B2 as consultas DNS que o MikroTik da casa envia e
 * responde sobre o histórico por MCP.
 *
 * Rotas:
 *   POST /ingest  linhas do log, em texto (Authorization: Bearer INGEST_TOKEN)
 *   POST /presenca?pc=nome  eventos ligou/desligou (Authorization: Bearer INGEST_TOKEN)
 *   GET  /vigiados  aparelhos que o MikroTik vigia (Authorization: Bearer NOMES_TOKEN)
 *   GET  /nomes   nomes dos aparelhos para o MikroTik (Authorization: Bearer NOMES_TOKEN)
 *   POST /mcp     consulta pelo Claude (login com a conta Google)
 *   demais        OAuth, ver acesso.js
 */

import { atenderOauth, barrarConsulta, podeGravar, podeLerNomes } from "./acesso.js";
import { listaParaDns } from "./dispositivos.js";
import { listaVigiados } from "./vigiados.js";
import { compactar, gravarLote } from "./historico.js";
import { responder } from "./mcp.js";
import { gravarPresenca } from "./presenca.js";

const MAX_LOTE = 100_000; // caracteres; o MikroTik manda até 64 KB

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/ingest" && request.method === "POST") return await receberLote(request, env);
      if (url.pathname === "/presenca" && request.method === "POST") return await receberPresenca(request, env, url);
      if (url.pathname === "/vigiados" && request.method === "GET") return await enviarLista(request, env, listaVigiados);
      if (url.pathname === "/nomes" && request.method === "GET") return await enviarLista(request, env, listaParaDns);
      if (url.pathname === "/mcp") return await atenderMcp(request, env, url);
      return (await atenderOauth(request, env, url)) || new Response("nao encontrado", { status: 404 });
    } catch (erro) {
      // Só a mensagem: o conteúdo do log de DNS nunca vai para o log do Worker
      console.error(url.pathname, erro.message);
      return new Response("erro interno", { status: 500 });
    }
  },

  // Cron: fecha as horas pendentes
  async scheduled(evento, env) {
    await compactar(env);
  },
};

async function receberLote(request, env) {
  if (!(await podeGravar(request, env))) return new Response("nao autorizado", { status: 401 });
  if (Number(request.headers.get("Content-Length")) > MAX_LOTE) return new Response("lote grande demais", { status: 413 });
  const texto = await request.text();
  if (texto.length > MAX_LOTE) return new Response("lote grande demais", { status: 413 });
  return Response.json(await gravarLote(env, texto));
}

async function receberPresenca(request, env, url) {
  if (!(await podeGravar(request, env))) return new Response("nao autorizado", { status: 401 });
  const pc = url.searchParams.get("pc") || "";
  if (!/^[a-z0-9-]{1,40}$/i.test(pc)) return new Response("informe ?pc=nome", { status: 400 });
  const texto = await request.text();
  if (texto.length > MAX_LOTE) return new Response("lote grande demais", { status: 413 });
  return Response.json(await gravarPresenca(env, pc, texto));
}

// Listas de leitura para o MikroTik, todas com a chave que só lê
async function enviarLista(request, env, montar) {
  if (!(await podeLerNomes(request, env))) return new Response("nao autorizado", { status: 401 });
  return new Response(await montar(env));
}

async function atenderMcp(request, env, url) {
  const barrado = await barrarConsulta(request, env, url);
  if (barrado) return barrado;
  if (request.method !== "POST") return new Response("use POST", { status: 405, headers: { Allow: "POST" } });

  const mensagem = await request.json().catch(() => null);
  if (!mensagem) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } }, { status: 400 });
  const resposta = await responder(env, mensagem);
  return resposta ? Response.json(resposta) : new Response(null, { status: 202 });
}
