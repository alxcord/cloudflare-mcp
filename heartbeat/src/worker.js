/**
 * heartbeat
 *
 * O MikroTik manda uma batida a cada 5 minutos. Se ela some por mais de LIMITE_MINUTOS,
 * o cron avisa pelo Pushover, uma vez só. Na batida seguinte, avisa que voltou.
 *
 * Rotas (todas exigem Authorization: Bearer <HEARTBEAT_TOKEN>):
 *   POST /beat    registra a batida. O corpo é opcional: um objeto JSON com dados do
 *                 aparelho (tempo ligado, CPU, memória...). Sem corpo, corpo inválido ou
 *                 campos desconhecidos, a batida vale do mesmo jeito.
 *   GET  /status  mostra o estado atual e a última leitura dos dados.
 *
 * Aparelhos da rede: se o corpo traz "dispositivos": { "nome": true|false }, com o
 * resultado do ping que o MikroTik fez, o Worker avisa quando um aparelho falha em
 * FALHAS_PARA_AVISAR batidas seguidas e de novo quando ele volta. Com a casa inteira
 * fora não chega batida, então não há aviso por aparelho.
 *
 * Estado no KV, chave "estado":
 *   { ultima, ip, fora, foraDesde, dados, dadosEm,
 *     dispositivos: { nome: { falhas, caiuEm } } }
 */

const CHAVE = "estado";
// Tamanho máximo do corpo guardado; acima disso os dados são descartados
const MAX_DADOS = 4096;
// Batidas seguidas com falha até avisar que o aparelho caiu (1 falha isolada não avisa)
const FALHAS_PARA_AVISAR = 2;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!autorizado(request, env)) {
      return new Response("nao autorizado", { status: 401 });
    }
    if (url.pathname === "/beat" && request.method === "POST") {
      return registrarBatida(request, env);
    }
    if (url.pathname === "/status" && request.method === "GET") {
      return Response.json({ ...(await lerEstado(env)), agora: Date.now() });
    }
    return new Response("nao encontrado", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    const tarefa = verificarSilencio(env);
    if (ctx) ctx.waitUntil(tarefa);
    return tarefa;
  },
};

/** Confere a chave do cabeçalho Authorization, em tempo constante. */
function autorizado(request, env) {
  const esperado = `Bearer ${env.HEARTBEAT_TOKEN || ""}`;
  const recebido = request.headers.get("Authorization") || "";
  if (!env.HEARTBEAT_TOKEN || recebido.length !== esperado.length) return false;
  let diferenca = 0;
  for (let i = 0; i < esperado.length; i++) {
    diferenca |= esperado.charCodeAt(i) ^ recebido.charCodeAt(i);
  }
  return diferenca === 0;
}

/** Lê o estado do KV, com valores padrão na primeira vez. */
async function lerEstado(env) {
  const estado = await env.HEARTBEAT.get(CHAVE, "json");
  return {
    ultima: null, ip: null, fora: false, foraDesde: null, dados: null, dadosEm: null, dispositivos: {},
    ...estado,
  };
}

/** Lê o corpo como objeto JSON. Qualquer problema devolve null, sem derrubar a batida. */
async function lerDados(request) {
  try {
    const texto = await request.text();
    if (!texto || texto.length > MAX_DADOS) return null;
    const dados = JSON.parse(texto);
    // Só aceita objeto simples, não lista nem valor solto
    return dados && typeof dados === "object" && !Array.isArray(dados) ? dados : null;
  } catch {
    return null;
  }
}

