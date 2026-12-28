// Gravação, compactação e consulta do histórico no B2.
//
// Pastas do bucket:
//   lotes/AAAA-MM-DD/HH/<chegada>.tsv  o que o MikroTik mandou (apagado pela regra do bucket)
//   horas/AAAA-MM-DD/HH.tsv            os lotes da hora juntos (detalhe)
//   dias/AAAA-MM-DD.tsv                total por aparelho e domínio (resumo)

import { B2 } from "./b2.js";
import {
  agoraLocal, filtrarLinhas, formatar, horasSomadas, interpretarLote, somarNoDia,
} from "./registros.js";

const HORA_MS = 3600_000;
const MARGEM_FECHAMENTO = 15 * 60_000; // espera o último lote da hora
const MAX_CHAMADAS = 45; // folga sobre as 50 do plano gratuito
const MAX_DIAS = 7; // cada dia tem centenas de KB, e a CPU é de 10 ms por chamada
const MAX_HORAS = 12;

const caminhoDia = (dia) => `dias/${dia}.tsv`;
const caminhoHora = (dia, hora) => `horas/${dia}/${hora}.tsv`;
const doisDigitos = (n) => String(n).padStart(2, "0");

/** Grava um lote recebido do MikroTik. */
export async function gravarLote(env, texto) {
  const chegada = agoraLocal(env);
  const { arquivos, consultas, ignoradas } = interpretarLote(texto, chegada);
  const b2 = new B2(env);
  const nome = `${formatar(chegada).replace(/\D/g, "")}-${crypto.randomUUID().slice(0, 8)}`;
  for (const [pasta, conteudo] of Object.entries(arquivos)) {
    await b2.gravar(`lotes/${pasta}/${nome}.tsv`, conteudo);
  }
  return { consultas, ignoradas };
}

/**
 * Chamado pelo cron. Cada execução faz um passo só, o mais antigo pendente, para
 * caber nos limites do plano gratuito:
 *   1. juntar os lotes de uma hora fechada em um arquivo de horas/
 *   2. somar esse arquivo no resumo do dia
 * Se um passo falhar, a próxima execução o refaz sem somar em dobro, porque a
 * hora só fica marcada na mesma gravação que leva a soma.
 */
export async function compactar(env) {
  const b2 = new B2(env);
  const agora = agoraLocal(env);

  for (const ms of [agora - 24 * HORA_MS, agora]) {
    const dia = formatar(ms).slice(0, 10);
    const lotes = await b2.listar(`lotes/${dia}/`);
    if (!lotes.length) continue;

    const juntas = await horasJuntas(b2, dia);
    const fechadas = [...new Set(lotes.map((l) => l.split("/")[2]))].sort().filter((h) => {
      const fim = Date.parse(`${dia}T${h}:00:00Z`) + HORA_MS;
      return agora >= fim + MARGEM_FECHAMENTO;
    });

    const paraJuntar = fechadas.find((h) => !juntas.has(h));
    if (paraJuntar) {
      const daHora = lotes.filter((l) => l.startsWith(`lotes/${dia}/${paraJuntar}/`));
      const cabem = MAX_CHAMADAS - b2.chamadas - 2; // 2 da gravação
      if (daHora.length > cabem) console.error(`${dia} ${paraJuntar}h: ${daHora.length} lotes, só ${cabem} cabem`);
      const textos = await Promise.all(daHora.slice(0, cabem).map((l) => b2.ler(l)));
      await b2.gravar(caminhoHora(dia, paraJuntar), textos.join(""));
      return { passo: "juntar", dia, hora: paraJuntar };
    }

    if (!fechadas.length) continue;
    const textoDia = await b2.ler(caminhoDia(dia));
    const somadas = horasSomadas(textoDia);
    const paraSomar = fechadas.find((h) => !somadas.has(h));
    if (paraSomar) {
      const textoHora = await b2.ler(caminhoHora(dia, paraSomar));
      await b2.gravar(caminhoDia(dia), somarNoDia(textoDia, textoHora, paraSomar));
      return { passo: "somar", dia, hora: paraSomar };
    }
  }
  return null;
}

/** Horas do dia que já têm arquivo em horas/. */
async function horasJuntas(b2, dia) {
  const nomes = await b2.listar(`horas/${dia}/`);
  return new Set(nomes.map((n) => n.split("/")[2].slice(0, 2)));
}

