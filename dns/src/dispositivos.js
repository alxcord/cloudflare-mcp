// Nomes dos aparelhos, guardados no mesmo bucket do B2, uma linha "IP nome" por aparelho.
// Dá para alterar pelo Claude (salvar_dispositivos) ou enviando o arquivo pelo painel do B2.

import { B2 } from "./b2.js";

const ARQUIVO = "config/dispositivos.txt";
const IP = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:.]+)$/;

/** Map de IP para nome. Vazio se o arquivo ainda não existe. */
export async function lerDispositivos(env) {
  const linhas = (await new B2(env).ler(ARQUIVO)).split("\n").map((l) => l.trim().split(/\s+/));
  return new Map(linhas.filter((p) => p.length >= 2).map(([ip, ...nome]) => [ip.toLowerCase(), nome.join(" ")]));
}

/** Transforma o nome em um rótulo de DNS: "TV da Sala" vira "tv-da-sala". */
function rotulo(nome) {
  return nome
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // tira os acentos
    .toLowerCase()
    .replace(/\.lan$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
}

/**
 * Lista para o MikroTik criar os nomes .lan: uma linha "IP rótulo" por aparelho IPv4.
 * A linha "#fim" confirma que a resposta chegou inteira.
 */
export async function listaParaDns(env) {
  const usados = new Set();
  let texto = "";
  for (const [ip, nome] of await lerDispositivos(env)) {
    let nomeDns = rotulo(nome);
    if (!nomeDns || ip.includes(":")) continue;
    // Nomes repetidos ganham o final do IP, para não apontar para dois lugares
    if (usados.has(nomeDns)) nomeDns += `-${ip.split(".").at(-1)}`;
    usados.add(nomeDns);
    texto += `${ip} ${nomeDns}\n`;
  }
  return `${texto}#fim\n`;
}

/**
 * Aplica várias alterações numa gravação só. Nome vazio remove o aparelho.
 * Tudo é conferido antes: se um item estiver errado, nada é gravado.
 */
export async function salvarDispositivos(env, alteracoes) {
  if (!Array.isArray(alteracoes) || !alteracoes.length) throw new Error("informe ao menos um aparelho");
  const limpas = alteracoes.map(({ ip, nome }) => {
    const ipLimpo = String(ip ?? "").trim().toLowerCase();
    if (!IP.test(ipLimpo)) throw new Error(`IP inválido: ${ip}`);
    // Junta espaços e quebras de linha, para um nome não virar outra linha do arquivo
    const nomeLimpo = String(nome ?? "").trim().replace(/\s+/g, " ");
    if (nomeLimpo.length > 60) throw new Error(`nome com mais de 60 letras: ${nomeLimpo}`);
    return [ipLimpo, nomeLimpo];
  });

  const dispositivos = await lerDispositivos(env);
  for (const [ip, nome] of limpas) {
    if (nome) dispositivos.set(ip, nome);
    else dispositivos.delete(ip);
  }
  const linhas = [...dispositivos]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([ip, nome]) => `${ip} ${nome}\n`);
  await new B2(env).gravar(ARQUIVO, linhas.join(""));
  return dispositivos;
}
