// Períodos em que um computador ficou ligado, guardados no D1.
//
// O MikroTik manda o trecho final do seu arquivo de eventos, uma linha por mudança:
//   AAAA-MM-DD HH:MM:SS,ligou|desligou
// Reenviar as mesmas linhas não duplica nada: a chave é o computador e o início.

// Antes desta hora, o uso ainda conta como o dia anterior (desligar à 01h é "noite de ontem")
const VIRADA_DO_DIA = 5;
const HORA_MS = 3600_000;
const LINHA = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),(ligou|desligou)$/;

const CRIAR_TABELA = `CREATE TABLE IF NOT EXISTS periodos (
  pc TEXT NOT NULL, inicio TEXT NOT NULL, fim TEXT, PRIMARY KEY (pc, inicio))`;

/** Transforma as linhas de eventos em períodos. Um "desligou" sem "ligou" antes é ignorado. */
export function lerPeriodos(texto) {
  const periodos = [];
  let aberto = null;
  for (const linha of texto.split("\n")) {
    const [, quando, evento] = linha.trim().match(LINHA) || [];
    if (evento === "ligou") {
      aberto = { inicio: quando, fim: null };
      periodos.push(aberto);
    } else if (evento === "desligou" && aberto) {
      aberto.fim = quando;
      aberto = null;
    }
  }
  return periodos;
}

/** Grava os períodos recebidos, completando o fim dos que estavam abertos. */
export async function gravarPresenca(env, pc, texto) {
  const periodos = lerPeriodos(texto);
  if (periodos.length) {
    await env.PRESENCA.prepare(CRIAR_TABELA).run();
    const gravar = env.PRESENCA.prepare(
      `INSERT INTO periodos (pc, inicio, fim) VALUES (?1, ?2, ?3)
       ON CONFLICT (pc, inicio) DO UPDATE SET fim = COALESCE(excluded.fim, fim)`,
    );
    await env.PRESENCA.batch(periodos.map((p) => gravar.bind(pc, p.inicio, p.fim)));
  }
  return { periodos: periodos.length };
}

// Os horários são locais; tratá-los como UTC basta para fazer contas entre eles
const emMs = (texto) => Date.parse(`${texto.replace(" ", "T")}Z`);
const emTexto = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** Agrupa os períodos por dia: quando ligou primeiro, desligou por último e quantas horas. */
export function resumirDias(periodos, agora) {
  const dias = new Map();
  for (const { pc, inicio, fim } of periodos) {
    const dia = emTexto(emMs(inicio) - VIRADA_DO_DIA * HORA_MS).slice(0, 10);
    const chave = `${pc} ${dia}`;
    const d = dias.get(chave) || { pc, dia, ligou: inicio, desligou: fim, horas: 0 };
    // Período sem fim: o computador ainda está ligado
    d.desligou = fim === null || d.desligou === null ? null : fim > d.desligou ? fim : d.desligou;
    d.horas += ((fim === null ? agora : emMs(fim)) - emMs(inicio)) / HORA_MS;
    dias.set(chave, d);
  }
  return [...dias.values()].map((d) => ({ ...d, horas: Math.round(d.horas * 10) / 10 }));
}

/** Períodos e resumo por dia entre duas datas (AAAA-MM-DD). */
export async function consultarPresenca(env, { inicio, fim = inicio, computador }, agora) {
  await env.PRESENCA.prepare(CRIAR_TABELA).run();
  // Vai até a virada do dia seguinte ao último pedido
  const de = emTexto(emMs(`${inicio} 00:00:00`) + VIRADA_DO_DIA * HORA_MS);
  const ate = emTexto(emMs(`${fim} 00:00:00`) + (24 + VIRADA_DO_DIA) * HORA_MS);
  const { results } = await env.PRESENCA.prepare(
    `SELECT pc, inicio, fim FROM periodos
     WHERE inicio >= ?1 AND inicio < ?2 AND (?3 IS NULL OR pc = ?3)
     ORDER BY pc, inicio`,
  ).bind(de, ate, computador || null).all();
  return { dias: resumirDias(results, agora), periodos: results };
}
