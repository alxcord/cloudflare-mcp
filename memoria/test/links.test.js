// Testes do POST /api/links. Usa o SQLite do Node no lugar do D1.
import { test } from 'node:test';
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
