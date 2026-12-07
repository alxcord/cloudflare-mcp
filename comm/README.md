# comm

Worker que funciona como um **hub de comunicação pessoal**: recebe e responde comandos via
Telegram, recebe relatórios de status de um dispositivo de monitoramento de rede local (com um
"dead man's switch" para detectar silêncio prolongado) e **envia comandos de volta para esse
dispositivo** por uma fila. É pensado para crescer para outros canais no futuro (ex.: um modo
via MCP para o Claude, ou uma interface web), por isso o nome não referencia "Telegram" nem
"MCP" diretamente.

- Worker: `comm`
- Domínio: `https://comm.<seu-dominio>`
- Código: [`worker.js`](./worker.js)
- Config do Worker: [`wrangler.toml`](./wrangler.toml)

**Diferente dos outros Workers deste repositório, este não implementa o protocolo MCP** (sem
`initialize`/`tools/list`/`tools/call`, sem OAuth). É um receptor de webhooks HTTP simples,
autenticado por secret direto. Mora no mesmo monorepo e segue o mesmo padrão de deploy dos
demais.

## O que ele faz

| Rota | Método | O que faz |
|---|---|---|
| `/telegram/webhook` | POST | Recebe updates do Telegram (mensagens/comandos), valida o remetente contra uma lista de usuários autorizados em KV, e responde |
| `/esp32/status` | POST | Ponto de encontro com o dispositivo da rede local, nos dois sentidos: o dispositivo reporta status e resultados de comandos; a resposta traz os comandos pendentes para ele executar |
| _(scheduled)_ | cron | Roda a cada 10 minutos: dispara o alerta do "dead man's switch" (30 minutos sem report) e marca como expirados os comandos que não foram concluídos a tempo |

### Comandos disponíveis no Telegram

- `/start`: mensagem de boas-vindas
- `/ajuda`: lista os comandos
- `/deco status`: retorna o último status reportado pelo dispositivo de monitoramento e há
  quanto tempo isso aconteceu
- `/comando [@dispositivo] <acao> [argumentos]`: enfileira um comando para o dispositivo
  (somente usuários com papel `admin`)
- `/fila`: mostra os últimos comandos e o estado de cada um

O roteamento de comando é fixo (comparação direta de texto), no mesmo espírito dos outros
Workers deste repo: ferramentas dedicadas primeiro, generalização depois. Um comando não
reconhecido cai num ponto de extensão (`handleFallback`) pensado para, no futuro, delegar a
interpretação de linguagem livre a um LLM.

### Por que existe um "dead man's switch"

Um dispositivo de monitoramento na rede local não consegue ser *consultado* de fora (uma rede
doméstica não é acessível pela internet pública). A solução é inverter o fluxo: o dispositivo
**empurra** um relatório de status periodicamente para este Worker. Isso cobre dois cenários de
falha:

1. O dispositivo está de pé e reporta que algo específico está offline → alerta imediato.
2. O dispositivo (ou a rede local inteira) para de reportar → o cron detecta o silêncio além do
   tempo limite e avisa que algo está errado, mesmo sem saber exatamente o quê.

## Fila de comandos para o dispositivo

Pela mesma razão (o Worker não alcança a rede local), os comandos não são "empurrados" para o
dispositivo: ele os **busca no próprio contato periódico**. Cada chamada a `/esp32/status`
serve de heartbeat e de caixa de entrada ao mesmo tempo.

```
Telegram  --/comando diagnostico-->  Worker grava na fila (KV), status "pendente"
Dispositivo  --heartbeat-->  Worker responde com os comandos pendentes (marca "entregue")
Dispositivo  --próximo heartbeat com "resultados"-->  Worker marca "concluido"/"falhou" e avisa no Telegram
```

Ciclo de vida de um comando:

| Estado | Significado |
|---|---|
| `pendente` | Enfileirado, ainda não entregue ao dispositivo |
| `entregue` | O dispositivo recebeu na resposta de um heartbeat |
| `concluido` / `falhou` | O dispositivo devolveu o resultado |
| `expirado` | Passou do TTL (1 hora) sem concluir; o cron marca e avisa no Telegram |

Regras de funcionamento:

- **Vários comandos pendentes por dispositivo**, no máximo 10 ativos (`pendente` + `entregue`).
- **Entrega em lote**: até 5 comandos por contato, na ordem em que foram criados, para o
  dispositivo não atrasar o próprio ciclo de ping.
