// B2 e Google de mentira para os testes: troca o fetch global e guarda tudo na memória.
export function ligarB2Falso() {
  const arquivos = new Map([["config/dispositivos.txt", "192.168.0.46 pc-sala\n192.168.0.50 notebook\n"]]);
  const estado = { arquivos, chamadas: 0, email: "dono@exemplo.com", emailVerificado: true, falharEnvio: 0 };

  globalThis.fetch = async (endereco, opcoes = {}) => {
    estado.chamadas++;
    const url = new URL(endereco);
    if (url.pathname.endsWith("/b2_authorize_account")) {
      return Response.json({
        authorizationToken: "sessao",
        apiInfo: { storageApi: {
          apiUrl: "https://api.b2.teste", downloadUrl: "https://f.b2.teste",
          allowed: { buckets: [{ id: "b1", name: "balde" }] },
        } },
      });
    }
    if (url.pathname.endsWith("/b2_get_upload_url")) {
      return Response.json({ uploadUrl: "https://envio.b2.teste/x", authorizationToken: "envio" });
    }
    if (url.pathname.endsWith("/b2_list_file_names")) {
      const nomes = [...arquivos.keys()].filter((n) => n.startsWith(url.searchParams.get("prefix"))).sort();
      return Response.json({ files: nomes.slice(0, 1000).map((fileName) => ({ fileName })) });
    }
    if (url.hostname === "envio.b2.teste") {
      if (estado.falharEnvio-- > 0) return new Response("ocupado", { status: 503 });
      arquivos.set(opcoes.headers["X-Bz-File-Name"], new TextDecoder().decode(opcoes.body));
      return Response.json({});
    }
    if (url.hostname === "f.b2.teste") {
      const texto = arquivos.get(url.pathname.replace("/file/balde/", ""));
      return texto === undefined ? new Response("", { status: 404 }) : new Response(texto);
    }
    if (url.href === "https://oauth2.googleapis.com/token") {
      const dados = {
        iss: "https://accounts.google.com", aud: "google-id", exp: Date.now() / 1000 + 60,
        email: estado.email, email_verified: estado.emailVerificado,
      };
      return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(dados)).toString("base64url")}.x` });
    }
    throw new Error(`chamada inesperada: ${url.href}`);
  };
  return estado;
}

export const ENV = {
  FUSO_HORAS: "-3",
  INGEST_TOKEN: "chave-de-escrita",
  NOMES_TOKEN: "chave-de-nomes",
  B2_KEY_ID: "id",
  B2_APPLICATION_KEY: "chave",
  GOOGLE_CLIENT_ID: "google-id",
  GOOGLE_CLIENT_SECRET: "google-segredo",
  ALLOWED_EMAIL: "dono@exemplo.com",
  MCP_SECRET: "segredo-de-teste",
};
