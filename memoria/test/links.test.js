// Testes do POST /api/links. Usa o SQLite do Node no lugar do D1.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

// Imita só a parte do D1 que o Worker usa.
function criarD1() {
  const db = new DatabaseSync(':memory:');
  const prepare = (sql) => {
    let binds = [];
    const stmt = {
      bind: (...b) => { binds = b; return stmt; },
      first: async () => db.prepare(sql).get(...binds) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...binds) }),
      run: async () => ({ meta: { changes: db.prepare(sql).run(...binds).changes } })
    };
    return stmt;
  };
  return { prepare, batch: async (lista) => { for (const s of lista) await s.run(); } };
}

// Os testes não acessam a internet: cada um diz o que o "site" responde.
let responder = () => new Response('', { status: 404 });
globalThis.fetch = async (url) => responder(String(url));
beforeEach(() => { responder = () => new Response('', { status: 404 }); });

async function criarEnv() {
  const env = { DB: criarD1(), API_TOKEN: 'token-geral', LINKS_TOKEN: 'token-links' };
  await chamar(env, '/api/init', 'POST', 'token-geral');
  return env;
}

async function chamar(env, rota, method, token, body) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const req = new Request(`https://exemplo.test${rota}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, dados: await res.json() };
}
const salvar = (env, body) => chamar(env, '/api/links', 'POST', 'token-links', body);

test('recusa sem token, com token errado e sem secret configurado', async () => {
  const env = await criarEnv();
  const body = { link: 'https://a.test' };
  assert.equal((await chamar(env, '/api/links', 'POST', null, body)).status, 401);
  assert.equal((await chamar(env, '/api/links', 'POST', 'token-geral', body)).status, 401);
  delete env.LINKS_TOKEN;
  assert.equal((await chamar(env, '/api/links', 'POST', 'undefined', body)).status, 401);
});

test('LINKS_TOKEN não lê nem apaga o grafo', async () => {
  const env = await criarEnv();
  assert.equal((await chamar(env, '/api/nodes', 'GET', 'token-links')).status, 401);
  assert.equal((await chamar(env, '/api/nodes/1', 'DELETE', 'token-links')).status, 401);
  assert.equal((await chamar(env, '/api/links', 'GET', 'token-links')).status, 405);
});

test('grava link novo com tags normalizadas', async () => {
  const env = await criarEnv();
  const r = await salvar(env, {
    link: 'https://a.test/v?id=1', titulo: 'Vídeo', descricao: 'Aspas "e"\nlinha', tags: 'Impressão 3D, #Gato, gato'
  });
  assert.equal(r.status, 201);
  assert.equal(r.dados.nome, 'Vídeo');
  assert.deepEqual(r.dados.atributos, {
    url: 'https://a.test/v?id=1', descricao: 'Aspas "e"\nlinha', tags: 'impressao-3d, gato', status: 'nao_lido'
  });
});

test('sem título usa o texto compartilhado e, na falta dele, a URL', async () => {
  const env = await criarEnv();
  assert.equal((await salvar(env, { link: 'Veja isto https://a.test/1' })).dados.nome, 'Veja isto');
  assert.equal((await salvar(env, { link: 'https://a.test/2' })).dados.nome, 'https://a.test/2');
});

test('mesma URL completa o registro e preserva o resto', async () => {
  const env = await criarEnv();
  const um = await salvar(env, { link: 'https://a.test', titulo: 'A', descricao: 'original' });
  const dois = await salvar(env, { link: 'https://a.test', titulo: 'Outro', tags: 'x' });
  assert.equal(dois.status, 200);
  assert.equal(dois.dados.id, um.dados.id);
  assert.equal(dois.dados.atributos.descricao, 'original');
  assert.equal(dois.dados.atributos.tags, 'x');
});

test('título repetido com outra URL não sobrescreve', async () => {
  const env = await criarEnv();
  await salvar(env, { link: 'https://a.test/1', titulo: 'Igual' });
  assert.equal((await salvar(env, { link: 'https://a.test/2', titulo: 'Igual' })).status, 201);
  assert.equal((await chamar(env, '/api/nodes?tipo=link', 'GET', 'token-geral')).dados.total, 2);
});

test('recusa JSON inválido e texto sem link', async () => {
  const env = await criarEnv();
  assert.equal((await salvar(env, null)).status, 400);
  assert.equal((await salvar(env, { link: 'sem link' })).status, 400);
});

test('TikTok: segue o link curto e guarda legenda, autor e hashtags', async () => {
  const env = await criarEnv();
  const final = 'https://www.tiktok.com/@fulano/video/123';
  const pedidos = [];
  responder = (url) => {
    pedidos.push(url);
    if (url.includes('/oembed')) {
      return Response.json({
        title: 'Poses de calistenia #Treino #calistenia', author_name: 'Fulano',
        author_url: 'https://www.tiktok.com/@fulano', provider_name: 'TikTok'
      });
    }
    const res = new Response('');
    Object.defineProperty(res, 'url', { value: `${final}?_t=rastreio` });
    return res;
  };
  const r = await salvar(env, { link: 'https://vt.tiktok.com/abc/', descricao: 'fazer depois #pernas' });
  assert.equal(r.dados.nome, 'Poses de calistenia');
  assert.equal(pedidos[1], `https://www.tiktok.com/oembed?url=${encodeURIComponent(final)}`);
  assert.deepEqual(r.dados.atributos, {
    url: 'https://vt.tiktok.com/abc/', url_final: final,
    legenda: 'Poses de calistenia #Treino #calistenia', autor: 'Fulano',
    autor_url: 'https://www.tiktok.com/@fulano', origem: 'tiktok', midia: 'video', perfil: '@fulano', marcador: 'completo',
    hashtags: 'treino, calistenia', descricao: 'fazer depois', tags: 'pernas', status: 'nao_lido'
  });
});