- **Entrega no máximo uma vez**: o comando é marcado como `entregue` antes da resposta sair.
  Se a resposta se perder, o comando não é reexecutado; ele expira e você recebe o aviso.
- **Resultados duplicados ou de comandos já expirados são ignorados.**
- **Catálogo de ações**: o Worker só enfileira ações listadas em `ACOES_PERMITIDAS` no
  `worker.js`. Quem executa é o firmware do dispositivo; ao ensiná-lo uma ação nova, registre-a
  nesse catálogo. A ação de exemplo incluída é `diagnostico`.
- **Argumentos** são validados (até 5, apenas letras minúsculas, números e `. _ : -`).
- **Dispositivos**: a fila é endereçada por dispositivo (`/comando @outro-dispositivo ...`). Sem
  prefixo, o destino é o dispositivo padrão (`esp32`).

Cada comando consome cerca de 3 escritas no KV (criar, marcar entregue, marcar resultado). O
plano gratuito permite 1.000 escritas por dia.

## Autenticação

Três secrets, sem OAuth. Mais simples que os outros Workers porque quem chama este Worker não
é o Claude via custom connector, e sim o Telegram e um dispositivo próprio:

- `TELEGRAM_BOT_TOKEN`: token do bot, usado para chamar `sendMessage` na API do Telegram.
- `TELEGRAM_WEBHOOK_SECRET`: string aleatória própria, registrada junto com `setWebhook` (campo
  `secret_token`). O Telegram devolve esse valor no cabeçalho
  `X-Telegram-Bot-Api-Secret-Token` em todo update; o Worker rejeita qualquer requisição em que
  esse valor não bata.
- `ESP32_TOKEN`: string aleatória própria, usada como Bearer token pelo dispositivo de
  monitoramento ao chamar `/esp32/status` (`Authorization: Bearer <token>`).

Os três ficam só no Cloudflare, marcados como **Secret** (nunca `Plaintext`), e nunca aparecem
no código deste repositório.

### Autorização de usuários (KV)

Diferente da autenticação acima (que garante que a *requisição* é legítima), a autorização
decide **quem pode usar o bot** depois que um update do Telegram já foi validado como legítimo.
Fica numa tabela simples no KV namespace `COMM_KV`:

```
chave: users:<chat_id>
valor: { "nome": "...", "papel": "admin", "ativo": true }
```

Chat IDs ausentes ou com `"ativo": false` são ignorados silenciosamente. O bot não revela nem
confirma que existe para remetentes não autorizados. O papel `admin` é exigido para enviar
comandos ao dispositivo; qualquer outro papel ativo só consulta (`/deco status`, `/fila`).

## Passo a passo de configuração do zero

### 1. Criar o bot no Telegram

1. No Telegram, abra uma conversa com **@BotFather**.
2. Envie `/newbot`, escolha um nome e um username terminado em `bot`.
3. Guarde o token retornado. Ele vai virar o secret `TELEGRAM_BOT_TOKEN`.

### 2. Criar o Worker no Cloudflare

