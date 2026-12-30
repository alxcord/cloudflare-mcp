# cloudflare-mcp

Uma coleção de servidores MCP (Model Context Protocol) e Workers de apoio para uso pessoal,
rodando em Cloudflare Workers. A maioria dos Workers é uma ponte entre o Claude e um serviço
externo — ela guarda as credenciais do lado do servidor e expõe um endpoint MCP que o Claude
acessa via custom connector. Alguns Workers (como o `comm`) não são MCPs — são peças de apoio
da mesma infraestrutura pessoal, seguindo o mesmo padrão de deploy.

## Arquitetura

- Cada serviço vira **um Worker separado**, com seu próprio subdomínio:
  `<worker>.<seu-dominio>`.
- Cada Worker é **um arquivo único de JavaScript**, sem build step, sem dependências de npm.
  Só usa APIs nativas do runtime do Workers (`fetch`, `crypto.subtle`, `TextEncoder`).
  As exceções são o `browser/`, um único arquivo TypeScript, e o `play/`, em TypeScript com módulos
  e testes unitários (o Wrangler compila ao fazer o deploy, ainda sem dependências de npm).
- Nos Workers que são MCPs, a autenticação Claude → Worker é feita por **OAuth 2.1 com PKCE**,
  com login pela conta Google no módulo compartilhado [`shared/`](./shared).
  As credenciais de acesso aos serviços externos ficam como **secrets do Worker no
  Cloudflare** — nunca no código.
- Cada Worker MCP implementa o protocolo MCP (JSON-RPC 2.0 sobre HTTP) diretamente:
  `initialize`, `tools/list` e `tools/call`. Sem SDK.

```
Claude (custom connector)
   │  HTTPS POST /mcp  (JSON-RPC, Bearer JWT)
   ▼
Cloudflare Worker (mcp-<servico>.<seu-dominio>)
   │  usa secret PAT/API key/D1 binding
   ▼
API do serviço ou banco de dados (GitHub, Wger, Habitica, D1, etc.)
```

## Domínio para os Workers

Cada Worker precisa de uma URL para responder. Existem duas opções, e este README usa
`<seu-dominio>` como placeholder para as duas:

1. **Subdomínio `*.workers.dev` (padrão, sem custo).** Toda conta Cloudflare recebe
   automaticamente um subdomínio gratuito no formato `<worker>.<seu-usuario>.workers.dev`.
   Não é preciso registrar nem configurar nada — basta nomear o Worker corretamente e a URL
   já existe. Cobre perfeitamente o caso de uso pessoal descrito neste repositório.
2. **Domínio próprio (opcional).** Se você já possui um domínio registrado em qualquer lugar,
   pode adicioná-lo como zona na Cloudflare (trocando os nameservers no registrador) e apontar
   subdomínios como `mcp-git.<seu-dominio>` para os Workers. O registro do domínio tem custo
   próprio, fora do controle da Cloudflare — mas o uso dele dentro da Cloudflare (DNS, Workers)
   continua no free tier.

Ao longo deste README, `<seu-dominio>` pode ser substituído por `<seu-usuario>.workers.dev`
(opção 1) ou por um domínio real (opção 2), conforme a escolha acima.

## Estrutura do repositório

Cada Worker mora na sua própria subpasta, com seu próprio `wrangler.toml`:

```
cloudflare-mcp/
├── README.md           ← este arquivo
├── shared/             ← OAuth 2.1 com login Google usado pelos MCPs — ver shared/README.md
├── git/                ← MCP do GitHub — ver git/README.md
│   ├── README.md
│   ├── wrangler.toml
│   └── worker.js
├── wger/               ← MCP do Wger — ver wger/README.md
│   ├── README.md
│   ├── wrangler.toml
│   └── worker.js
├── habitica/           ← MCP do Habitica — ver habitica/README.md
│   ├── README.md
│   ├── wrangler.toml
│   └── worker.js
├── memoria/            ← MCP de memória em grafo (D1) — ver memoria/README.md
│   ├── README.md
│   ├── wrangler.toml
│   └── worker.js
├── pushover/           ← MCP de notificações push (Pushover) — ver pushover/README.md
│   ├── README.md
│   ├── wrangler.toml
│   └── worker.js
├── obsidian/           ← MCP de busca nos vaults Obsidian (D1 + FTS5) — ver obsidian/README.md
│   ├── README.md
│   ├── wrangler.toml
│   ├── worker.js
│   ├── indexador.py
│   └── vaults.json
├── browser/            ← Proxy MCP do Playwright atrás do Cloudflare Access — ver browser/README.md
│   ├── README.md
│   ├── wrangler.jsonc
│   ├── worker.ts
│   └── tests.sh
├── play/               ← MCP do Google Play Console — ver play/README.md
│   ├── README.md
│   ├── wrangler.jsonc
│   ├── package.json
│   ├── src/            ← worker.ts, mcp.ts, tools.ts, play-api.ts, google-auth.ts, validate.ts
│   └── test/           ← testes unitários (node --test)
├── dns/                ← MCP do log de DNS do MikroTik (Backblaze B2) — ver dns/README.md
│   ├── README.md
│   ├── wrangler.toml
│   ├── src/            ← worker.js, mcp.js, acesso.js, historico.js, registros.js, b2.js
│   ├── mikrotik/       ← script do RouterOS
│   └── test/           ← testes unitários (node --test)
├── heartbeat/          ← Batida do MikroTik com alerta no Pushover — ver heartbeat/README.md
│   ├── README.md
│   ├── wrangler.toml
│   ├── src/            ← worker.js
│   ├── mikrotik/       ← script do RouterOS
│   └── test/           ← testes unitários (node --test)
└── comm/               ← Hub de comunicação (Telegram + monitor de rede local) — ver comm/README.md
    ├── README.md
    ├── wrangler.toml
    └── worker.js
```

