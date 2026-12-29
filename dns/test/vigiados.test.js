import test from "node:test";
import assert from "node:assert/strict";
import { listaVigiados, salvarVigiados } from "../src/vigiados.js";
import { ENV, ligarB2Falso } from "./b2-falso.js";

test("grava, remove e monta a lista do roteador", async () => {
  ligarB2Falso();
  await salvarVigiados(ENV, [
    { nome: "pc", ips: ["192.168.0.10", "192.168.0.11"] },
    { nome: "sala", alerta: true, ips: ["192.168.0.20"] },
  ]);
  assert.equal(await listaVigiados(ENV),
    "pc,nao,192.168.0.10,192.168.0.11\nsala,sim,192.168.0.20\n#fim\n");
  await salvarVigiados(ENV, [{ nome: "sala", ips: [] }]);
  assert.equal(await listaVigiados(ENV), "pc,nao,192.168.0.10,192.168.0.11\n#fim\n");
});

test("recusa nome com comando e IP inválido", async () => {
  ligarB2Falso();
  const item = { nome: "pc", ips: ["192.168.0.10"] };
  await assert.rejects(salvarVigiados(ENV, [{ ...item, nome: "x;/system reset" }]));
  await assert.rejects(salvarVigiados(ENV, [{ ...item, ips: ["AA:BB:CC:DD:EE:FF"] }]));
});
