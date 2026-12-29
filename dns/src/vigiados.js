// Aparelhos que o MikroTik vigia, guardados no B2, uma linha "nome,alerta,IP[,IP]",
// com alerta "sim" ou "nao". Todos têm os horários registrados.
// O mesmo texto vai para o roteador, que só lê os campos e nunca executa o que recebe.

import { B2 } from "./b2.js";

const ARQUIVO = "config/vigiados.txt";
const NOME = /^[a-z0-9-]{1,30}$/;
const IP = /^(\d{1,3}\.){3}\d{1,3}$/;

/** Map de nome para { alerta, ips }. Vazio se o arquivo ainda não existe. */
export async function lerVigiados(env) {
  const linhas = (await new B2(env).ler(ARQUIVO)).split("\n").filter((l) => l && !l.startsWith("#"));
  return new Map(linhas.map((linha) => {
    const [nome, alerta, ...ips] = linha.split(",");
    return [nome, { alerta: alerta === "sim", ips }];
  }));
}

function paraTexto(vigiados) {
  return [...vigiados]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([nome, { alerta, ips }]) => `${[nome, alerta ? "sim" : "nao", ...ips].join(",")}\n`)
    .join("");
}

/** Lista para o MikroTik. A linha "#fim" confirma que a resposta chegou inteira. */
export async function listaVigiados(env) {
  return `${paraTexto(await lerVigiados(env))}#fim\n`;
}

/** Confere um item antes de gravar. */
function limpar({ nome, alerta, ips }) {
  const limpo = String(nome ?? "").trim().toLowerCase();
  if (!NOME.test(limpo)) throw new Error(`nome inválido (use letras, números e hífen): ${nome}`);
  const lista = (ips ?? []).map((ip) => String(ip).trim());
  if (!lista.length) return [limpo, null]; // sem IP: remover
  const errado = lista.find((ip) => !IP.test(ip));
  if (errado) throw new Error(`IP inválido: ${errado}`);
  return [limpo, { alerta: alerta === true, ips: lista }];
}

/** Aplica várias alterações numa gravação só. Se um item estiver errado, nada é gravado. */
export async function salvarVigiados(env, alteracoes) {
  if (!Array.isArray(alteracoes) || !alteracoes.length) throw new Error("informe ao menos um aparelho");
  const limpas = alteracoes.map(limpar);
  const vigiados = await lerVigiados(env);
  for (const [nome, dados] of limpas) {
    if (dados) vigiados.set(nome, dados);
    else vigiados.delete(nome);
  }
  await new B2(env).gravar(ARQUIVO, paraTexto(vigiados));
  return vigiados;
}
