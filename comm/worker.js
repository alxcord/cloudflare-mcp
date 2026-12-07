// comm — hub de comunicacao multicanal (hoje: Telegram; desenhado para crescer para outros
// canais, como um futuro modo via MCP ou via web). Arquivo unico, sem build/npm.
//
// Secrets necessarios (Settings > Variables and Secrets do Worker):
//   TELEGRAM_BOT_TOKEN      - token do bot, gerado via @BotFather no Telegram.
//   TELEGRAM_WEBHOOK_SECRET - string aleatoria propria, usada para validar que os updates
//                             recebidos em /telegram/webhook vieram mesmo do Telegram (via
//                             cabecalho X-Telegram-Bot-Api-Secret-Token, configurado junto com
//                             o setWebhook).
//   ESP32_TOKEN             - string aleatoria propria, usada como Bearer token pelo
//                             dispositivo de monitoramento de rede local ao falar com o Worker.
//
// KV necessario (Settings > Bindings > KV Namespace):
//   COMM_KV - guarda (a) usuarios autorizados, (b) o ultimo status reportado pelo dispositivo
//             de monitoramento (dead man's switch) e (c) a fila de comandos por dispositivo.
//
// Rotas:
//   POST /telegram/webhook   recebe updates do Telegram (comandos)
//   POST /esp32/status       ponto de encontro com o dispositivo da rede local, nos dois
//                            sentidos: o dispositivo reporta status e resultados de comandos;
//                            a resposta traz os comandos pendentes para ele executar
//   (scheduled)              cron: dead man's switch + expiracao de comandos sem conclusao
//
// Modelo de autorizacao: tabela em KV, chave "users:<chat_id>", valor
// { "nome": "...", "papel": "admin"|"leitura", "ativo": true }. So chat_ids presentes e ativos
// recebem resposta; os demais sao ignorados silenciosamente. Enviar comandos ao dispositivo
// exige papel "admin".
//
// Fila de comandos (chave "cmd:<dispositivo>:<id>"): o Worker nao alcanca a rede local, entao
// o dispositivo busca os comandos no proprio heartbeat. Ciclo de vida de um comando:
//   pendente -> entregue -> concluido | falhou        (ou -> expirado se passar do TTL)
// A entrega e "no maximo uma vez": o comando e marcado como entregue antes da resposta sair,
// entao uma resposta perdida nunca causa execucao duplicada; o comando apenas expira e o
// usuario e avisado. Limites: lote de LOTE_MAX comandos por contato, TTL de COMANDO_TTL_MS.
//
// Modelo de comando do Telegram: roteamento fixo (se/senao por texto). Um comando nao
// reconhecido cai em handleFallback, ponto de extensao para futuramente delegar a um LLM.
//
// Este Worker NAO implementa o protocolo MCP (JSON-RPC) - e um webhook receptor HTTP simples.

const TELEGRAM_API = 'https://api.telegram.org';
const DEAD_MAN_TIMEOUT_MS = 30 * 60 * 1000;   // 30 minutos sem report = alerta
const DISPOSITIVO_PADRAO = 'esp32';

const COMANDO_TTL_MS = 60 * 60 * 1000;        // comando nao concluido em 1h expira
const COMANDO_HISTORICO_S = 24 * 60 * 60;     // apos expirar, fica 24h no KV (consulta via /fila)
const LOTE_MAX = 5;                           // comandos entregues por contato do dispositivo
const MAX_ATIVOS = 10;                        // pendentes + entregues por dispositivo

const ID_DISPOSITIVO_RE = /^[a-z0-9-]{1,32}$/;
const ARGUMENTO_RE = /^[a-z0-9._:-]{1,64}$/;
const ID_COMANDO_RE = /^\d+-[0-9a-f]{8}$/;

// Catalogo de acoes aceitas. O Worker so enfileira o que esta aqui; quem executa e o
// firmware do dispositivo. Ao ensinar uma nova acao ao dispositivo, registre-a aqui.
const ACOES_PERMITIDAS = {
  'diagnostico': 'Executa um ciclo completo de pings e devolve o resultado detalhado'
};

// ---------- Utilidades ----------

