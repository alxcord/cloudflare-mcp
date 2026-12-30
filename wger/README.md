# mcp-wger

Servidor MCP que dá ao Claude leitura e **escrita real** na API do Wger (app de treino/fitness),
usando a instância pública `wger.de`. Roda como Cloudflare Worker, arquivo único, sem build.

- Worker: `mcp-wger`
- Domínio: `https://mcp-wger.<seu-dominio>`
- Rota MCP: `https://mcp-wger.<seu-dominio>/mcp` (autenticada por **OAuth 2.1 + PKCE**)
- Código: [`worker.js`](./worker.js)
- Config do Worker: [`wrangler.toml`](./wrangler.toml)
- Instância Wger: `https://wger.de` (nuvem pública, API `https://wger.de/api/v2/`)

## O que ele faz

Implementa o protocolo MCP (JSON-RPC 2.0 sobre HTTP — `initialize`, `tools/list`, `tools/call`)
e expõe ferramentas que chamam a API REST v2 do Wger usando um **Permanent Token** guardado como
secret do Worker.

Diferente do `mcp-git` (que tem uma ferramenta dedicada por operação — `read_file`, `write_file`
etc.), aqui as ferramentas são **genéricas**, porque a API do Wger tem dezenas de recursos
(peso corporal, rotinas de treino, exercícios, diário nutricional, sessões de treino...) e seus
formatos de campo têm mudado entre versões da API. Em vez de fixar no código suposições que podem
ficar desatualizadas, o Worker só sabe falar REST genérico e é o Claude quem decide o endpoint e
o corpo de cada chamada, consultando a documentação/schema da API do Wger quando precisar
(`https://wger.de/api/v2/` lista os recursos disponíveis; há um schema OpenAPI em
`https://wger.de/api/v2/schema`).

| Ferramenta | O que faz |
|---|---|
| `whoami` | Retorna o perfil do usuário autenticado pelo token configurado (`GET /api/v2/userprofile/`) |
| `api_get` | GET genérico num recurso (`path`, `query` opcional) — para listar ou consultar qualquer coisa |
| `api_post` | POST genérico num recurso (`path`, `body`) — para criar registros (peso, sessão de treino, entrada no diário nutricional, etc.) |
| `api_patch` | PATCH genérico num registro existente (`path`, `id`, `body`) |
| `api_delete` | DELETE genérico num registro existente (`path`, `id`) |

Exemplos de uso pelo Claude:

- Registrar peso: `api_post` com `path="weightentry"` e `body={"weight": 82.4, "date": "2026-08-22"}`
- Ver rotinas de treino: `api_get` com `path="routine"`
- Buscar exercício: `api_get` com `path="exercise/search"` e `query={"term": "supino", "language": "pt"}`
- Ver diário nutricional de um plano: `api_get` com `path="nutritiondiary"` e `query={"plan": "123"}`

## Autenticação

**Claude → Worker:** OAuth 2.1 com PKCE e login pela conta Google, no módulo
[`shared/oauth.js`](../shared/README.md). Sem os secrets do Google, a tela de aprovação pede o
`MCP_SECRET`. O access token vale 1 hora e o Claude o renova sozinho por até 90 dias sem uso.
Rotas, configuração do Google e revogação estão no [README do módulo](../shared/README.md).

**Worker → Wger:** o Worker autentica na API do Wger com um **Permanent Token**, guardado
como secret `WGER_TOKEN`.

### Sobre o Permanent Token do Wger

É diferente do PAT do GitHub: não expira e não precisa de renovação. É gerado direto nas
configurações da conta em `wger.de` (seção **API key** / **Settings**), copiando o valor exibido
ali. Se vazar, a única forma de invalidar é gerar um novo token nas configurações da conta
(o que invalida o anterior).

## Passo a passo de configuração do zero

### 1. Ter o Permanent Token do Wger em mãos

