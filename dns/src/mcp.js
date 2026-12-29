// Protocolo MCP (JSON-RPC 2.0 sobre HTTP), sem SDK. Só as ferramentas salvar_* gravam.

import { lerDispositivos, salvarDispositivos } from "./dispositivos.js";
import { detalhar, resumir, ultimoLote } from "./historico.js";
import { consultarPresenca } from "./presenca.js";
import { agoraLocal, formatar } from "./registros.js";
import { lerVigiados, salvarVigiados } from "./vigiados.js";

const LIMITE_LINHAS = 500;

const FILTROS = {
  dispositivo: { type: "string", description: "Nome do aparelho ou IP (ver situacao_dns). Omitido = todos" },
  dominio: { type: "string", description: "Trecho do domínio, ex.: netflix" },
  limite: { type: "integer", description: `Máximo de linhas (até ${LIMITE_LINHAS})` },
};

const FERRAMENTAS = [
  {
    name: "resumir_dns",
    description:
      "Totais de consultas DNS da rede de casa num período de até 7 dias por chamada, por domínio, aparelho ou dia. " +
      "As duas últimas horas podem ainda não ter entrado; para elas use consultar_dns.",
    inputSchema: {
      type: "object",
      properties: {
        inicio: { type: "string", description: "Primeiro dia, AAAA-MM-DD" },
        fim: { type: "string", description: "Último dia, AAAA-MM-DD (padrão: o mesmo do início)" },
        agrupar: { type: "string", enum: ["dominio", "dispositivo", "dia"], description: "Padrão: dominio" },
        ...FILTROS,
      },
      required: ["inicio"],
    },
  },
  {
    name: "consultar_dns",
    description:
      "Consultas DNS de um dia com horário, das mais recentes para as mais antigas, em até 12 horas por vez. " +
      "Repetições do mesmo domínio no mesmo lote de 5 minutos vêm somadas, com o primeiro horário.",
    inputSchema: {
      type: "object",
      properties: {
        data: { type: "string", description: "Dia, AAAA-MM-DD (horário de Brasília)" },
        hora_inicio: { type: "integer", description: "Primeira hora, 0 a 23" },
        hora_fim: { type: "integer", description: "Última hora, 0 a 23, incluída inteira" },
        ...FILTROS,
      },
      required: ["data", "hora_inicio", "hora_fim"],
    },
  },
  {
    name: "situacao_dns",
    description: "Data e hora atuais, horário do último lote recebido do MikroTik nomes dos aparelhos e os vigiados.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "consultar_presenca",
    description:
      "Quando os computadores vigiados ficaram ligados: períodos e, por dia, a primeira vez que ligou, " +
      "a última que desligou e as horas de uso. O dia vira às 05h. desligou nulo = ainda ligado.",
    inputSchema: {
      type: "object",
      properties: {
        inicio: { type: "string", description: "Primeiro dia, AAAA-MM-DD" },
        fim: { type: "string", description: "Último dia, AAAA-MM-DD (padrão: o mesmo do início)" },
        computador: { type: "string", description: "Nome do computador. Omitido = todos" },
      },
      required: ["inicio"],
    },
  },
].map((f) => ({ ...f, annotations: { readOnlyHint: true } }));

FERRAMENTAS.push({
  name: "salvar_dispositivos",
  description:
    "Dá, troca ou remove o nome de aparelhos da rede de casa. Envie todos numa chamada só. " +
    "Nome vazio remove. Os nomes atuais estão em situacao_dns.",
  inputSchema: {
    type: "object",
    properties: {
      dispositivos: {
        type: "array",
        items: {
          type: "object",
          properties: { ip: { type: "string" }, nome: { type: "string" } },
          required: ["ip", "nome"],
        },
      },
    },
    required: ["dispositivos"],
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
});

FERRAMENTAS.push({
  name: "salvar_vigiados",
  description:
    "Muda os aparelhos que o MikroTik vigia. De todos ficam registrados os horários ligados; com alerta " +
    "true também há notificação quando cai. Lista de IPs vazia remove. A lista atual está em " +
    "situacao_dns. O roteador aplica em até 30 minutos.",
  inputSchema: {
    type: "object",
    properties: {
      aparelhos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            nome: { type: "string", description: "Letras, números e hífen" },
            alerta: { type: "boolean", description: "Notificar quando cair (padrão: false)" },
            ips: { type: "array", items: { type: "string" }, description: "Um IP por placa de rede" },
          },
          required: ["nome", "ips"],
        },
      },
    },
    required: ["aparelhos"],
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
});