/** Grava a batida e, se a rede estava fora, avisa que voltou. */
async function registrarBatida(request, env) {
  const agora = Date.now();
  const anterior = await lerEstado(env);
  const ip = request.headers.get("CF-Connecting-IP");
  const dados = await lerDados(request);

  if (anterior.fora) {
    const minutos = Math.round((agora - (anterior.foraDesde || anterior.ultima)) / 60000);
    await enviarPushover(env, {
      titulo: `${env.SITE_NOME}: rede voltou`,
      mensagem: `Sinal recebido de novo depois de cerca de ${minutos} min sem resposta.`,
      prioridade: 0,
    });
  }

  // Aparelhos: só quando a batida traz a lista; sem ela, mantém o que havia
  let dispositivos = anterior.dispositivos;
  if (dados && dados.dispositivos && typeof dados.dispositivos === "object") {
    dispositivos = await atualizarDispositivos(env, anterior.dispositivos, dados.dispositivos, agora);
  }

  // Sem dados novos, mantém a última leitura que chegou
  await env.HEARTBEAT.put(
    CHAVE,
    JSON.stringify({
      ultima: agora,
      ip,
      fora: false,
      foraDesde: null,
      dados: dados || anterior.dados,
      dadosEm: dados ? agora : anterior.dadosEm,
      dispositivos,
    })
  );
  return new Response("ok");
}

/**
 * Conta as falhas seguidas de cada aparelho e manda um único aviso com o que caiu e o que voltou.
 * Aparelho que saiu da lista do MikroTik sai também do estado.
 */
async function atualizarDispositivos(env, anteriores, recebidos, agora) {
  const novos = {};
  const caiu = [];
  const voltou = [];

  for (const [nome, respondeu] of Object.entries(recebidos)) {
    if (typeof respondeu !== "boolean" || nome.length > 40) continue; // ignora valor estranho
    const antes = anteriores[nome] || { falhas: 0, caiuEm: null };

    if (respondeu) {
      if (antes.falhas >= FALHAS_PARA_AVISAR) {
        voltou.push(`${nome} (fora por cerca de ${Math.round((agora - antes.caiuEm) / 60000)} min)`);
      }
      novos[nome] = { falhas: 0, caiuEm: null };
    } else {
      const falhas = antes.falhas + 1;
      // Guarda a hora da primeira falha da sequência
      const caiuEm = antes.falhas === 0 ? agora : antes.caiuEm;
      if (falhas === FALHAS_PARA_AVISAR) caiu.push(nome);
      novos[nome] = { falhas, caiuEm };
    }
  }

  const linhas = [];
  if (caiu.length) linhas.push(`Sem resposta: ${caiu.join(", ")}.`);
  if (voltou.length) linhas.push(`Voltou: ${voltou.join(", ")}.`);
  if (linhas.length) {
    await enviarPushover(env, {
      titulo: `${env.SITE_NOME}: aparelhos da rede`,
      mensagem: linhas.join("\n"),
      prioridade: caiu.length ? 1 : 0,
    });
  }
  return novos;
}

/** Chamado pelo cron: alerta uma única vez quando a batida passa do limite. */
async function verificarSilencio(env) {
  const estado = await lerEstado(env);

  // Nunca recebeu batida ou já avisou: nada a fazer
  if (!estado.ultima || estado.fora) return;

  const limiteMs = Number(env.LIMITE_MINUTOS || 10) * 60000;
  const silencio = Date.now() - estado.ultima;
  if (silencio <= limiteMs) return;

  const ultimaHora = new Date(estado.ultima).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  await enviarPushover(env, {
    titulo: `${env.SITE_NOME}: rede fora do ar`,
    mensagem: `Sem sinal do MikroTik há ${Math.round(silencio / 60000)} min. Última batida em ${ultimaHora}.`,
    prioridade: 1, // alta: toca mesmo no horário silencioso
  });

  await env.HEARTBEAT.put(CHAVE, JSON.stringify({ ...estado, fora: true, foraDesde: estado.ultima }));
}

/** Envia a notificação pela API do Pushover. Uma falha vai para o log, sem dados pessoais. */
async function enviarPushover(env, { titulo, mensagem, prioridade }) {
  const corpo = new URLSearchParams({
    token: env.PUSHOVER_TOKEN,
    user: env.PUSHOVER_USER,
    title: titulo,
    message: mensagem,
    priority: String(prioridade),
  });
  const resposta = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body: corpo });
  if (!resposta.ok) console.error("Pushover falhou", resposta.status);
}
