# mcp-dns

Guarda fora de casa as consultas DNS de um MikroTik, separadas por aparelho, e responde sobre
o histórico pelo Claude.

- Worker: `mcp-dns`
- Rota MCP: `https://mcp-dns.<seu-dominio>/mcp` (login com a conta Google)
- Rota de gravação: `https://mcp-dns.<seu-usuario>.workers.dev/ingest` (chave só de escrita)
- Código: [`src/`](./src), testes em [`test/`](./test)
- Script do roteador: [`mikrotik/dns-log.rsc`](./mikrotik/dns-log.rsc)

```
MikroTik ──POST /ingest (5 min)──▶ Worker ──▶ Backblaze B2 (bucket privado)
Claude ────POST /mcp (OAuth)─────▶ Worker ◀──┘
```

O módulo é em JavaScript puro, sem dependências nem build.

## Ferramentas

Todas só leem.

| Ferramenta | O que faz |
|---|---|
| `resumir_dns` | Totais por domínio, aparelho ou dia, em até 7 dias por chamada |
| `consultar_dns` | Consultas de um dia com horário, em até 12 horas por chamada |
| `situacao_dns` | Hora atual, último lote recebido e aparelhos conhecidos |
| `consultar_presenca` | Quando cada computador vigiado ficou ligado, por período e por dia |
| `salvar_dispositivos` | Dá, troca ou remove nomes de aparelhos. Grava os nomes |
| `salvar_vigiados` | Muda os aparelhos que o MikroTik vigia e o que fazer com cada um |

As duas primeiras filtram por aparelho (nome ou IP) e por trecho do domínio.

## Como os dados ficam no B2

| Pasta | Conteúdo | Quem grava |
|---|---|---|
| `lotes/AAAA-MM-DD/HH/` | Cada envio do MikroTik | `/ingest` |
| `horas/AAAA-MM-DD/HH.tsv` | Os lotes da hora juntos | cron |
| `dias/AAAA-MM-DD.tsv` | Total por aparelho e domínio | cron |
| `config/dispositivos.txt` | Nomes dos aparelhos, uma linha `IP nome` | Claude ou o painel do B2 |

O cron roda a cada 10 minutos e faz um passo por vez: junta uma hora fechada ou soma essa hora
no dia. O Worker não apaga nada. Quem apaga é a regra de ciclo de vida do bucket.

Dentro de um mesmo lote, consultas repetidas do mesmo aparelho ao mesmo domínio viram uma linha,
com o total e o primeiro horário.

## Limites

| Limite | Valor | Como o desenho lida |
|---|---|---|
| Chamadas externas por execução (Workers Free) | 50 | Uma hora em um arquivo só, consulta limitada a 12 horas |
| CPU por execução (Workers Free) | 10 ms, com tolerância para excesso esporádico | API nativa do B2, que dispensa assinar cada chamada, e um passo de cron por vez |
| Armazenamento (B2) | 10 GB grátis | Com 100 mil consultas por dia, cerca de 6 MB por dia |
| Corpo do `/tool fetch` | 64 KB | Lotes de até 55 mil caracteres |

O resumo de 7 dias sem filtro é a consulta mais pesada e pode passar dos 10 ms. Se der erro,
reduza o período ou filtre por aparelho.

## Aparelhos vigiados

[`mikrotik/vigia.rsc`](./mikrotik/vigia.rsc) busca a cada 30 minutos a lista em `GET /vigiados`
(chave `NOMES_TOKEN`), mudada pela ferramenta `salvar_vigiados` e guardada no B2 em
`config/vigiados.txt`, uma linha `nome,alerta,IP[,IP]`.

De todos os aparelhos, o script faz ARP ping a cada minuto e, quando o estado muda, envia para
`POST /presenca?pc=nome`, que grava um período por linha no D1 `presenca` (`database_id` no `wrangler.toml`). Nos que têm alerta `sim`,
o script do [heartbeat](../heartbeat) lê a mesma lista e o Worker dele avisa a queda.

O roteador só lê os campos da lista, nunca executa o que recebe.

## Configuração

### 1. Backblaze B2

1. Crie um bucket **privado**.
2. Em **Lifecycle Settings**, use regras personalizadas:

   | Prefixo | Ocultar após | Apagar após ocultar |
   |---|---|---|
   | `lotes/` | 3 dias | 1 dia |
   | `horas/` | 180 dias | 1 dia |
   | `dias/` | 365 dias | 1 dia |

3. Em **Application Keys**, crie uma chave **restrita a esse bucket**, com leitura e escrita.

### 2. Google

No cliente OAuth do Google Cloud (tipo aplicativo da Web), cadastre o retorno
`https://mcp-dns.<seu-dominio>/auth/google/callback`.

### 3. Worker

1. Crie o Worker `mcp-dns` no painel e conecte a este repositório, com o caminho `/dns`.
2. Deploy command: `npx wrangler deploy --domain mcp-dns.<seu-dominio>`. O domínio entra aqui
   para não ficar no código.
