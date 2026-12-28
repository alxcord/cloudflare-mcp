import assert from "node:assert/strict";
import { test } from "node:test";
import { filtrarLinhas, horasSomadas, interpretarLote, somarNoDia } from "../src/registros.js";

const chegada = Date.parse("2026-12-28T14:02:00Z"); // horário local
const linha = (hora, ip, dominio, tipo = "A") => `2026-12-28 ${hora} query from ${ip}: #12 ${dominio}. ${tipo}`;

test("agrupa repetições e soma os tipos", () => {
  const r = interpretarLote(
    [linha("14:01:09", "192.168.0.46", "Exemplo.com", "AAAA"), linha("14:01:05", "192.168.0.46", "exemplo.com")].join("\n"),
    chegada
  );
  assert.deepEqual(r.arquivos, { "2026-12-28/14": "192.168.0.46\texemplo.com\t2026-12-28 14:01:05\tAAAA,A\t2\n" });
  assert.equal(r.consultas, 2);
});

test("aceita prefixo no texto, IPv6 e só a hora; ignora o que não é consulta", () => {
  const r = interpretarLote(
    "14:01:00 DNS: query from fe80::1: #5194 a.com. HTTPS\r\n14:01:00 done query: #5194 a.com 1.2.3.4\n\n", chegada
  );
  assert.equal(r.arquivos["2026-12-28/14"], "fe80::1\ta.com\t2026-12-28 14:01:00\tHTTPS\t1\n");
  assert.equal(r.ignoradas, 1);
});

test("linhas como o RouterOS 7.25.3 escreve", () => {
  const r = interpretarLote(
    "2026-12-28 14:01:58 query from 10.0.2.2: #3 a2.exemplo.com. UNKNOWN (65)\n" +
    "2026-12-28 14:01:58 done query: #3 dns name exists, but no appropriate record\n", chegada
  );
  assert.equal(r.arquivos["2026-12-28/14"], "10.0.2.2\ta2.exemplo.com\t2026-12-28 14:01:58\tHTTPS\t1\n");
  assert.equal(r.ignoradas, 1);
});

test("virada da hora vai para a hora certa e atraso maior vai para a hora da chegada", () => {
  const r = interpretarLote(
    [linha("13:59:50", "192.168.0.1", "a.com"), linha("11:00:00", "192.168.0.1", "b.com")].join("\n"), chegada
  );
  assert.match(r.arquivos["2026-12-28/13"], /a\.com/);
  assert.match(r.arquivos["2026-12-28/14"], /b\.com\t2026-12-28 11:00:00/);
});

test("23:59 sem data, recebido à 00:01, é do dia anterior", () => {
  const r = interpretarLote("23:59:00 query from 10.0.0.1: #1 a.com. A", Date.parse("2026-12-28T00:01:00Z"));
  assert.match(r.arquivos["2026-12-27/23"], /2026-12-27 23:59:00/);
});

test("relógio errado usa a hora da chegada", () => {
  const r = interpretarLote("1970-01-02 00:00:10 query from 10.0.0.1: #1 a.com. A", chegada);
  assert.match(r.arquivos["2026-12-28/14"], /2026-12-28 14:02:00/);
});

test("soma as horas no resumo do dia", () => {
  let dia = somarNoDia("", "10.0.0.1\ta.com\t2026-12-28 14:00:00\tA\t2\n", "14");
  dia = somarNoDia(dia, "10.0.0.1\ta.com\t2026-12-28 13:00:00\tA\t3\n", "13");
  assert.equal(dia, "#horas 13,14\n10.0.0.1\ta.com\t5\t2026-12-28 13:00:00\t2026-12-28 14:00:00\n");
  assert.deepEqual([...horasSomadas(dia)], ["13", "14"]);
});

test("filtro não confunde IPs parecidos nem domínio com outras colunas", () => {
  const texto = "#horas 10\n10.0.0.4\ta.com\t1\tx\ty\n10.0.0.46\ta10.com\t1\tx\ty\n10.0.0.46\tb.com\t1\tx\ty\n10.0.0.5\ta.com\t1\tx\ty\n";
  assert.equal(filtrarLinhas(texto, { ip: "10.0.0.4" }).length, 1);
  assert.equal(filtrarLinhas(texto, { ip: "10.0.0.46" }).length, 2);
  assert.equal(filtrarLinhas(texto, { ip: "10.0.0.46", dominio: "b.com" }).length, 1);
  assert.equal(filtrarLinhas(texto, { dominio: "10" }).length, 1);
  assert.equal(filtrarLinhas(texto).length, 4);
  assert.equal(filtrarLinhas(texto, { ip: "10.0.0.9" }).length, 0);
  assert.equal(filtrarLinhas("110.0.0.4\ta.com\t1", { ip: "10.0.0.4" }).length, 0);
});
