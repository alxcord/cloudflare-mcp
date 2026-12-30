# shared

Código usado por mais de um Worker. O Wrangler o empacota junto no deploy de cada um.

## oauth.js: OAuth 2.1 + PKCE com login Google

Usado por `git`, `wger`, `habitica`, `memoria`, `pushover` e `obsidian`. Sem banco: o estado, o
código e os tokens são assinados (JWT HS256) com o `MCP_SECRET`.

| Rota | O que faz |
|---|---|
| `GET /.well-known/oauth-protected-resource` | Metadados do recurso (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | Metadados do servidor de autorização |
| `POST /register` | Registro dinâmico de cliente |
| `GET /authorize` | Manda ao Google, ou mostra a tela do `MCP_SECRET` |
| `GET /auth/google/callback` | Confere a conta e devolve o código ao Claude |
| `POST /token` | Troca o código ou o refresh token por um par novo |

- **Access token:** 1 hora. **Refresh token:** 90 dias a partir da última renovação.
- **Retornos aceitos:** só os oficiais do Claude e o `localhost` (Claude Code).
- **Revogação:** trocar o `MCP_SECRET` derruba tudo; trocar o `ALLOWED_EMAIL` derruba os
  acessos do e-mail antigo. Não há revogação de um token isolado.

### Ligar o login Google

1. No Google Cloud, crie um cliente OAuth do tipo **aplicativo da Web**. Um só serve para todos
   os Workers.
2. Em **URIs de redirecionamento autorizados**, cadastre um por Worker:
   `https://mcp-<servico>.<seu-dominio>/auth/google/callback`.
3. Em cada Worker, **Settings > Variables and Secrets**, cadastre como **Secret**:
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` e `ALLOWED_EMAIL`. Mantenha o `MCP_SECRET`.
4. No Claude, reconecte o conector.

Enquanto faltar um dos três secrets, o Worker continua pedindo o `MCP_SECRET` na tela de
aprovação.

### Testes

```bash
cd shared && npm test
```
