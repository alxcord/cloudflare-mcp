import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import worker from "../src/worker.js";

const TOKEN = "chave-de-teste";
let kv, avisos, env;

// KV falso em memória e Pushover falso que só guarda os títulos
beforeEach(() => {
  mock.timers.reset();
  kv = new Map();
  avisos = [];
  env = {
    HEARTBEAT_TOKEN: TOKEN,
    PUSHOVER_TOKEN: "p",
    PUSHOVER_USER: "u",
    SITE_NOME: "Casa",
    LIMITE_MINUTOS: "10",
    HEARTBEAT: {
      get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null),
      put: async (k, v) => kv.set(k, v),
    },
  };
  globalThis.fetch = async (_url, opcoes) => {
    avisos.push(opcoes.body.get("title"));
    return new Response("{}");
  };
});

const relogio = (utc) => mock.timers.enable({ apis: ["Date"], now: Date.parse(utc) });
const pedir = (metodo, caminho, { chave = TOKEN, corpo } = {}) =>
  worker.fetch(
    new Request("https://heartbeat.teste" + caminho, {
      method: metodo,
      body: corpo,
      headers: { Authorization: `Bearer ${chave}`, "CF-Connecting-IP": "203.0.113.7" },
    }),
    env
  );
const estado = async () => (await pedir("GET", "/status")).json();

test("sem credencial ou com a chave errada responde 401", async () => {
  const semChave = await worker.fetch(new Request("https://heartbeat.teste/beat", { method: "POST" }), env);
  assert.equal(semChave.status, 401);
  assert.equal((await pedir("POST", "/beat", { chave: "errada" })).status, 401);
  assert.equal((await pedir("GET", "/status", { chave: "errada" })).status, 401);
  assert.equal(kv.size, 0);
});

test("batida sem corpo vale como sinal de vida", async () => {
  assert.equal(await (await pedir("POST", "/beat")).text(), "ok");
  const s = await estado();
  assert.ok(s.ultima);
  assert.equal(s.dados, null);
});

test("guarda os dados da batida e mantém a última leitura quando vem sem corpo", async () => {
  relogio("2026-12-29T12:00:00Z");
  const dados = { versao: "7.25.3", cpu: 4, memLivre: 80000000, extra: { perda: 0 } };
  await pedir("POST", "/beat", { corpo: JSON.stringify(dados) });
  mock.timers.setTime(Date.parse("2026-12-29T12:05:00Z"));
  await pedir("POST", "/beat");
  const s = await estado();
  assert.deepEqual(s.dados, dados);
  assert.equal(s.dadosEm, Date.parse("2026-12-29T12:00:00Z"));
  assert.equal(s.ultima, Date.parse("2026-12-29T12:05:00Z"));
});

test("corpo inválido, lista ou grande demais não derruba a batida", async () => {
  for (const corpo of ["{quebrado", "[1,2]", "x".repeat(5000)]) {
    assert.equal((await pedir("POST", "/beat", { corpo })).status, 200);
  }
  assert.equal((await estado()).dados, null);
});

test("avisa uma vez quando cai e de novo quando volta", async () => {
  relogio("2026-12-29T12:00:00Z");
  await pedir("POST", "/beat");

  mock.timers.setTime(Date.parse("2026-12-29T12:10:00Z"));
  await worker.scheduled({}, env); // exatamente no limite: ainda não avisa
  assert.deepEqual(avisos, []);

  mock.timers.setTime(Date.parse("2026-12-29T12:15:00Z"));
  await worker.scheduled({}, env);
  await worker.scheduled({}, env); // não repete
  assert.deepEqual(avisos, ["Casa: rede fora do ar"]);
  assert.equal((await estado()).fora, true);

  mock.timers.setTime(Date.parse("2026-12-29T12:40:00Z"));
  await pedir("POST", "/beat");
  assert.deepEqual(avisos, ["Casa: rede fora do ar", "Casa: rede voltou"]);
  assert.equal((await estado()).fora, false);
});

test("cron sem nenhuma batida não avisa", async () => {
  await worker.scheduled({}, env);
  assert.deepEqual(avisos, []);
});

test("rota desconhecida responde 404", async () => {
  assert.equal((await pedir("GET", "/outra")).status, 404);
});

test("aparelho: uma falha isolada não avisa, duas seguidas avisam, e avisa quando volta", async () => {
  relogio("2026-12-29T12:00:00Z");
  const batida = (dispositivos) => pedir("POST", "/beat", { corpo: JSON.stringify({ dispositivos }) });

  await batida({ deco: true, servidor: true });
  await batida({ deco: true, servidor: false }); // falha isolada
  await batida({ deco: true, servidor: true });
  assert.deepEqual(avisos, []);

  mock.timers.setTime(Date.parse("2026-12-29T12:20:00Z"));
  await batida({ deco: true, servidor: false });
  mock.timers.setTime(Date.parse("2026-12-29T12:25:00Z"));
  await batida({ deco: true, servidor: false });
  await batida({ deco: true, servidor: false }); // não repete
  assert.deepEqual(avisos, ["Casa: aparelhos da rede"]);
  assert.equal((await estado()).dispositivos.servidor.falhas, 3);

  mock.timers.setTime(Date.parse("2026-12-29T12:50:00Z"));
  await batida({ deco: true, servidor: true });
  assert.equal(avisos.length, 2);
  assert.deepEqual((await estado()).dispositivos.servidor, { falhas: 0, caiuEm: null });
});

test("aparelho fora da lista sai do estado e valor que não é booleano é ignorado", async () => {
  await pedir("POST", "/beat", { corpo: JSON.stringify({ dispositivos: { deco: true, velho: true } }) });
  await pedir("POST", "/beat", { corpo: JSON.stringify({ dispositivos: { deco: "sim" } }) });
  assert.deepEqual((await estado()).dispositivos, {});
  assert.deepEqual(avisos, []);
});

test("batida sem lista de aparelhos mantém o estado deles", async () => {
  await pedir("POST", "/beat", { corpo: JSON.stringify({ dispositivos: { deco: false } }) });
  await pedir("POST", "/beat");
  assert.equal((await estado()).dispositivos.deco.falhas, 1);
});