Um novo serviço = uma nova subpasta com a mesma estrutura e um novo Worker no Cloudflare
conectado a ela via **Build > Git repository**, com **Root directory** apontando para a subpasta.

## Deploy automático

Cada Worker está conectado a este repositório via **Cloudflare Workers Builds**. Um push na
`main` dentro da subpasta do Worker dispara build e deploy automaticamente.

## Servidores neste repositório

| Pasta | Worker | Tipo | Maturidade | O que faz |
|---|---|---|---|---|
| [`git/`](./git) | `mcp-git` | MCP | Estável | Leitura e escrita em repositórios do GitHub — arquivos, branches, PRs, issues e Actions |
| [`wger/`](./wger) | `mcp-wger` | MCP | Requer testes | Leitura e escrita na API do Wger (wger.de) — treino, peso e nutrição |
| [`habitica/`](./habitica) | `mcp-habitica` | MCP | Estável | Leitura e escrita na API do Habitica (habitica.com) — hábitos, dailies, to-dos |
| [`memoria/`](./memoria) | `mcp-memoria` | MCP | Estável | Grafo de memória pessoal persistido em Cloudflare D1 — ferramentas MCP e API REST |
| [`pushover/`](./pushover) | `mcp-pushover` | MCP | Requer testes | Envio de notificações push para o celular via Pushover |
| [`obsidian/`](./obsidian) | `mcp-obsidian` | MCP | Em desenvolvimento | Busca por texto e por tag nas notas dos vaults Obsidian, indexadas em Cloudflare D1 (FTS5) por um workflow do GitHub Actions |
| [`browser/`](./browser) | `mcp-browser` | Proxy MCP | Em desenvolvimento | Proxy seguro na frente de um Playwright MCP protegido pelo Cloudflare Access, com OAuth e allowlists de caminho, método e headers |
| [`play/`](./play) | `mcp-play` | MCP | Em desenvolvimento | Google Play Console: avaliações, faixas, Grupos do Google de teste, produtos e Segurança dos dados, via conta de serviço |
| [`dns/`](./dns) | `mcp-dns` | MCP | Em desenvolvimento | Recebe o log de DNS de um MikroTik, guarda no Backblaze B2 e responde sobre o histórico por aparelho, domínio e período |
| [`heartbeat/`](./heartbeat) | `heartbeat` | Cron | Em desenvolvimento | Recebe a batida do MikroTik a cada 5 minutos e avisa no Pushover quando a rede de casa ou um aparelho vigiado cai e quando volta — não é um MCP |
| [`comm/`](./comm) | `comm` | Webhook | Em desenvolvimento | Hub de comunicação via Telegram, com monitor de rede local (dead man's switch) — não é um MCP |

**Escala de maturidade:**

- **Estável** — em uso pessoal contínuo, sem incidentes conhecidos.
- **Beta** — funcional e em uso, mas com limitações conhecidas registradas no README da pasta.
- **Requer testes** — deploy e configuração concluídos (conector vinculado, autenticação
  funcionando), mas ainda sem validação real de uso — chamadas de ferramenta executadas de
  ponta a ponta com dados reais.
- **Em desenvolvimento** — funcionando, mas ainda evoluindo ativamente (rotas, comandos ou
  recursos novos sendo adicionados).

Detalhes de cada Worker, incluindo tabela de ferramentas/rotas e passo a passo de configuração,
estão no `README.md` da respectiva pasta.

## Segurança

- PATs do GitHub são **fine-grained**, escopados ao mínimo necessário.
- Secrets do Worker são sempre marcados como `Secret` (criptografado), nunca `Plaintext`.
- Toda ferramenta MCP exposta ao Claude fica configurada como **"Requer aprovação"** no
  conector — nada executa sem confirmação explícita antes de cada chamada.
- Workers que não são MCPs (como o `comm`) autenticam quem os chama por secret direto
  (Bearer token ou secret de webhook), sem OAuth, por não haver um custom connector do Claude
  envolvido.

## Por que Cloudflare Workers

A escolha da plataforma foi orientada por dois critérios: **sem custo** e **sem servidor
dedicado**.

**Sem servidor dedicado.** Os Workers rodam na infraestrutura do Cloudflare, sempre disponíveis,
sem depender de um computador local ligado ou de uma conexão doméstica estável.

**Sem cartão de crédito.** O cadastro na Cloudflare é gratuito e não exige dados de pagamento.
O free tier cobre com folga qualquer uso pessoal:

| Recurso | Limite gratuito |
|---|---|
| Cloudflare Workers | 100.000 requisições / dia |
| Cloudflare D1 (banco SQLite) | 5 GB storage · 5 M leituras/dia · 100 K escritas/dia |
| Cloudflare KV | 100.000 leituras/dia · 1.000 escritas/dia |
| Workers Builds (deploy automático) | Incluído, conectado ao GitHub |
| Domínio customizado | Incluído para domínios já gerenciados na Cloudflare |

**HTTPS automático.** Qualquer Worker com domínio próprio ganha certificado SSL sem configuração
adicional.

**Deploy pelo GitHub.** Um `git push` já atualiza o Worker em produção — sem CLI, sem copiar
código manualmente no painel.

**Sem cold starts.** Diferente de plataformas com free tiers que dormem por inatividade (Railway,
Render), Workers respondem imediatamente a qualquer hora.
