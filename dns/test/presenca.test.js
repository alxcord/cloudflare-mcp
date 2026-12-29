// Usa o SQLite do Node no lugar do D1
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { consultarPresenca, gravarPresenca } from "../src/presenca.js";

/** Imita só o que presenca.js usa do D1. */
function d1Falso() {
  const db = new DatabaseSync(":memory:");
  const preparar = (sql, args = []) => ({
    bind: (...novos) => preparar(sql, novos),
    // Parâmetros numerados (?1, ?2) entram por nome no SQLite do Node
    _params: () => (args.length ? [Object.fromEntries(args.map((v, i) => [`?${i + 1}`, v]))] : []),
    async run() { db.prepare(sql).run(...this._params()); },
    async all() { return { results: db.prepare(sql).all(...this._params()).map((l) => ({ ...l })) }; },
  });
  return { prepare: preparar, batch: async (lista) => { for (const c of lista) await c.run(); } };
}

const agora = Date.parse("2026-01-02T12:00:00Z");

test("fecha o período aberto e não duplica no reenvio", async () => {
  const env = { PRESENCA: d1Falso() };
  await gravarPresenca(env, "pc", "2026-01-01 18:00:00,ligou\n");
  const eventos = "2026-01-01 18:00:00,ligou\n2026-01-02 01:30:00,desligou\n";
  await gravarPresenca(env, "pc", eventos);
  await gravarPresenca(env, "pc", eventos);

  const r = await consultarPresenca(env, { inicio: "2026-01-01" }, agora);
  assert.equal(r.periodos.length, 1);
  // Desligou de madrugada: conta no dia anterior
  assert.deepEqual(r.dias, [
    { pc: "pc", dia: "2026-01-01", ligou: "2026-01-01 18:00:00", desligou: "2026-01-02 01:30:00", horas: 7.5 },
  ]);
});

test("computador ainda ligado e linha cortada no começo", async () => {
  const env = { PRESENCA: d1Falso() };
  await gravarPresenca(env, "pc", "0:00,desligou\n2026-01-02 10:00:00,ligou\n");
  const [dia] = (await consultarPresenca(env, { inicio: "2026-01-02" }, agora)).dias;
  assert.equal(dia.desligou, null);
  assert.equal(dia.horas, 2);
});
