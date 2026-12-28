// Interpreta as linhas do log do MikroTik e monta os textos guardados no B2.
//
// Formato dos arquivos (TSV, sempre começando por IP e domínio):
//   lotes/ e horas/  ip, domínio, quando, tipos, total
//   dias/            ip, domínio, total, primeira, última
//                    (a primeira linha do arquivo lista as horas já somadas)

const HORA_MS = 3600_000;
const DIA_MS = 24 * HORA_MS;
const MARCA_HORAS = "#horas ";

// Exemplo: "2026-12-28 13:04:05 query from 192.168.0.46: #123 exemplo.com. A"
const CONSULTA = /query from ([0-9a-f.:]+?):?\s+#\d+\s+(\S+)\s+(\S.*?)\s*$/i;
const DATA_HORA = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/;
const SO_HORA = /^(\d{2}:\d{2}:\d{2})/;

/** O RouterOS mostra tipos que não conhece como "UNKNOWN (65)"; o 65 é HTTPS. */
function nomeDoTipo(tipo) {
  const numero = tipo.match(/^UNKNOWN \((\d+)\)$/i)?.[1];
  if (!numero) return tipo;
  return numero === "65" ? "HTTPS" : `TYPE${numero}`;
}

/** Horário local em milissegundos (como se fosse UTC, para usar toISOString). */
export function agoraLocal(env, agora = Date.now()) {
  return agora + Number(env.FUSO_HORAS ?? -3) * HORA_MS;
}