1. Login em [wger.de](https://wger.de).
2. Ir em **Settings > API key** (ou **Configurações > Chave de API**, dependendo do idioma).
3. Copiar o token exibido (ou gerar um novo, se ainda não existir).

### 2. Criar o Worker no Cloudflare

1. No [dashboard do Cloudflare](https://dash.cloudflare.com), vá em **Workers & Pages > Create
   application**.
2. Escolha **Start with Hello World!** para começar com um Worker de arquivo único editável
   direto no painel.
3. Dê o nome ao Worker: `mcp-wger`.
4. Clique em **Deploy**.

### 3. Conectar o Worker a este repositório (deploy automático)

1. No Worker, vá em **Settings > Build > Git repository** e clique em **GitHub** (o app
   **Cloudflare Workers and Pages** já deve estar autorizado no repositório `cloudflare-mcp`,
   configurado durante a criação do `mcp-git`; se não estiver, autorize como descrito no
   [README do `mcp-git`](../git/README.md#3-conectar-o-worker-a-este-repositório-deploy-automático)).
2. Em **Connect to a repository**:
   - Repository: `cloudflare-mcp`
   - Production branch: `main`
   - Em **Advanced settings > Path**, defina `/wger` (a subpasta deste Worker dentro do
     monorepo).
   - Deploy command: `npx wrangler deploy` (padrão).
3. Clique em **Connect**. Um push nessa subpasta já dispara build e deploy automáticos daqui pra
   frente.

### 4. Configurar os secrets do Worker

1. Em **Settings > Variables and Secrets > Add variable**, adicione:
   - `WGER_TOKEN` — o Permanent Token copiado no passo 1. Marcar como **Secret**.
   - `MCP_SECRET` — uma string aleatória nova. Marcar como **Secret**.
2. Salve. Não precisa redeploy manual — o Worker lê os secrets em runtime.

### 5. Apontar um domínio próprio

1. Em **Settings > Domains & Routes > Add > Domain**.
2. Escolha a mesma zona usada no `mcp-git` e defina o subdomínio `mcp-wger`.
3. O Cloudflare emite certificado SSL automaticamente.

### 6. Testar antes de conectar ao Claude

A metadata OAuth deve responder normalmente:

```
GET https://mcp-wger.<seu-dominio>/.well-known/oauth-authorization-server
→ 200, JSON com authorization_endpoint e token_endpoint
```

Sem Bearer token, `/mcp` deve responder `401`:

```
POST https://mcp-wger.<seu-dominio>/mcp
→ 401, {"error":"invalid_token", ...}
```

### 7. Adicionar como custom connector no Claude

1. Em [claude.ai/settings/connectors](https://claude.ai/settings/connectors), clique em
   **Adicionar > Adicionar conector personalizado**.
2. **Nome**: algo identificável só para você (ex: `MCP Wger`).
3. **URL do servidor MCP remoto**: `https://mcp-wger.<seu-dominio>/mcp`.
4. Em **Configurações avançadas > ID do Cliente OAuth**, preencha um valor fixo qualquer (ex:
   `claude-wger`). Deixe **Client Secret** vazio.
5. Clique em **Adicionar** e depois em **Vincular**. Entre com a conta Google (ou cole o `MCP_SECRET`,
   se o Google não estiver configurado).
6. Confirme que todas as ferramentas ficam com **"Requer aprovação"**.

### 8. Validar

Peça pro Claude chamar a ferramenta `whoami`. Deve retornar o perfil do usuário dono do token —
confirmando que a cadeia completa (Claude → OAuth → Worker → Wger) está funcionando.

## Atualizando o código

Basta editar `worker.js` (e/ou `wrangler.toml`) neste repositório e dar push na `main`. O
Cloudflare Workers Builds detecta o commit, builda e faz o deploy automaticamente.

## Limitações conhecidas

- Ferramentas genéricas (`api_get`/`api_post`/`api_patch`/`api_delete`) significam que o Claude
  precisa saber (ou consultar) o nome certo do recurso e os campos esperados — não há validação
  de schema no Worker, os erros que a API do Wger devolver (ex: campo obrigatório faltando) são
  repassados como texto.
- A API pública do Wger tem rate limit em alguns endpoints (ex: 120 req/min em listagens, 300
  req/min em detalhes); excesso retorna `429` com header `Retry-After`, que aparece como erro na
  resposta da ferramenta.
- Não há revogação de um token isolado. Ver [revogação](../shared/README.md).
- `/authorize` aplica um delay de 2s em tentativas de senha incorretas, dificultando força bruta,
  mas não impede flood de requisições (DoS por volume). Para proteção adicional, ative o
  **Bot Fight Mode** em **Security > Bots** no painel do Cloudflare.
- O `WGER_TOKEN` não expira nem tem rotação automática. Se vazar, é preciso gerar um novo token
  nas configurações da conta do Wger.
