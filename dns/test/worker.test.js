import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, mock, test } from "node:test";
import worker from "../src/worker.js";
import { esquecerSessao } from "../src/b2.js";
import { assinar, retornoPermitido } from "../src/acesso.js";
import { ENV, ligarB2Falso } from "./b2-falso.js";

const BASE = "https://mcp-dns.teste";
let b2;

beforeEach(() => {
  mock.timers.reset();
  esquecerSessao();
  b2 = ligarB2Falso();
});

const pedir = (caminho, opcoes) => worker.fetch(new Request(BASE + caminho, { redirect: "manual", ...opcoes }), ENV);
const enviar = (texto, chave = ENV.INGEST_TOKEN) =>
  pedir("/ingest", { method: "POST", body: texto, headers: { Authorization: `Bearer ${chave}` } });
const relogio = (utc) => mock.timers.enable({ apis: ["Date"], now: Date.parse(utc) });

async function ferramenta(nome, args = {}) {
  const token = await assinar(ENV, "acesso", { email: ENV.ALLOWED_EMAIL }, 60);
  const resposta = await pedir("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: nome, arguments: args } }),
  });
  const { result } = await resposta.json();
  return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
}

test("sem credencial ou com a chave trocada responde 401", async () => {
  assert.equal((await pedir("/ingest", { method: "POST", body: "x" })).status, 401);
  assert.equal((await enviar("x", "errada")).status, 401);
  const mcp = await pedir("/mcp", { method: "POST", body: "{}", headers: { Authorization: `Bearer ${ENV.INGEST_TOKEN}` } });
  assert.equal(mcp.status, 401);
  assert.match(mcp.headers.get("WWW-Authenticate"), /oauth-protected-resource/);
  assert.equal(b2.chamadas, 0);
});

test("grava, consulta a hora aberta, fecha a hora e consulta de novo", async () => {
  relogio("2026-12-28T17:01:00Z"); // 14:01 em Brasília
  const recebido = await enviar(
    "2026-12-28 13:59:00 query from 192.168.0.46: #1 netflix.com. A\n2026-12-28 14:00:30 query from 192.168.0.50: #2 a.com. A\n"
  );
  assert.deepEqual(await recebido.json(), { consultas: 2, ignoradas: 0 });

  const busca = { data: "2026-12-28", hora_inicio: 13, hora_fim: 14 };
  const antes = await ferramenta("consultar_dns", { ...busca, dispositivo: "pc-sala" });
  assert.deepEqual(antes.itens, [
    { dispositivo: "pc-sala", quando: "2026-12-28 13:59:00", dominio: "netflix.com", tipos: "A", total: 1 },
  ]);

  mock.timers.setTime(Date.parse("2026-12-28T17:20:00Z"));
  // Junta, soma e depois não tem mais o que fazer
  for (let i = 0; i < 4; i++) await worker.scheduled({}, ENV);
  assert.ok(b2.arquivos.has("horas/2026-12-28/13.tsv"));
  assert.ok(!b2.arquivos.has("horas/2026-12-28/14.tsv"));

  const depois = await ferramenta("consultar_dns", busca);
  assert.equal(depois.encontradas, 2);
  const resumo = await ferramenta("resumir_dns", { inicio: "2026-12-28", agrupar: "dispositivo" });
  assert.deepEqual(resumo.itens.map((i) => [i.chave, i.total]), [["pc-sala", 1]]);
  assert.equal((await ferramenta("situacao_dns")).ultimoLote, "2026-12-28 14:01:00");
});