1. No [dashboard do Cloudflare](https://dash.cloudflare.com), vá em **Workers & Pages > Create
   application > Start with Hello World!**.
2. Nomeie o Worker: `comm`.
3. Clique em **Deploy**.

### 3. Conectar o Worker a este repositório

1. Em **Settings > Build > Git repository**, conecte ao repositório deste monorepo.
2. Production branch: `main`. Em **Advanced settings > Path**, defina `/comm`.
3. Deploy command: `npx wrangler deploy` (padrão).

### 4. Criar o KV namespace e configurar os secrets

1. Em **Workers & Pages > KV**, crie um namespace (ex.: `comm-kv`) e copie o ID.
2. No `wrangler.toml` deste Worker, substitua `SUBSTITUIR_PELO_ID_DO_KV_NAMESPACE` pelo ID
   real, ou vincule pelo painel em **Settings > Bindings > Add > KV Namespace** com o binding
   `COMM_KV`.
3. Em **Settings > Variables and Secrets**, adicione como **Secret**:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET` (gere uma string aleatória própria)
   - `ESP32_TOKEN` (gere outra string aleatória própria)

### 5. Cadastrar seu próprio usuário autorizado

Grave uma chave no KV pelo painel do Cloudflare (**Workers & Pages > KV > seu namespace >
Add entry**):

```
Key:   users:<seu-chat-id>
Value: {"nome":"<seu-nome>","papel":"admin","ativo":true}
```

Para descobrir seu próprio `chat_id`, mande qualquer mensagem para o bot recém-criado e acesse
`https://api.telegram.org/bot<TOKEN>/getUpdates`. O campo `chat.id` da resposta é o valor.

### 6. Apontar um domínio próprio

1. Em **Settings > Domains & Routes > Add > Domain**, use a mesma zona dos outros Workers e
   defina o subdomínio `comm`.
2. Declare também a rota no `wrangler.toml` (`[[routes]]` com `custom_domain = true`), senão o
   próximo deploy automático remove a rota criada só pelo painel.

### 7. Registrar o webhook do Telegram

Chame uma vez (não precisa repetir depois, a menos que o token ou a URL mudem):

```
POST https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook
Content-Type: application/json

{
  "url": "https://comm.<seu-dominio>/telegram/webhook",
  "secret_token": "<mesmo valor de TELEGRAM_WEBHOOK_SECRET>"
}
```

### 8. Testar antes de considerar pronto

Sem o cabeçalho de secret, o webhook deve responder `401`:

```
POST https://comm.<seu-dominio>/telegram/webhook
→ 401 Unauthorized
```

Mande `/start` para o bot pelo Telegram. Se seu `chat_id` já estiver cadastrado no KV (passo
5), o bot deve responder a mensagem de boas-vindas.

### 9. Configurar o dispositivo de monitoramento

O dispositivo (ex.: um microcontrolador na rede local) deve chamar o Worker periodicamente
(sugestão: a cada 10 minutos):

```
POST https://comm.<seu-dominio>/esp32/status
Authorization: Bearer <ESP32_TOKEN>
Content-Type: application/json

{
  "dispositivo": "esp32",
  "equipamentos": { "<nome-do-equipamento-1>": "online", "<nome-do-equipamento-2>": "offline" },
  "resultados": [ { "id": "<id-do-comando>", "sucesso": true, "detalhe": "texto curto" } ]
}
```

- `equipamentos` é obrigatório. `dispositivo` é opcional (padrão `esp32`). `resultados` só
  vai quando há resultado de comando a devolver; `detalhe` é limitado a 200 caracteres.
- A resposta tem o formato abaixo. O dispositivo deve executar cada comando da lista e
  devolver o resultado, com o mesmo `id`, no próximo contato:

```
{ "ok": true, "comandos": [ { "id": "<id-do-comando>", "acao": "diagnostico", "args": [] } ] }
```

### 10. Validar de ponta a ponta

No Telegram, envie `/deco status` para o bot: a resposta deve mostrar o último relatório
recebido e há quanto tempo isso ocorreu. Depois envie `/comando diagnostico`, aguarde o
próximo contato do dispositivo e confirme que o resultado chega como mensagem no Telegram.
`/fila` mostra o estado de cada comando durante o processo.

## Atualizando o código

Basta editar `worker.js` (e/ou `wrangler.toml`) e dar push na `main`. O Cloudflare Workers
Builds detecta o commit na subpasta `/comm` e faz o deploy automaticamente.

## Limitações conhecidas

- A latência de um comando é, no pior caso, o intervalo entre contatos do dispositivo (10
  minutos na configuração sugerida). Não é controle em tempo real.
- Entrega no máximo uma vez: se a resposta do heartbeat se perder, o comando é descartado por
  expiração e não reexecutado automaticamente.
- O roteamento de comando é por comparação exata de texto, sem tolerância a variações de
  digitação.
- O "dead man's switch" percebe silêncio dentro da granularidade do cron (10 minutos) somada ao
  tempo limite configurado (30 minutos). Não é detecção em tempo real.
- O último status guardado é único (global), e não por dispositivo. A fila de comandos já é por
  dispositivo, mas o monitoramento de silêncio assume um único dispositivo reportando.
- O `ESP32_TOKEN` é compartilhado, e o nome do dispositivo é declarado por quem chama. Serve
  para uso doméstico com dispositivos próprios, não para isolar dispositivos entre si.
- Não há retry nem fila de envio para o Telegram: se `sendMessage` falhar (ex.: rate limit), a
  notificação daquele ciclo é perdida.
- A lista de usuários autorizados é gerenciada manualmente pelo painel do Cloudflare (KV).
- Pensado para uso pessoal/doméstico de baixo volume, sem tratamento de concorrência ou de
  picos de tráfego.