3. Em **Variables and Secrets**, adicione como **Secret**:

   | Nome | Valor |
   |---|---|
   | `INGEST_TOKEN` | Chave nova, só para o MikroTik |
   | `B2_KEY_ID`, `B2_APPLICATION_KEY` | Chave do passo 1 |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Cliente do passo 2 |
   | `ALLOWED_EMAIL` | Único e-mail que pode consultar |
   | `MCP_SECRET` | Outra chave nova |
   | `NOMES_TOKEN` | Opcional. Outra chave nova, só para o script de nomes |

   Para gerar cada chave nova no PowerShell:

   ```powershell
   $b = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | % { $_.ToString('x2') })
   ```

4. Teste sem credencial, que deve responder 401:

   ```powershell
   curl.exe -i -X POST https://mcp-dns.<seu-dominio>/mcp
   curl.exe -i -X POST https://mcp-dns.<seu-usuario>.workers.dev/ingest
   ```

### 4. MikroTik

1. Confira se o log traz o IP de cada aparelho, e não só o do roteador:

   ```
   /system logging add topics=dns,!packet action=memory
   /log print where topics~"dns"
   /system logging remove [find topics~"dns" action=memory]
   ```

   As linhas esperadas são como `query from 192.168.0.46: #123 exemplo.com. A`. Se todas vierem
   com o IP do roteador, os aparelhos ainda usam o DNS dele.

   A última linha remove a regra de teste. Se quiser manter as consultas no log normal, não a
   rode: o envio usa um buffer próprio (`dnslog`) e nada vai em dobro. Nesse caso o log normal,
   de 1000 linhas, gira rápido e os avisos do sistema somem mais cedo.
2. Acerte o fuso, porque o horário das linhas vem do relógio do MikroTik:
   `/system clock set time-zone-name=America/Sao_Paulo`
3. Crie o script `chave-ingest` com o `INGEST_TOKEN` (comando no topo do arquivo), troque
   `SEU_ENDERECO` em `mikrotik/dns-log.rsc` e cole no terminal.
4. Teste com `/system script run dns-log`. Deve terminar com `status: finished` e `code: 200`.
5. Limpe o log normal, porque o RouterOS registra nele o texto do script, com a chave:
   `/system logging action clear action=memory`

O endereço é o `workers.dev` porque, no domínio próprio, o Bot Fight Mode pode barrar uma
chamada que não vem de navegador.

O RouterOS 7.25 já traz autoridades certificadoras embutidas, usadas pelo `fetch`. Se ainda assim
aparecer `no trusted CA certificate found`, importe a autoridade que assina o endereço. Não desligue
o `check-certificate`, porque é ele que garante que a chave vai para o Worker certo.

### 5. Claude

Adicione um conector personalizado com a URL `https://mcp-dns.<seu-dominio>/mcp` e entre com a
conta Google. Use um navegador sem o app do Claude instalado. Os dados mostram a navegação de
todos na casa, então deixe as ferramentas como **Requer aprovação**.

Para dar nomes aos aparelhos, peça ao Claude ou envie o arquivo `config/dispositivos.txt` pelo
painel do B2, com uma linha `IP nome` por aparelho.

### 6. Nomes no DNS do MikroTik (opcional)

`mikrotik/dns-nomes.rsc` busca os nomes dos aparelhos a cada 30 minutos e cria `nome.lan` no
MikroTik. Nada entra na casa: é o roteador que consulta o Worker.

1. Adicione o secret `NOMES_TOKEN` no Worker, em **Variables and Secrets** (não nas de Build).
2. Crie o script `chave-nomes` com o `NOMES_TOKEN`, troque `SEU_ENDERECO` e a rede no arquivo, cole no terminal e teste com
   `/system script run dns-nomes`.
3. Limpe o log normal, como no passo 4, porque o texto do script tem a chave.
4. Confira com `/ip dns static print where comment="mcp-dns"`.

O nome é ajustado para DNS (`TV da Sala` vira `tv-da-sala.lan`). Só as entradas com
`comment="mcp-dns"` são trocadas ou removidas. As feitas à mão continuam, e um aparelho pode
ficar com os dois nomes. Para desligar:

```
/system scheduler remove dns-nomes
/system script remove dns-nomes
/ip dns static remove [find comment="mcp-dns"]
```

## Segurança

- A chave do envio só grava. Se vazar, troque `INGEST_TOKEN`; o histórico não fica exposto.
- A chave dos nomes só lê a lista de aparelhos. Se vazar, troque `NOMES_TOKEN`.
- A consulta aceita um único e-mail do Google, verificado.
- O código de acesso só volta para o endereço oficial do Claude ou para o `localhost`
  (Claude Code). Outro destino é recusado.
- Trocar o `MCP_SECRET` derruba todos os acessos.
- O log do Worker registra só erros, sem domínios nem IPs.

## Desligar

No MikroTik:

```
/system scheduler remove dns-log
/system script remove dns-log
/system logging remove [find action=dnslog]
/system logging action remove dnslog
```

## Limitações

- O buffer do MikroTik fica na RAM: ao reiniciar, perde-se o que ainda não foi enviado.
- Cabem 5000 linhas no buffer. Com a internet fora por muito tempo, as mais antigas saem.
- Aparelho com DNS próprio ou DNS criptografado (DoH) não aparece.
- Cada envio deixa uma linha do `fetch` no log normal do MikroTik.
- O log mostra a consulta, não se o domínio foi bloqueado.