test("refaz a hora se a gravação do resumo falhar", async () => {
  relogio("2026-12-28T16:30:00Z");
  await enviar("2026-12-28 13:29:00 query from 192.168.0.46: #1 a.com. A");
  mock.timers.setTime(Date.parse("2026-12-28T17:20:00Z"));
  await worker.scheduled({}, ENV); // junta
  b2.falharEnvio = 2;
  await assert.rejects(worker.scheduled({}, ENV));
  await worker.scheduled({}, ENV);
  assert.match(b2.arquivos.get("dias/2026-12-28.tsv"), /^#horas 13\n.*\ta\.com\t1\t/);
});

test("hora cheia cabe nas 50 chamadas do plano gratuito", async () => {
  relogio("2026-12-28T17:20:00Z");
  for (let i = 0; i < 30; i++) {
    b2.arquivos.set(`lotes/2026-12-28/13/202612281300${String(i).padStart(2, "0")}-x.tsv`, "10.0.0.1\ta.com\t2026-12-28 13:00:00\tA\t1\n");
  }
  b2.chamadas = 0;
  await ferramenta("consultar_dns", { data: "2026-12-28", hora_inicio: 3, hora_fim: 14 });
  assert.ok(b2.chamadas <= 50, `${b2.chamadas} chamadas`);
  b2.chamadas = 0;
  await worker.scheduled({}, ENV);
  assert.ok(b2.chamadas <= 50, `${b2.chamadas} chamadas`);
  assert.equal(b2.arquivos.get("horas/2026-12-28/13.tsv").split("\n").length, 31);
  b2.chamadas = 0;
  await ferramenta("consultar_dns", { data: "2026-12-28", hora_inicio: 3, hora_fim: 14 });
  assert.ok(b2.chamadas <= 50, `${b2.chamadas} chamadas`);
});

test("salva, renomeia e remove aparelhos numa gravação só", async () => {
  const r = await ferramenta("salvar_dispositivos", {
    dispositivos: [{ ip: "192.168.0.9", nome: " tv\nda sala " }, { ip: "192.168.0.46", nome: "pc-leo" }, { ip: "192.168.0.50", nome: "" }],
  });
  assert.deepEqual(r.dispositivos, { "192.168.0.46": "pc-leo", "192.168.0.9": "tv da sala" });
  assert.equal(b2.arquivos.get("config/dispositivos.txt"), "192.168.0.9 tv da sala\n192.168.0.46 pc-leo\n");
  assert.deepEqual((await ferramenta("situacao_dns")).dispositivos, r.dispositivos);

  // Um item errado cancela tudo
  const erro = await ferramenta("salvar_dispositivos", { dispositivos: [{ ip: "192.168.0.9", nome: "x" }, { ip: "tv", nome: "y" }] });
  assert.match(erro, /IP inválido/);
  assert.match(b2.arquivos.get("config/dispositivos.txt"), /tv da sala/);
});

test("entrega os nomes para o DNS só com a chave própria", async () => {
  const pedirNomes = (chave) => pedir("/nomes", { headers: { Authorization: `Bearer ${chave}` } });
  assert.equal((await pedirNomes(ENV.INGEST_TOKEN)).status, 401);
  assert.equal((await pedir("/nomes")).status, 401);
  assert.equal((await enviar("x", ENV.NOMES_TOKEN)).status, 401);

  b2.arquivos.set("config/dispositivos.txt",
    "192.168.0.9 TV da Sala\n192.168.0.10 Câmera.lan\n192.168.0.11 tv-da-sala\n192.168.0.12 ???\nfe80::1 celular\n");
  const resposta = await pedirNomes(ENV.NOMES_TOKEN);
  assert.equal(await resposta.text(), "192.168.0.9 tv-da-sala\n192.168.0.10 camera\n192.168.0.11 tv-da-sala-11\n#fim\n");
});

test("erros de uso voltam explicados", async () => {
  assert.match(await ferramenta("consultar_dns", { data: "2026-02-30", hora_inicio: 0, hora_fim: 1 }), /data inválida/);
  assert.match(await ferramenta("consultar_dns", { data: "2026-12-28", hora_inicio: 0, hora_fim: 12 }), /12 horas/);
  assert.match(await ferramenta("resumir_dns", { inicio: "2026-11-01", fim: "2026-12-28" }), /7 dias/);
  assert.match(await ferramenta("resumir_dns", { inicio: "2026-12-28", dispositivo: "geladeira" }), /não encontrado/);
});

test("só aceita retorno do Claude ou do localhost", async () => {
  assert.ok(retornoPermitido("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(retornoPermitido("http://localhost:3118/callback"));
  for (const ruim of ["https://claude.ai.mau.com/api/mcp/auth_callback", "https://mau.com/callback", "http://localhost@mau.com/callback", "http://localhost/outra", null]) {
    assert.ok(!retornoPermitido(ruim), String(ruim));
  }
  const r = await pedir("/authorize?response_type=code&code_challenge_method=S256&code_challenge=x&redirect_uri=https://mau.com/callback");
  assert.equal(r.status, 400);
});

test("login completo com o Google, renovação e recusa de outra conta", async () => {
  const verificador = "v".repeat(50);
  const retorno = "https://claude.ai/api/mcp/auth_callback";
  const entrar = async () => {
    const ida = await pedir(`/authorize?${new URLSearchParams({
      response_type: "code", client_id: "claude", redirect_uri: retorno, state: "abc",
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verificador).digest("base64url"),
    })}`);
    const state = new URL(ida.headers.get("Location")).searchParams.get("state");
    const caminho = `/auth/google/callback?code=g&state=${state}`;
    assert.equal((await pedir(caminho)).status, 400); // sem o cookie do navegador
    return pedir(caminho, { headers: { Cookie: ida.headers.get("Set-Cookie").split(";")[0] } });
  };
  const trocar = (campos) => pedir("/token", { method: "POST", body: new URLSearchParams(campos) });

  const volta = new URL((await entrar()).headers.get("Location"));
  assert.equal(volta.searchParams.get("state"), "abc");
  const code = volta.searchParams.get("code");
  const campos = { grant_type: "authorization_code", code, redirect_uri: retorno };
  assert.equal((await trocar({ ...campos, code_verifier: "errado" })).status, 400);
  const tokens = await (await trocar({ ...campos, code_verifier: verificador })).json();
  const lista = await pedir("/mcp", {
    method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal((await lista.json()).result.tools.length, 6);
  assert.equal((await trocar({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status, 200);
  assert.equal((await trocar({ grant_type: "refresh_token", refresh_token: tokens.access_token })).status, 400);

  b2.email = "outra@exemplo.com";
  assert.equal((await entrar()).status, 403);
  b2.email = ENV.ALLOWED_EMAIL;
  b2.emailVerificado = false;
  assert.equal((await entrar()).status, 403);
});
