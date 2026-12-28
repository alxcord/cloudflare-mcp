// Acesso ao Backblaze B2 pela API nativa.
// A API nativa usa um token pronto, sem assinar cada chamada como a S3, o que
// economiza CPU. Precisa de uma chave restrita a um único bucket, com as
// permissões listFiles, readFiles e writeFiles.

const AUTORIZAR = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account";
const VALIDADE_SESSAO = 12 * 3600_000; // o token do B2 vale até 24 h

// Sessão reaproveitada enquanto o Worker estiver ativo
let sessao = null;

export class B2 {
  constructor(env) {
    this.env = env;
    this.chamadas = 0; // o plano gratuito permite 50 por execução
  }

  async buscar(url, opcoes) {
    this.chamadas++;
    return fetch(url, opcoes);
  }

  /** Entra no B2 e guarda os endereços e o token. */
  async entrar() {
    if (sessao && sessao.chave === this.env.B2_KEY_ID && Date.now() < sessao.ate) return sessao;
    const credencial = btoa(`${this.env.B2_KEY_ID}:${this.env.B2_APPLICATION_KEY}`);
    const resposta = await this.buscar(AUTORIZAR, { headers: { Authorization: `Basic ${credencial}` } });
    if (!resposta.ok) throw new Error(`B2 recusou a chave (HTTP ${resposta.status})`);
    const dados = await resposta.json();
    const api = dados.apiInfo.storageApi;
    const bucket = api.allowed?.buckets?.[0];
    if (!bucket?.name) throw new Error("a chave do B2 precisa ser restrita a um bucket");
    sessao = {
      chave: this.env.B2_KEY_ID,
      ate: Date.now() + VALIDADE_SESSAO,
      token: dados.authorizationToken,
      api: `${api.apiUrl}/b2api/v4`,
      arquivos: `${api.downloadUrl}/file/${encodeURIComponent(bucket.name)}`,
      bucketId: bucket.id,
    };
    return sessao;
  }

  /** Chama com o token da sessão e, se ele venceu, entra de novo uma vez. */
  async comSessao(montar) {
    for (let tentativa = 1; ; tentativa++) {
      const s = await this.entrar();
      const resposta = await this.buscar(montar(s), { headers: { Authorization: s.token } });
      if (resposta.status !== 401 || tentativa === 2) return resposta;
      sessao = null;
    }
  }

  /** Conteúdo do arquivo, ou "" se ele não existir. */
  async ler(caminho) {
    const resposta = await this.comSessao((s) => `${s.arquivos}/${caminho}`);
    if (resposta.status === 404) return "";
    if (!resposta.ok) throw new Error(`B2 não leu ${caminho} (HTTP ${resposta.status})`);
    return resposta.text();
  }

  /** Nomes dos arquivos com o prefixo (até 1000). */
  async listar(prefixo) {
    const resposta = await this.comSessao(
      (s) => `${s.api}/b2_list_file_names?${new URLSearchParams({ bucketId: s.bucketId, prefix: prefixo, maxFileCount: "1000" })}`
    );
    if (!resposta.ok) throw new Error(`B2 não listou ${prefixo} (HTTP ${resposta.status})`);
    return (await resposta.json()).files.map((a) => a.fileName);
  }

  /** Grava (ou substitui) um arquivo de texto. Tenta de novo uma vez se o B2 pedir. */
  async gravar(caminho, texto) {
    const corpo = new TextEncoder().encode(texto);
    const sha1 = [...new Uint8Array(await crypto.subtle.digest("SHA-1", corpo))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    for (let tentativa = 1; ; tentativa++) {
      const destino = await this.comSessao((s) => `${s.api}/b2_get_upload_url?bucketId=${s.bucketId}`);
      if (!destino.ok) throw new Error(`B2 não liberou o envio (HTTP ${destino.status})`);
      const { uploadUrl, authorizationToken } = await destino.json();
      const resposta = await this.buscar(uploadUrl, {
        method: "POST",
        headers: {
          Authorization: authorizationToken,
          "X-Bz-File-Name": caminho, // só letras, números, "/", "-" e "."
          "Content-Type": "text/tab-separated-values; charset=utf-8",
          "X-Bz-Content-Sha1": sha1,
        },
        body: corpo,
      });
      if (resposta.ok) return;
      const passageiro = [401, 408, 429, 503].includes(resposta.status);
      if (!passageiro || tentativa === 2) throw new Error(`B2 não gravou ${caminho} (HTTP ${resposta.status})`);
    }
  }
}

/** Só para os testes: esquece a sessão guardada. */
export function esquecerSessao() {
  sessao = null;
}
