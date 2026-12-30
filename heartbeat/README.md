# heartbeat

Avisa no celular, pelo Pushover, quando a rede de casa cai e quando volta. Também avisa quando
um aparelho sempre ligado da rede para de responder. O aviso vem de fora de casa porque, sem
internet, o próprio roteador não consegue mandar nada.

- Worker: `heartbeat` (não é MCP)
- Rota de batida: `https://heartbeat.<seu-usuario>.workers.dev/beat`
- Código: [`src/`](./src), testes em [`test/`](./test)
- Script do roteador: [`mikrotik/heartbeat.rsc`](./mikrotik/heartbeat.rsc)

```
MikroTik ──POST /beat (5 min, com dados)──▶ Worker ──▶ KV (última batida e estado)
                                  cron (5 min) ──┘──▶ Pushover
```

## Como funciona

| Situação | O que acontece |
|---|---|
| Sem batida por mais de 10 minutos | Aviso de prioridade alta, uma vez só. Chega entre 10 e 15 minutos depois da queda |
| Primeira batida depois da queda | Aviso de que a rede voltou, com o tempo fora |
| Aparelho sem resposta em 2 batidas seguidas | Aviso com o nome do aparelho. Uma falha isolada não avisa |
| Aparelho volta a responder | Aviso com o tempo fora |
| Casa inteira fora | Só o aviso da rede, nenhum por aparelho |

O MikroTik faz o ping dos aparelhos, por IP ou por MAC, e manda o resultado junto com a batida. A lista de
aparelhos fica só no script do roteador, não neste repositório.

## A batida

`POST /beat` com `Authorization: Bearer <HEARTBEAT_TOKEN>`. O corpo é opcional, um objeto JSON
de até 4 KB:

```json
{
  "versao": "7.25.3",
  "ligadoHa": "3d04:12:00",
  "cpu": 4,
  "memLivre": 80000000,
  "memTotal": 134217728,
  "dnsCacheUsado": 512,
  "dispositivos": { "servidor": true, "deco-sala": false }
}
```

Só `dispositivos` tem significado para o Worker: cada valor é `true` (respondeu) ou `false`. Os
outros campos ficam guardados como chegaram e aparecem no `/status`, então dá para mandar mais
coisa (latência, perda de pacotes) mudando só o script. Batida sem corpo, com JSON inválido ou
com campo desconhecido vale do mesmo jeito como sinal de vida.

`GET /status` com a mesma chave devolve a última batida, o IP público visto, a última leitura
dos dados e o estado de cada aparelho.

## Limites

| Limite | Valor | Uso |
|---|---|---|
| Gravações no KV (Free) | 1000 por dia | Cerca de 290: uma por batida, mais as quedas |
| Consistência do KV | Até 60 s | Irrelevante numa janela de 10 minutos |
| Notificações (Pushover) | 10 mil por mês | Só nas quedas e voltas |

## Configuração

### 1. Worker

1. Crie o Worker `heartbeat` no painel e conecte a este repositório, com o caminho `/heartbeat`.
2. Deploy command: `npx wrangler deploy`. Não há domínio próprio.
3. O KV não precisa ser criado antes. O `wrangler.toml` declara o binding `HEARTBEAT` sem `id`,
   e o primeiro deploy cria o namespace e o liga ao Worker. Ele aparece no painel em
   **Storage & Databases > KV**.
4. Em **Settings > Variables and Secrets** (as de runtime, não as de build), adicione como
   **Secret**:

   | Nome | Valor |
   |---|---|
   | `HEARTBEAT_TOKEN` | Chave nova, só para o MikroTik |
   | `PUSHOVER_TOKEN` | Token da aplicação no Pushover |
   | `PUSHOVER_USER` | User key do Pushover |

   Para gerar a chave nova no PowerShell:

   ```powershell
   $b = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | % { $_.ToString('x2') })
   ```

5. Teste sem credencial, que deve responder 401:

   ```powershell
   curl.exe -i -X POST https://heartbeat.<seu-usuario>.workers.dev/beat
   ```

### 2. MikroTik

1. Crie o script `chave-heartbeat` com o `HEARTBEAT_TOKEN` (comando no topo do arquivo). Em
   `mikrotik/heartbeat.rsc`, troque `SEU_ENDERECO`, a faixa da rede e a lista
   `vigiar`. Ponha só aparelhos que ficam sempre ligados. Cada um vai por IP, quando tem reserva
   no DHCP, ou por MAC, quando não tem (por exemplo, uma unidade secundária de um mesh). Pelo MAC,
   o script acha o IP atual na tabela ARP. Se ele não responde, varre a rede uma vez por 10
   segundos com `/tool ip-scan` e tenta de novo, então uma troca de IP não vira aviso de queda.
2. Cole no terminal do Winbox.
3. Teste com `/system script run heartbeat`. O `/status` deve mostrar a batida e os dados.
4. Limpe o log normal, porque o RouterOS registra nele o texto do script, com a chave:
   `/system logging action clear action=memory`

Com o script [`vigia`](../dns/mikrotik/vigia.rsc) instalado, a lista `vigiar` deixa de valer: o
heartbeat passa a vigiar os aparelhos com alerta `sim` em `flash/vigiados.txt`, mudada pelo Claude.

Para mudar a lista sem ele, edite o script em **System > Scripts**. Um aparelho que sai da lista
sai também do estado no Worker.

O endereço é o `workers.dev` porque, no domínio próprio, o Bot Fight Mode pode barrar uma
chamada que não vem de navegador. Não desligue o `check-certificate`.

## Segurança

- A chave do MikroTik só grava a batida e lê o `/status`. Se vazar, troque `HEARTBEAT_TOKEN`.
- O log do Worker registra só erros, sem dados.

## Desligar

No MikroTik:

```
/system scheduler remove heartbeat
/system script remove heartbeat
```

Depois de uns 10 minutos chega o aviso de queda. Para não receber, apague o Worker antes.