/** "2026-12-28 13:04:05" a partir do horário local em milissegundos. */
export function formatar(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Horário da linha. Sem data legível, ou longe demais do real, vale a chegada. */
function lerHorario(linha, chegada) {
  let ms = NaN;
  const completo = linha.match(DATA_HORA);
  if (completo) {
    ms = Date.parse(`${completo[1]}T${completo[2]}Z`);
  } else {
    const hora = linha.match(SO_HORA);
    if (hora) {
      ms = Date.parse(`${formatar(chegada).slice(0, 10)}T${hora[1]}Z`);
      // "23:59" recebido à 00:01 é do dia anterior
      if (ms > chegada + 5 * 60_000) ms -= DIA_MS;
    }
  }
  // Relógio errado (por exemplo, 1970 logo depois de ligar)
  return Math.abs(chegada - ms) < 2 * DIA_MS ? ms : chegada;
}

/**
 * Pasta "AAAA-MM-DD/HH" onde a linha é guardada. É a hora da consulta, exceto se
 * essa hora já pode ter sido fechada pelo cron: aí vai para a hora da chegada,
 * mantendo o horário real na linha.
 */
function pastaDaHora(quando, chegada) {
  const pasta = (ms) => formatar(ms).slice(0, 13).replace(" ", "/");
  const daConsulta = pasta(quando);
  const daChegada = pasta(chegada);
  const virouAgora = daConsulta === pasta(chegada - HORA_MS) && chegada % HORA_MS < 10 * 60_000;
  return virouAgora ? daConsulta : daChegada;
}

/**
 * Converte o texto recebido em { pasta: texto TSV }. Repetições do mesmo aparelho
 * e domínio no lote viram uma linha só, com o total e o primeiro horário.
 */
export function interpretarLote(texto, chegada) {
  const pastas = new Map();
  let consultas = 0;
  let ignoradas = 0;

  for (const linha of texto.split("\n")) {
    if (!linha.trim()) continue;
    const achado = linha.match(CONSULTA);
    if (!achado) {
      ignoradas++;
      continue;
    }
    consultas++;
    const ip = achado[1].toLowerCase();
    const dominio = achado[2].toLowerCase().replace(/\.$/, "") || ".";
    const tipo = nomeDoTipo(achado[3]);
    const quando = lerHorario(linha.trim(), chegada);
    const pasta = pastaDaHora(quando, chegada);

    if (!pastas.has(pasta)) pastas.set(pasta, new Map());
    const grupos = pastas.get(pasta);
    const chave = `${ip}\t${dominio}`;
    const grupo = grupos.get(chave);
    if (!grupo) {
      grupos.set(chave, { ip, dominio, quando, tipos: new Set([tipo]), total: 1 });
    } else {
      grupo.total++;
      grupo.tipos.add(tipo);
      grupo.quando = Math.min(grupo.quando, quando);
    }
  }

  const arquivos = {};
  for (const [pasta, grupos] of pastas) {
    const linhas = [...grupos.values()].map((g) =>
      [g.ip, g.dominio, formatar(g.quando), [...g.tipos].join(","), g.total].join("\t")
    );
    arquivos[pasta] = linhas.join("\n") + "\n";
  }
  return { arquivos, consultas, ignoradas };
}

/** Horas que já foram somadas no resumo do dia. */
export function horasSomadas(textoDia) {
  if (!textoDia.startsWith(MARCA_HORAS)) return new Set();
  return new Set(textoDia.slice(MARCA_HORAS.length, textoDia.indexOf("\n")).split(",").filter(Boolean));
}

/**
 * Soma o arquivo de uma hora no resumo do dia e devolve o novo texto.
 * As colunas são achadas por posição, sem split, para gastar menos CPU.
 */
export function somarNoDia(textoDia, textoHora, hora) {
  const horas = horasSomadas(textoDia).add(hora);
  const novos = new Map(); // "ip\tdomínio" -> { total, primeira, ultima }, só desta hora

  for (const linha of filtrarLinhas(textoHora)) {
    const fimChave = linha.indexOf("\t", linha.indexOf("\t") + 1);
    const chave = linha.slice(0, fimChave);
    const quando = linha.slice(fimChave + 1, fimChave + 20);
    const total = Number(linha.slice(linha.lastIndexOf("\t") + 1));
    const item = novos.get(chave);
    if (!item) {
      novos.set(chave, { total, primeira: quando, ultima: quando });
    } else {
      item.total += total;
      if (quando < item.primeira) item.primeira = quando;
      if (quando > item.ultima) item.ultima = quando;
    }
  }

  // Linhas do resumo que não mudaram são copiadas como estão
  const linhas = filtrarLinhas(textoDia).map((linha) => {
    const fimChave = linha.indexOf("\t", linha.indexOf("\t") + 1);
    const chave = linha.slice(0, fimChave);
    const novo = novos.get(chave);
    if (!novo) return linha;
    novos.delete(chave);
    const [total, primeira, ultima] = linha.slice(fimChave + 1).split("\t");
    return montarResumo(chave, {
      total: Number(total) + novo.total,
      primeira: novo.primeira < primeira ? novo.primeira : primeira,
      ultima: novo.ultima > ultima ? novo.ultima : ultima,
    });
  });
  for (const [chave, novo] of novos) linhas.push(montarResumo(chave, novo));

  return `${MARCA_HORAS}${[...horas].sort().join(",")}\n${linhas.join("\n")}\n`;
}

const montarResumo = (chave, r) => `${chave}\t${r.total}\t${r.primeira}\t${r.ultima}`;

/**
 * Linhas do arquivo que casam com o IP (exato) e o domínio (trecho).
 * Procura direto no texto e só separa em colunas as linhas candidatas, porque o
 * plano gratuito do Workers dá 10 ms de CPU por chamada.
 */
export function filtrarLinhas(texto, { ip, dominio } = {}) {
  if (!ip && !dominio) return texto.split("\n").filter((l) => l && !l.startsWith("#"));

  const procurado = ip ? `${ip}\t` : dominio;
  const linhas = [];
  let pos = texto.indexOf(procurado);
  while (pos >= 0) {
    const inicio = texto.lastIndexOf("\n", pos) + 1;
    let fim = texto.indexOf("\n", pos);
    if (fim < 0) fim = texto.length;
    const linha = texto.slice(inicio, fim);
    // Confere as colunas: o trecho pode ter casado com outra parte da linha
    const [ipLinha, dominioLinha] = linha.split("\t", 2);
    if ((!ip || ipLinha === ip) && (!dominio || dominioLinha?.includes(dominio))) linhas.push(linha);
    pos = texto.indexOf(procurado, fim);
  }
  return linhas;
}