/** Totais por domínio, aparelho ou dia num período, a partir dos resumos diários. */
export async function resumir(env, { inicio, fim = inicio, ip, dominio, agrupar = "dominio", limite = 30 }) {
  if (!["dominio", "dispositivo", "dia"].includes(agrupar)) throw new Error("agrupar inválido");
  const dias = listarDias(inicio, fim);
  const textos = await lerTodos(env, dias.map(caminhoDia));
  const grupos = new Map();
  let total = 0;

  textos.forEach((texto, i) => {
    for (const linha of filtrarLinhas(texto, { ip, dominio })) {
      const [ipLinha, dominioLinha, quantidade, primeira, ultima] = linha.split("\t");
      const chave = { dominio: dominioLinha, dispositivo: ipLinha, dia: dias[i] }[agrupar];
      const grupo = grupos.get(chave);
      total += Number(quantidade);
      if (!grupo) {
        grupos.set(chave, { chave, total: Number(quantidade), primeira, ultima });
      } else {
        grupo.total += Number(quantidade);
        if (primeira < grupo.primeira) grupo.primeira = primeira;
        if (ultima > grupo.ultima) grupo.ultima = ultima;
      }
    }
  });

  const ordem = agrupar === "dia" ? (a, b) => (a.chave < b.chave ? -1 : 1) : (a, b) => b.total - a.total;
  return {
    total,
    grupos: grupos.size,
    diasSemDados: dias.filter((_, i) => !textos[i]),
    itens: [...grupos.values()].sort(ordem).slice(0, limite),
  };
}

/** Consultas de um dia, com horário. Inclui os lotes das horas ainda abertas. */
export async function detalhar(env, { data, horaInicio = 0, horaFim = 23, ip, dominio, limite = 100 }) {
  validarDia(data);
  if (![horaInicio, horaFim].every((h) => Number.isInteger(h) && h >= 0 && h <= 23) || horaFim < horaInicio) {
    throw new Error("horas inválidas: use de 0 a 23");
  }
  if (horaFim - horaInicio >= MAX_HORAS) throw new Error(`consulte no máximo ${MAX_HORAS} horas por vez`);

  const b2 = new B2(env);
  const juntas = await horasJuntas(b2, data);
  const agora = agoraLocal(env);
  const arquivos = [];
  for (let h = horaInicio; h <= horaFim; h++) {
    const hora = doisDigitos(h);
    if (juntas.has(hora)) {
      arquivos.push(caminhoHora(data, hora));
    } else if (abertaOuRecente(data, hora, agora)) {
      arquivos.push(...(await b2.listar(`lotes/${data}/${hora}/`)));
    }
  }

  // Se passar do limite de chamadas, ficam os arquivos mais recentes
  const lidos = arquivos.slice(-Math.max(MAX_CHAMADAS - b2.chamadas, 1));
  const textos = await Promise.all(lidos.map((a) => b2.ler(a)));
  const linhas = textos.flatMap((t) => filtrarLinhas(t, { ip, dominio })).map((linha) => {
    const [ipLinha, dominioLinha, quando, tipos, total] = linha.split("\t");
    return { ip: ipLinha, quando, dominio: dominioLinha, tipos, total: Number(total) };
  });
  linhas.sort((a, b) => (a.quando < b.quando ? 1 : -1));
  return { encontradas: linhas.length, arquivosDeFora: arquivos.length - lidos.length, itens: linhas.slice(0, limite) };
}

/** Horário (local) do último lote recebido hoje ou ontem, ou null. */
export async function ultimoLote(env) {
  const b2 = new B2(env);
  const agora = agoraLocal(env);
  for (const ms of [agora, agora - 24 * HORA_MS]) {
    const lotes = await b2.listar(`lotes/${formatar(ms).slice(0, 10)}/`);
    if (!lotes.length) continue;
    const nomes = lotes.map((l) => l.split("/")[3]).sort();
    const [, a, m, d, h, min, s] = nomes.at(-1).match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/);
    return `${a}-${m}-${d} ${h}:${min}:${s}`;
  }
  return null;
}

async function lerTodos(env, caminhos) {
  const b2 = new B2(env);
  await b2.entrar(); // entra uma vez só antes das leituras em paralelo
  return Promise.all(caminhos.map((c) => b2.ler(c)));
}

/** Os lotes só existem por alguns dias; horas antigas ou futuras não são listadas. */
function abertaOuRecente(dia, hora, agora) {
  const inicio = Date.parse(`${dia}T${hora}:00:00Z`);
  return inicio <= agora && agora - inicio < 26 * HORA_MS;
}

function validarDia(dia) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(dia || "") ? Date.parse(`${dia}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || formatar(ms).slice(0, 10) !== dia) throw new Error("data inválida: use AAAA-MM-DD");
  return ms;
}

function listarDias(inicio, fim) {
  const de = validarDia(inicio);
  const ate = validarDia(fim);
  const quantos = (ate - de) / (24 * HORA_MS) + 1;
  if (quantos < 1) throw new Error("o fim vem antes do início");
  if (quantos > MAX_DIAS) throw new Error(`consulte no máximo ${MAX_DIAS} dias por vez`);
  return Array.from({ length: quantos }, (_, i) => formatar(de + i * 24 * HORA_MS).slice(0, 10));
}