test('página comum: título e resumo vêm das meta tags', async () => {
  const env = await criarEnv();
  responder = () => new Response(
    '<title>Reserva</title><meta property="og:title" content="Caf&#233; &amp; c&#xF3;digo">' +
    '<meta name="description" content="Um artigo">',
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
  const r = await salvar(env, { link: 'https://a.test/artigo' });
  assert.equal(r.dados.nome, 'Café & código');
  assert.equal(r.dados.atributos.legenda, 'Um artigo');
});

test('falha no site não impede de salvar', async () => {
  const env = await criarEnv();
  responder = () => { throw new Error('fora do ar'); };
  const r = await salvar(env, { link: 'https://vt.tiktok.com/abc/' });
  assert.equal(r.status, 201);
  assert.equal(r.dados.nome, 'https://vt.tiktok.com/abc/');
});

// Simula o TikTok atual: o oEmbed responde sem legenda nem autor
function tiktokSemLegenda(embed) {
  return (url) => {
    if (url.includes('/oembed')) return Response.json({ provider_name: 'TikTok' });
    if (url.includes('/embed/v2/')) return new Response(embed);
    return new Response('');
  };
}
const VIDEO = 'https://www.tiktok.com/@fulano/video/123';

test('TikTok: busca a legenda na página de incorporação', async () => {
  const env = await criarEnv();
  const estado = { source: { data: { '/embed/v2/123': { videoData: {
    itemInfos: { id: '123', text: 'Treino de barra #calistenia' },
    authorInfos: { uniqueId: 'fulano', nickName: 'Fulano' }
  } } } } };
  responder = tiktokSemLegenda(
    `<script id="__FRONTITY_CONNECT_STATE__" type="application/json">${JSON.stringify(estado)}</script>`
  );
  const r = await salvar(env, { link: VIDEO });
  assert.equal(r.dados.nome, 'Treino de barra');
  assert.equal(r.dados.atributos.autor, 'Fulano');
  assert.equal(r.dados.atributos.marcador, 'completo');
});

test('TikTok sem legenda: marca como incompleto', async () => {
  const env = await criarEnv();
  responder = tiktokSemLegenda('<html></html>');
  const r = await salvar(env, { link: VIDEO, descricao: 'treino #calistenia' });
  assert.equal(r.dados.nome, 'Vídeo de @fulano');
  assert.equal(r.dados.atributos.origem, 'tiktok');
  assert.equal(r.dados.atributos.midia, 'video');
  assert.equal(r.dados.atributos.marcador, 'incompleto');
  assert.equal(r.dados.atributos.descricao, 'treino');
});

test('sem descrição o campo fica vazio, e reenviar em branco não apaga', async () => {
  const env = await criarEnv();
  assert.equal((await salvar(env, { link: 'https://a.test/1', descricao: '' })).dados.atributos.descricao, '');
  await salvar(env, { link: 'https://a.test/1', descricao: 'minha nota' });
  const r = await salvar(env, { link: 'https://a.test/1', descricao: '' });
  assert.equal(r.dados.atributos.descricao, 'minha nota');
});

test('debug registra os passos; sem debug não grava diagnóstico', async () => {
  const env = await criarEnv();
  responder = tiktokSemLegenda('<title>Bloqueado</title><script id="outro"></script>');
  assert.equal((await salvar(env, { link: VIDEO })).dados.atributos.diagnostico, undefined);
  const r = await salvar(env, { link: VIDEO, debug: 'true' });
  assert.match(r.dados.atributos.diagnostico, /oembed: status 200/);
  assert.match(r.dados.atributos.diagnostico, /bloco de dados não/);
  assert.match(r.dados.atributos.diagnostico, /título "Bloqueado", scripts \[outro\]/);
});