function escaparHtml(texto) {
  return String(texto).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

// ---------- KV: usuarios, status e alerta ----------

async function getUsuario(env, chatId) {
  const raw = await env.COMM_KV.get(`users:${chatId}`);
  return raw ? JSON.parse(raw) : null;
}

async function listarUsuariosAtivos(env) {
  const usuarios = [];
  let cursor;
  do {
    const list = await env.COMM_KV.list({ prefix: 'users:', cursor });
    for (const key of list.keys) {
      const raw = await env.COMM_KV.get(key.name);
      if (raw) {
        const u = JSON.parse(raw);
        if (u.ativo) usuarios.push({ chatId: key.name.replace('users:', ''), ...u });
      }
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  return usuarios;
}

// O status guardado e global: hoje existe um unico dispositivo de monitoramento.
async function getUltimoStatus(env) {
  const raw = await env.COMM_KV.get('deco:last_report');
  return raw ? JSON.parse(raw) : null;
}

async function setUltimoStatus(env, status) {
  await env.COMM_KV.put('deco:last_report', JSON.stringify(status));
}

async function getAlertaAtivo(env) {
  return (await env.COMM_KV.get('deco:alerta_ativo')) === '1';
}

async function setAlertaAtivo(env, ativo) {
  if (ativo) await env.COMM_KV.put('deco:alerta_ativo', '1');
  else await env.COMM_KV.delete('deco:alerta_ativo');
}

// ---------- KV: fila de comandos ----------

async function salvarComando(env, cmd) {
  // Expiracao absoluta no KV: o comando fica consultavel por COMANDO_HISTORICO_S depois de
  // vencer, tempo suficiente para o cron marcar como "expirado" e avisar o usuario.
  const expiration = Math.floor(cmd.expira_em / 1000) + COMANDO_HISTORICO_S;
  await env.COMM_KV.put(`cmd:${cmd.dispositivo}:${cmd.id}`, JSON.stringify(cmd), { expiration });
}

async function getComando(env, dispositivo, id) {
  const raw = await env.COMM_KV.get(`cmd:${dispositivo}:${id}`);
  return raw ? JSON.parse(raw) : null;
}

// Sem dispositivo, lista todos. O id comeca com o timestamp, entao a ordem das chaves e
// cronologica dentro de cada dispositivo.
async function listarComandos(env, dispositivo) {
  const comandos = [];
  const prefix = dispositivo ? `cmd:${dispositivo}:` : 'cmd:';
  let cursor;
  do {
    const list = await env.COMM_KV.list({ prefix, cursor });
    for (const key of list.keys) {
      const raw = await env.COMM_KV.get(key.name);
      if (raw) comandos.push(JSON.parse(raw));
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  return comandos;
}

function idCurto(id) {
  return id.split('-')[1];
}

async function enfileirarComando(env, dispositivo, acao, args, chatId) {
  const agora = Date.now();
  const cmd = {
    id: `${agora}-${crypto.randomUUID().slice(0, 8)}`,
    dispositivo,
    acao,
    args,
    status: 'pendente',
    criado_por: chatId,
    criado_em: agora,
    expira_em: agora + COMANDO_TTL_MS
  };
  await salvarComando(env, cmd);
  return cmd;
}

// Entrega ate LOTE_MAX comandos pendentes e os marca como entregues antes de responder.
async function entregarComandos(env, dispositivo) {
  const agora = Date.now();
  const todos = await listarComandos(env, dispositivo);
  const lote = todos
    .filter(c => c.status === 'pendente' && c.expira_em > agora)
    .slice(0, LOTE_MAX);

  for (const cmd of lote) {
    cmd.status = 'entregue';
    cmd.entregue_em = agora;
    await salvarComando(env, cmd);
  }
  return lote.map(c => ({ id: c.id, acao: c.acao, args: c.args }));
}

// Aplica os resultados que o dispositivo devolveu. Ignora ids desconhecidos e comandos que
// nao estao "entregue" (evita duplicata e resultado tardio de comando ja expirado).
async function processarResultados(env, dispositivo, resultados) {
  for (const r of resultados.slice(0, LOTE_MAX)) {
    if (!r || typeof r.id !== 'string' || !ID_COMANDO_RE.test(r.id)) continue;
    const cmd = await getComando(env, dispositivo, r.id);
    if (!cmd || cmd.status !== 'entregue') continue;

    cmd.status = r.sucesso === true ? 'concluido' : 'falhou';
    cmd.resultado_em = Date.now();
    cmd.detalhe = typeof r.detalhe === 'string' ? r.detalhe.slice(0, 200) : '';
    await salvarComando(env, cmd);

    const titulo = cmd.status === 'concluido' ? 'concluido' : 'FALHOU';
    const detalhe = cmd.detalhe ? `\n${escaparHtml(cmd.detalhe)}` : '';
    await notificarTodosAutorizados(
      env,
      `Comando #${idCurto(cmd.id)} (${cmd.acao}) ${titulo}.${detalhe}`
    );
  }
}

// Cron: comandos que passaram do TTL sem concluir viram "expirado" e geram aviso.
async function expirarComandos(env) {
  const agora = Date.now();
  const todos = await listarComandos(env);
  for (const cmd of todos) {
    if ((cmd.status === 'pendente' || cmd.status === 'entregue') && cmd.expira_em < agora) {
      const motivo = cmd.status === 'pendente'
        ? 'nunca foi entregue (dispositivo sem contato)'
        : 'foi entregue, mas nenhum resultado voltou';
      cmd.status = 'expirado';
      await salvarComando(env, cmd);
      await notificarTodosAutorizados(
        env,
        `Comando #${idCurto(cmd.id)} (${cmd.acao}) expirou: ${motivo}.`
      );
    }
  }
}

// ---------- Canal: Telegram ----------

async function telegramSendMessage(env, chatId, text) {
  await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
  });
}

// Ponto de extensao: outros canais (e-mail, web push) implementariam a mesma ideia de "enviar
// para um destinatario" e seriam adicionados aqui, roteados por preferencia do usuario.
async function notificarTodosAutorizados(env, texto) {
  const usuarios = await listarUsuariosAtivos(env);
  for (const u of usuarios) {
    await telegramSendMessage(env, u.chatId, texto);
  }
}

function formatarStatusDecos(status) {
  if (!status) return 'Nenhum relatorio de status recebido ainda.';
  const minutosAtras = Math.round((Date.now() - status.timestamp) / 60000);
  const linhas = Object.entries(status.equipamentos || {})
    .map(([nome, estado]) => `- ${escaparHtml(nome)}: ${estado === 'online' ? 'online' : 'OFFLINE'}`)
    .join('\n');
  return `Ultimo relatorio ha ${minutosAtras} min:\n${linhas}`;
}

function formatarFila(comandos) {
  if (comandos.length === 0) return 'Nenhum comando na fila.';
  const agora = Date.now();
  return comandos
    .slice(-10)
    .map(c => {
      const minutos = Math.round((agora - c.criado_em) / 60000);
      return `#${idCurto(c.id)} ${c.dispositivo} ${c.acao} - ${c.status} (ha ${minutos} min)`;
    })
    .join('\n');
}

// ---------- Comandos do Telegram ----------

// Sintaxe: /comando [@dispositivo] <acao> [argumentos...]
async function handleComandoRemoto(env, chatId, usuario, partes) {
  if (usuario.papel !== 'admin') {
    return telegramSendMessage(env, chatId, 'Apenas usuarios com papel admin podem enviar comandos ao dispositivo.');
  }

  let dispositivo = DISPOSITIVO_PADRAO;
  if (partes[0] && partes[0].startsWith('@')) {
    dispositivo = partes.shift().slice(1);
  }
  const [acao, ...args] = partes;

  const acoes = Object.keys(ACOES_PERMITIDAS).join(', ');
  if (!acao) {
    return telegramSendMessage(env, chatId, `Uso: /comando [@dispositivo] &lt;acao&gt; [argumentos]\nAcoes disponiveis: ${acoes}`);
  }
  if (!ID_DISPOSITIVO_RE.test(dispositivo)) {
    return telegramSendMessage(env, chatId, 'Nome de dispositivo invalido.');
  }
  if (!Object.hasOwn(ACOES_PERMITIDAS, acao)) {
    return telegramSendMessage(env, chatId, `Acao desconhecida. Acoes disponiveis: ${acoes}`);
  }
  if (args.length > 5 || !args.every(a => ARGUMENTO_RE.test(a))) {
    return telegramSendMessage(env, chatId, 'Argumentos invalidos (maximo 5, apenas letras minusculas, numeros e . _ : -).');
  }

  const ativos = (await listarComandos(env, dispositivo))
    .filter(c => c.status === 'pendente' || c.status === 'entregue');
  if (ativos.length >= MAX_ATIVOS) {
    return telegramSendMessage(env, chatId, `Ja existem ${ativos.length} comandos ativos para ${dispositivo}. Aguarde a conclusao ou a expiracao.`);
  }

  const cmd = await enfileirarComando(env, dispositivo, acao, args, chatId);
  return telegramSendMessage(
    env,
    chatId,
    `Comando #${idCurto(cmd.id)} (${acao}) enfileirado para ${dispositivo}. Sera entregue no proximo contato do dispositivo e expira em ${COMANDO_TTL_MS / 60000} min.`
  );
}

async function handleComando(env, chatId, usuario, texto) {
  const partes = texto.trim().toLowerCase().split(/\s+/);
  const comando = partes.shift();

  if (comando === '/start') {
    return telegramSendMessage(env, chatId, 'Canal de comunicacao ativo. Envie /ajuda para ver os comandos disponiveis.');
  }

  if (comando === '/ajuda') {
    return telegramSendMessage(
      env,
      chatId,
      'Comandos disponiveis:\n' +
      '/deco status - ultimo status conhecido da rede local\n' +
      '/comando [@dispositivo] &lt;acao&gt; - enfileira um comando para o dispositivo (admin)\n' +
      '/fila - ultimos comandos e seus estados'
    );
  }

  if (comando === '/deco' && partes[0] === 'status') {
    const status = await getUltimoStatus(env);
    return telegramSendMessage(env, chatId, formatarStatusDecos(status));
  }

  if (comando === '/comando') {
    return handleComandoRemoto(env, chatId, usuario, partes);
  }

  if (comando === '/fila') {
    return telegramSendMessage(env, chatId, formatarFila(await listarComandos(env)));
  }

  return handleFallback(env, chatId, texto);
}

// Ponto de extensao: hoje so responde que nao reconheceu; no futuro pode chamar um LLM para
// interpretar linguagem livre e decidir a acao (ver plano do repo).
async function handleFallback(env, chatId, _texto) {
  return telegramSendMessage(env, chatId, 'Comando nao reconhecido. Envie /ajuda para ver as opcoes.');
}

// ---------- Webhook do Telegram ----------

async function handleTelegramWebhook(env, request) {
  const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!env.TELEGRAM_WEBHOOK_SECRET || secretHeader !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response('Unauthorized', { status: 401 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  const message = update.message;
  if (!message || !message.text) {
    return new Response('OK'); // ignora updates sem texto (edicoes, stickers, etc.)
  }

  const chatId = String(message.chat.id);
  const usuario = await getUsuario(env, chatId);
  if (!usuario || !usuario.ativo) {
    // Ignora silenciosamente updates de chat_ids nao autorizados.
    return new Response('OK');
  }

  await handleComando(env, chatId, usuario, message.text);
  return new Response('OK');
}

// ---------- Ponto de encontro com o dispositivo da rede local ----------
//
// Requisicao:  { "dispositivo": "esp32" (opcional),
//                "equipamentos": { "<nome>": "online"|"offline", ... },
//                "resultados": [ { "id": "...", "sucesso": true, "detalhe": "..." } ] (opcional) }
// Resposta:    { "ok": true, "comandos": [ { "id": "...", "acao": "...", "args": [] } ] }

async function handleStatusReport(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !env.ESP32_TOKEN || match[1] !== env.ESP32_TOKEN) {
    return new Response('Unauthorized', { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  const equipamentos = body && body.equipamentos;
  if (!equipamentos || typeof equipamentos !== 'object' || Array.isArray(equipamentos)) {
    return new Response('Bad request', { status: 400 });
  }
  const dispositivo = typeof body.dispositivo === 'string' ? body.dispositivo : DISPOSITIVO_PADRAO;
  if (!ID_DISPOSITIVO_RE.test(dispositivo)) {
    return new Response('Bad request', { status: 400 });
  }

  const status = { equipamentos, timestamp: Date.now() };
  await setUltimoStatus(env, status);

  if (Array.isArray(body.resultados)) {
    await processarResultados(env, dispositivo, body.resultados);
  }

  // Se algum equipamento individual reportou offline, avisa na hora (nao espera o dead man's
  // switch, que cobre o cenario de silencio total).
  const algumOffline = Object.values(equipamentos).some(v => v === 'offline');
  if (algumOffline) {
    await notificarTodosAutorizados(env, `Status reportado:\n${formatarStatusDecos(status)}`);
  }

  // Report chegou = rede local esta viva; limpa qualquer alerta de "silencio" ativo.
  if (await getAlertaAtivo(env)) {
    await setAlertaAtivo(env, false);
    await notificarTodosAutorizados(env, 'O dispositivo de monitoramento voltou a reportar.');
  }

  // A entrega vem por ultimo: so marca como "entregue" depois que todo o resto deu certo.
  const comandos = await entregarComandos(env, dispositivo);
  return jsonResponse({ ok: true, comandos });
}

// ---------- Dead man's switch (cron) ----------

async function verificarDeadManSwitch(env) {
  const status = await getUltimoStatus(env);
  if (!status) return; // nunca reportou ainda, nada a comparar

  const decorridoMs = Date.now() - status.timestamp;
  const alertaJaAtivo = await getAlertaAtivo(env);

  if (decorridoMs > DEAD_MAN_TIMEOUT_MS && !alertaJaAtivo) {
    const minutos = Math.round(decorridoMs / 60000);
    await notificarTodosAutorizados(
      env,
      `Nenhum relatorio do dispositivo de monitoramento ha ${minutos} min. A rede local pode estar fora do ar.`
    );
    await setAlertaAtivo(env, true);
  }
}

// ---------- Router ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/telegram/webhook' && request.method === 'POST') {
      return handleTelegramWebhook(env, request);
    }

    if (url.pathname === '/esp32/status' && request.method === 'POST') {
      return handleStatusReport(env, request);
    }

    return new Response('Not found', { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    // allSettled: uma falha numa tarefa nao impede a outra de rodar.
    ctx.waitUntil(Promise.allSettled([verificarDeadManSwitch(env), expirarComandos(env)]));
  }
};