/** Aceita IP ou nome do aparelho e devolve o IP. */
function acharIp(dispositivos, texto) {
  if (!texto) return undefined;
  const procurado = texto.trim().toLowerCase();
  if (/^[\d.]+$/.test(procurado) || procurado.includes(":")) return procurado;
  const nomes = [...dispositivos].filter(([, nome]) => nome.toLowerCase().includes(procurado));
  const exato = nomes.find(([, nome]) => nome.toLowerCase() === procurado);
  if (exato) return exato[0];
  if (nomes.length === 1) return nomes[0][0];
  if (nomes.length > 1) throw new Error(`"${texto}" serve para: ${nomes.map(([, n]) => n).join(", ")}`);
  throw new Error(`aparelho "${texto}" não encontrado`);
}

async function chamar(env, nome, args) {
  if (nome === "salvar_dispositivos") {
    return { dispositivos: Object.fromEntries(await salvarDispositivos(env, args.dispositivos)) };
  }
  if (nome === "salvar_vigiados") {
    return { vigiados: Object.fromEntries(await salvarVigiados(env, args.aparelhos)) };
  }
  if (nome === "consultar_presenca") return consultarPresenca(env, args, agoraLocal(env));
  const dispositivos = await lerDispositivos(env);
  const nomear = (ip) => dispositivos.get(ip) || ip;
  const filtros = {
    ip: acharIp(dispositivos, args.dispositivo),
    dominio: args.dominio?.trim().toLowerCase() || undefined,
    limite: args.limite ? Math.min(Math.max(args.limite, 1), LIMITE_LINHAS) : undefined,
  };

  if (nome === "resumir_dns") {
    const { inicio, fim, agrupar } = args;
    const r = await resumir(env, { inicio, fim, agrupar, ...filtros });
    if (agrupar === "dispositivo") r.itens.forEach((i) => (i.chave = nomear(i.chave)));
    return r;
  }
  if (nome === "consultar_dns") {
    const r = await detalhar(env, {
      data: args.data, horaInicio: args.hora_inicio, horaFim: args.hora_fim, ...filtros,
    });
    r.itens = r.itens.map(({ ip, ...resto }) => ({ dispositivo: nomear(ip), ...resto }));
    return r;
  }
  if (nome === "situacao_dns") {
    return {
      agora: formatar(agoraLocal(env)),
      ultimoLote: await ultimoLote(env),
      dispositivos: Object.fromEntries(dispositivos),
      vigiados: Object.fromEntries(await lerVigiados(env)),
    };
  }
  throw new Error(`ferramenta desconhecida: ${nome}`);
}

/** Responde uma mensagem JSON-RPC, ou null se for só uma notificação. */
export async function responder(env, mensagem) {
  const { id, method, params } = mensagem || {};
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (id === undefined) return null;

  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-dns", version: "1.0.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: FERRAMENTAS });
    case "tools/call":
      try {
        const resultado = await chamar(env, params?.name, params?.arguments || {});
        return ok({ content: [{ type: "text", text: JSON.stringify(resultado) }] });
      } catch (erro) {
        return ok({ content: [{ type: "text", text: `Erro: ${erro.message}` }], isError: true });
      }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `método não suportado: ${method}` } };
  }
}
