// MCP Worker - leitura e escrita real no GitHub via Cloudflare Workers
// Arquivo unico, sem build/npm.
//
// Secrets necessarios (aba Settings > Variables and Secrets do Worker):
//   PAT         - GitHub fine-grained personal access token
//                 (Contents: Read and write, Pull requests: Read and write,
//                  Issues: Read and write, Actions: Read-only, Pages: Read-only)
//
// Rotas: OAuth (ver ../shared/oauth.js) e POST /mcp
//
// As ferramentas sao dedicadas por operacao (whoami, list_dir, read_file, write_file,
// push_files, delete_file, e o bloco de branches e pull requests), diferente do mcp-wger que
// expoe ferramentas genericas de REST: a parte da API do GitHub usada aqui e pequena, estavel e
// bem conhecida, entao vale a pena o Worker saber exatamente o que cada operacao faz (inclusive
// orquestrar a Git Trees API no push_files, que sao 5 chamadas encadeadas).
//
// Autenticacao: OAuth 2.1 + PKCE sem estado, no modulo ../shared/oauth.js
//   MCP_SECRET  - assina os tokens (trocar o valor revoga tudo)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_EMAIL - login com a conta Google.
//   Sem esses tres, a tela de aprovacao pede o MCP_SECRET.

import { handleOAuth, requireAccess } from '../shared/oauth.js';

const GITHUB_API = 'https://api.github.com';
const MERGE_METHODS = ['merge', 'squash', 'rebase'];
const REVIEW_EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];
const DIFF_MAX_CHARS = 60000;          // corta diffs gigantes antes de devolver ao Claude
const ISSUE_STATES = ['open', 'closed', 'all'];

// ---------- JSON-RPC helpers ----------

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// ---------- Tools ----------

const TOOLS = [
  {
    name: 'whoami',
    description: 'Retorna o usuario do GitHub autenticado pelo token configurado.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_dir',
    description: 'Lista arquivos e pastas de um diretorio de um repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string', description: 'Caminho do diretorio, vazio para a raiz' },
        ref: { type: 'string', description: 'Branch, tag ou SHA (opcional)' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'read_file',
    description: 'Le o conteudo de um arquivo de um repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string' },
        ref: { type: 'string' }
      },
      required: ['owner', 'repo', 'path']
    }
  },
  {
    name: 'write_file',
    description: 'Cria ou atualiza um unico arquivo em um repo do GitHub (um commit).',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string' },
        content: { type: 'string', description: 'Novo conteudo do arquivo, texto puro (UTF-8)' },
        message: { type: 'string', description: 'Mensagem do commit' },
        branch: { type: 'string' }
      },
      required: ['owner', 'repo', 'path', 'content', 'message']
    }
  },
  {
    name: 'push_files',
    description: 'Cria ou atualiza varios arquivos em um unico commit num repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string' },
        message: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' }
            },
            required: ['path', 'content']
          }
        }
      },
      required: ['owner', 'repo', 'message', 'files']
    }
  },
  {
    name: 'delete_file',
    description: 'Apaga um unico arquivo de um repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string' },
        message: { type: 'string' },
        branch: { type: 'string' }
      },
      required: ['owner', 'repo', 'path', 'message']
    }
  },
  {
    name: 'list_branches',
    description: 'Lista as branches de um repo do GitHub, com o SHA do ultimo commit de cada uma.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        per_page: { type: 'number', description: 'Quantas branches trazer (padrao 100, maximo 100)' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'create_branch',
    description: 'Cria uma nova branch em um repo do GitHub a partir de outra branch ou de um commit.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Nome da branch nova' },
        from: { type: 'string', description: 'Branch ou SHA de origem (padrao: branch default do repo)' }
      },
      required: ['owner', 'repo', 'branch']
    }
  },
  {
    name: 'delete_branch',
    description: 'Apaga uma branch remota de um repo do GitHub. Nunca apaga a branch default.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string' }
      },
      required: ['owner', 'repo', 'branch']
    }
  },
  {
    name: 'list_pull_requests',
    description: 'Lista os pull requests de um repo do GitHub, abertos, fechados ou todos.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open, closed ou all (padrao: open)' },
        base: { type: 'string', description: 'Filtra por branch de destino' },
        head: { type: 'string', description: 'Filtra por branch de origem, formato owner:branch' },
        per_page: { type: 'number', description: 'Quantos PRs trazer (padrao 30, maximo 100)' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'get_pull_request',
    description: 'Retorna os detalhes de um pull request: titulo, descricao, estado, branches, se da para mergear e quantos arquivos mudaram.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number', description: 'Numero do pull request' }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'get_pull_request_diff',
    description: 'Retorna o diff unificado de um pull request, para revisar o que mudou antes de comentar, aprovar ou mergear.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        max_chars: { type: 'number', description: 'Tamanho maximo do diff devolvido (padrao 60000)' }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'create_pull_request',
    description: 'Abre um novo pull request em um repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        head: { type: 'string', description: 'Branch de origem, com as mudancas' },
        base: { type: 'string', description: 'Branch de destino (padrao: branch default do repo)' },
        body: { type: 'string', description: 'Descricao do PR' },
        draft: { type: 'boolean', description: 'Abrir como rascunho (padrao false)' }
      },
      required: ['owner', 'repo', 'title', 'head']
    }
  },
  {
    name: 'update_pull_request',
    description: 'Altera titulo, descricao, branch base ou estado (open/closed) de um pull request existente.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        title: { type: 'string' },
        body: { type: 'string' },
        base: { type: 'string' },
        state: { type: 'string', description: 'open ou closed' }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'merge_pull_request',
    description: 'Faz o merge de um pull request. O metodo pode ser merge, squash ou rebase.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        method: { type: 'string', description: 'merge, squash ou rebase (padrao: squash)' },
        commit_title: { type: 'string' },
        commit_message: { type: 'string' }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'comment_pull_request',
    description: 'Escreve um comentario geral na conversa de um pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        body: { type: 'string' }
      },
      required: ['owner', 'repo', 'number', 'body']
    }
  },
  {
    name: 'review_pull_request',
    description: 'Cria uma revisao em um pull request, com comentario geral e, se quiser, comentarios em linhas especificas do diff. O evento pode ser COMMENT, APPROVE ou REQUEST_CHANGES.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        event: { type: 'string', description: 'COMMENT, APPROVE ou REQUEST_CHANGES (padrao: COMMENT)' },
        body: { type: 'string', description: 'Texto geral da revisao' },
        comments: {
          type: 'array',
          description: 'Comentarios em linhas especificas do diff',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Caminho do arquivo' },
              line: { type: 'number', description: 'Linha no arquivo depois da mudanca' },
              body: { type: 'string' },
              side: { type: 'string', description: 'RIGHT (padrao) ou LEFT' }
            },
            required: ['path', 'line', 'body']
          }
        }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'list_issues',
    description: 'Lista as issues de um repo do GitHub, abertas, fechadas ou todas. Nao inclui pull requests na lista.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open, closed ou all (padrao: open)' },
        labels: { type: 'string', description: 'Lista de labels separadas por virgula' },
        per_page: { type: 'number', description: 'Quantas issues trazer (padrao 30, maximo 100)' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'get_issue',
    description: 'Retorna os detalhes de uma issue: titulo, descricao, estado, labels e responsaveis.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'create_issue',
    description: 'Abre uma nova issue em um repo do GitHub.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } }
      },
      required: ['owner', 'repo', 'title']
    }
  },
  {
    name: 'update_issue',
    description: 'Altera titulo, descricao, estado (open/closed), labels ou responsaveis de uma issue existente.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', description: 'open ou closed' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } }
      },
      required: ['owner', 'repo', 'number']
    }
  },
  {
    name: 'comment_issue',
    description: 'Escreve um comentario em uma issue.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        body: { type: 'string' }
      },
      required: ['owner', 'repo', 'number', 'body']
    }
  },
  {
    name: 'list_workflow_runs',
    description: 'Lista execucoes de workflow (Actions) de um repo, mais recentes primeiro.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        workflow: { type: 'string', description: 'Nome do arquivo do workflow (ex: deploy.yml) ou o id numerico, opcional' },
        branch: { type: 'string' },
        status: { type: 'string', description: 'queued, in_progress, completed, success, failure, etc (opcional)' },
        per_page: { type: 'number', description: 'Quantas execucoes trazer (padrao 20, maximo 100)' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'get_workflow_run',
    description: 'Retorna os detalhes de uma execucao de workflow: status, conclusao, branch, commit e duracao.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' }
      },
      required: ['owner', 'repo', 'run_id']
    }
  },
  {
    name: 'list_workflow_run_jobs',
    description: 'Lista os jobs de uma execucao de workflow, com os steps de cada um e onde falhou, se falhou.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' }
      },
      required: ['owner', 'repo', 'run_id']
    }
  },
  {
    name: 'get_pages_site',
    description: 'Retorna a configuracao do GitHub Pages de um repo: URL publicada, status, source (branch/pasta) e se e um dominio customizado.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' }
      },
      required: ['owner', 'repo']
    }
  },
  {
    name: 'get_pages_build_status',
    description: 'Retorna o status do ultimo build/deploy do GitHub Pages: sucesso, erro (com mensagem) ou construindo.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' }
      },
      required: ['owner', 'repo']
    }
  }
];

async function gh(env, path, opts = {}) {
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${env.PAT}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'alexcordeiro-mcp-worker',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {})
    }
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && data.message) ? data.message : `GitHub API error ${res.status}`;
    throw new Error(`${res.status} ${msg}`);
  }
  return data;
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  bytes.forEach(b => binary += String.fromCharCode(b));
  return btoa(binary);
}
function b64decode(b64) {
  const binary = atob(b64.replace(/\n/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function getRefSha(env, owner, repo, branch) {
  const ref = await gh(env, `/repos/${owner}/${repo}/git/ref/heads/${branch}`);
  return ref.object.sha;
}

async function getDefaultBranch(env, owner, repo) {
  const info = await gh(env, `/repos/${owner}/${repo}`);
  return info.default_branch;
}

async function toolWhoami(env) {
  const me = await gh(env, '/user');
  return { login: me.login, name: me.name, id: me.id };
}

async function toolListDir(env, args) {
  const { owner, repo, path = '', ref } = args;
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const data = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}${q}`);
  if (!Array.isArray(data)) {
    return [{ name: data.name, path: data.path, type: data.type, size: data.size }];
  }
  return data.map(d => ({ name: d.name, path: d.path, type: d.type, size: d.size }));
}

async function toolReadFile(env, args) {
  const { owner, repo, path, ref } = args;
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const data = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}${q}`);
  if (Array.isArray(data) || data.type !== 'file') {
    throw new Error(`${path} nao e um arquivo`);
  }
  return { path: data.path, sha: data.sha, content: b64decode(data.content) };
}

async function toolWriteFile(env, args) {
  const { owner, repo, path, content, message, branch = 'main' } = args;
  let sha;
  try {
    const existing = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`);
    if (!Array.isArray(existing)) sha = existing.sha;
  } catch (e) {
    // arquivo ainda nao existe - ok, sera criado
  }
  const body = {
    message,
    content: b64encode(content),
    branch,
    ...(sha ? { sha } : {})
  };
  const data = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`, {
    method: 'PUT',
    body: JSON.stringify(body)
  });
  return { path, commit: data.commit && data.commit.sha };
}

async function toolDeleteFile(env, args) {
  const { owner, repo, path, message, branch = 'main' } = args;
  const existing = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`);
  if (Array.isArray(existing)) throw new Error(`${path} nao e um arquivo`);
  const data = await gh(env, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`, {
    method: 'DELETE',
    body: JSON.stringify({ message, sha: existing.sha, branch })
  });
  return { path, commit: data.commit && data.commit.sha };
}

async function toolPushFiles(env, args) {
  const { owner, repo, branch = 'main', message, files } = args;
  const baseSha = await getRefSha(env, owner, repo, branch);
  const baseCommit = await gh(env, `/repos/${owner}/${repo}/git/commits/${baseSha}`);
  const baseTreeSha = baseCommit.tree.sha;

  const blobs = [];
  for (const f of files) {
    const blob = await gh(env, `/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: f.content, encoding: 'utf-8' })
    });
    blobs.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  const newTree = await gh(env, `/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTreeSha, tree: blobs })
  });

  const newCommit = await gh(env, `/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: newTree.sha, parents: [baseSha] })
  });

  await gh(env, `/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: newCommit.sha })
  });

  return { commit: newCommit.sha, files: files.map(f => f.path) };
}

// ---------- Branches ----------

async function toolListBranches(env, args) {
  const { owner, repo, per_page = 100 } = args;
  const limit = Math.min(Math.max(Number(per_page) || 100, 1), 100);
  const data = await gh(env, `/repos/${owner}/${repo}/branches?per_page=${limit}`);
  const def = await getDefaultBranch(env, owner, repo);
  return data.map(b => ({
    name: b.name,
    sha: b.commit && b.commit.sha,
    protected: b.protected,
    default: b.name === def
  }));
}

async function toolCreateBranch(env, args) {
  const { owner, repo, branch, from } = args;
  const source = from || await getDefaultBranch(env, owner, repo);
  let sha;
  try {
    sha = await getRefSha(env, owner, repo, source);
  } catch (e) {
    // 'from' pode ter vindo como SHA de commit em vez de nome de branch
    sha = source;
  }
  const ref = await gh(env, `/repos/${owner}/${repo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha })
  });
  return { branch, from: source, sha: ref.object.sha };
}

async function toolDeleteBranch(env, args) {
  const { owner, repo, branch } = args;
  const def = await getDefaultBranch(env, owner, repo);
  if (branch === def) {
    throw new Error(`${branch} e a branch default de ${owner}/${repo} e nao pode ser apagada`);
  }
  await gh(env, `/repos/${owner}/${repo}/git/refs/heads/${branch}`, { method: 'DELETE' });
  return { branch, deleted: true };
}

// ---------- Pull requests ----------

function summarizePr(pr) {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft,
    head: pr.head && pr.head.ref,
    base: pr.base && pr.base.ref,
    author: pr.user && pr.user.login,
    url: pr.html_url
  };
}

async function toolListPullRequests(env, args) {
  const { owner, repo, state = 'open', base, head, per_page = 30 } = args;
  const limit = Math.min(Math.max(Number(per_page) || 30, 1), 100);
  const q = new URLSearchParams({ state, per_page: String(limit) });
  if (base) q.set('base', base);
  if (head) q.set('head', head);
  const data = await gh(env, `/repos/${owner}/${repo}/pulls?${q.toString()}`);
  return data.map(summarizePr);
}

async function toolGetPullRequest(env, args) {
  const { owner, repo, number } = args;
  const pr = await gh(env, `/repos/${owner}/${repo}/pulls/${number}`);
  return {
    ...summarizePr(pr),
    body: pr.body,
    merged: pr.merged,
    mergeable: pr.mergeable,
    mergeable_state: pr.mergeable_state,
    changed_files: pr.changed_files,
    additions: pr.additions,
    deletions: pr.deletions
  };
}

async function toolGetPullRequestDiff(env, args) {
  const { owner, repo, number, max_chars = DIFF_MAX_CHARS } = args;
  const limit = Math.max(Number(max_chars) || DIFF_MAX_CHARS, 1000);
  const raw = await gh(env, `/repos/${owner}/${repo}/pulls/${number}`, {
    headers: { 'Accept': 'application/vnd.github.v3.diff' }
  });
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  if (text.length > limit) {
    return { number, truncated: true, diff: `${text.slice(0, limit)}\n... [diff truncado em ${limit} caracteres]` };
  }
  return { number, truncated: false, diff: text };
}

async function toolCreatePullRequest(env, args) {
  const { owner, repo, title, head, base, body, draft = false } = args;
  const target = base || await getDefaultBranch(env, owner, repo);
  const pr = await gh(env, `/repos/${owner}/${repo}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title, head, base: target, draft, ...(body ? { body } : {}) })
  });
  return summarizePr(pr);
}

async function toolUpdatePullRequest(env, args) {
  const { owner, repo, number, title, body, base, state } = args;
  const patch = {};
  if (title !== undefined) patch.title = title;
  if (body !== undefined) patch.body = body;
  if (base !== undefined) patch.base = base;
  if (state !== undefined) {
    if (state !== 'open' && state !== 'closed') throw new Error(`Estado invalido: ${state}. Use open ou closed.`);
    patch.state = state;
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('Nada para atualizar: informe title, body, base ou state');
  }
  const pr = await gh(env, `/repos/${owner}/${repo}/pulls/${number}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
  return summarizePr(pr);
}

async function toolMergePullRequest(env, args) {
  const { owner, repo, number, method = 'squash', commit_title, commit_message } = args;
  if (!MERGE_METHODS.includes(method)) {
    throw new Error(`Metodo de merge invalido: ${method}. Use ${MERGE_METHODS.join(', ')}.`);
  }
  const data = await gh(env, `/repos/${owner}/${repo}/pulls/${number}/merge`, {
    method: 'PUT',
    body: JSON.stringify({
      merge_method: method,
      ...(commit_title ? { commit_title } : {}),
      ...(commit_message ? { commit_message } : {})
    })
  });
  return { number, merged: data.merged, sha: data.sha, message: data.message };
}

async function toolCommentPullRequest(env, args) {
  const { owner, repo, number, body } = args;
  const c = await gh(env, `/repos/${owner}/${repo}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body })
  });
  return { id: c.id, url: c.html_url };
}

async function toolReviewPullRequest(env, args) {
  const { owner, repo, number, event = 'COMMENT', body, comments } = args;
  if (!REVIEW_EVENTS.includes(event)) {
    throw new Error(`Evento de revisao invalido: ${event}. Use ${REVIEW_EVENTS.join(', ')}.`);
  }
  const hasComments = Array.isArray(comments) && comments.length > 0;
  if ((event === 'COMMENT' || event === 'REQUEST_CHANGES') && !body && !hasComments) {
    throw new Error(`O evento ${event} exige um texto em body ou pelo menos um comentario em comments.`);
  }
  const payload = { event, ...(body ? { body } : {}) };
  if (hasComments) {
    payload.comments = comments.map(c => ({
      path: c.path,
      line: c.line,
      body: c.body,
      ...(c.side ? { side: c.side } : {})
    }));
  }
  const review = await gh(env, `/repos/${owner}/${repo}/pulls/${number}/reviews`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return { id: review.id, state: review.state, url: review.html_url };
}

// ---------- Issues ----------

function summarizeIssue(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    author: issue.user && issue.user.login,
    labels: (issue.labels || []).map(l => (typeof l === 'string' ? l : l.name)),
    assignees: (issue.assignees || []).map(a => a.login),
    url: issue.html_url
  };
}

async function toolListIssues(env, args) {
  const { owner, repo, state = 'open', labels, per_page = 30 } = args;
  if (!ISSUE_STATES.includes(state)) {
    throw new Error(`Estado invalido: ${state}. Use ${ISSUE_STATES.join(', ')}.`);
  }
  const limit = Math.min(Math.max(Number(per_page) || 30, 1), 100);
  const q = new URLSearchParams({ state, per_page: String(limit) });
  if (labels) q.set('labels', labels);
  const data = await gh(env, `/repos/${owner}/${repo}/issues?${q.toString()}`);
  // a API de issues do GitHub tambem devolve pull requests; filtra fora
  return data.filter(i => !i.pull_request).map(summarizeIssue);
}

async function toolGetIssue(env, args) {
  const { owner, repo, number } = args;
  const issue = await gh(env, `/repos/${owner}/${repo}/issues/${number}`);
  if (issue.pull_request) throw new Error(`${owner}/${repo}#${number} e um pull request, nao uma issue`);
  return { ...summarizeIssue(issue), body: issue.body };
}

async function toolCreateIssue(env, args) {
  const { owner, repo, title, body, labels, assignees } = args;
  const issue = await gh(env, `/repos/${owner}/${repo}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title,
      ...(body ? { body } : {}),
      ...(labels ? { labels } : {}),
      ...(assignees ? { assignees } : {})
    })
  });
  return summarizeIssue(issue);
}

async function toolUpdateIssue(env, args) {
  const { owner, repo, number, title, body, state, labels, assignees } = args;
  const patch = {};
  if (title !== undefined) patch.title = title;
  if (body !== undefined) patch.body = body;
  if (labels !== undefined) patch.labels = labels;
  if (assignees !== undefined) patch.assignees = assignees;
  if (state !== undefined) {
    if (state !== 'open' && state !== 'closed') throw new Error(`Estado invalido: ${state}. Use open ou closed.`);
    patch.state = state;
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('Nada para atualizar: informe title, body, state, labels ou assignees');
  }
  const issue = await gh(env, `/repos/${owner}/${repo}/issues/${number}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
  return summarizeIssue(issue);
}

async function toolCommentIssue(env, args) {
  const { owner, repo, number, body } = args;
  const c = await gh(env, `/repos/${owner}/${repo}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body })
  });
  return { id: c.id, url: c.html_url };
}

// ---------- Actions ----------

function summarizeWorkflowRun(run) {
  return {
    id: run.id,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    branch: run.head_branch,
    commit: run.head_sha,
    event: run.event,
    url: run.html_url,
    created_at: run.created_at,
    updated_at: run.updated_at
  };
}

async function toolListWorkflowRuns(env, args) {
  const { owner, repo, workflow, branch, status, per_page = 20 } = args;
  const limit = Math.min(Math.max(Number(per_page) || 20, 1), 100);
  const q = new URLSearchParams({ per_page: String(limit) });
  if (branch) q.set('branch', branch);
  if (status) q.set('status', status);
  const base = workflow
    ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs`
    : `/repos/${owner}/${repo}/actions/runs`;
  const data = await gh(env, `${base}?${q.toString()}`);
  return (data.workflow_runs || []).map(summarizeWorkflowRun);
}

async function toolGetWorkflowRun(env, args) {
  const { owner, repo, run_id } = args;
  const run = await gh(env, `/repos/${owner}/${repo}/actions/runs/${run_id}`);
  return {
    ...summarizeWorkflowRun(run),
    run_attempt: run.run_attempt,
    run_started_at: run.run_started_at
  };
}

async function toolListWorkflowRunJobs(env, args) {
  const { owner, repo, run_id } = args;
  const data = await gh(env, `/repos/${owner}/${repo}/actions/runs/${run_id}/jobs`);
  return (data.jobs || []).map(job => ({
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    started_at: job.started_at,
    completed_at: job.completed_at,
    steps: (job.steps || []).map(s => ({
      name: s.name,
      status: s.status,
      conclusion: s.conclusion,
      number: s.number
    }))
  }));
}

// ---------- Pages ----------

async function toolGetPagesSite(env, args) {
  const { owner, repo } = args;
  const site = await gh(env, `/repos/${owner}/${repo}/pages`);
  return {
    url: site.html_url || site.url,
    status: site.status,
    cname: site.cname,
    custom_404: site.custom_404,
    https_enforced: site.https_enforced,
    source: site.source
  };
}

async function toolGetPagesBuildStatus(env, args) {
  const { owner, repo } = args;
  const build = await gh(env, `/repos/${owner}/${repo}/pages/builds/latest`);
  return {
    status: build.status,
    error: build.error && build.error.message ? build.error.message : null,
    commit: build.commit,
    duration_ms: build.duration,
    created_at: build.created_at,
    updated_at: build.updated_at
  };
}

async function callTool(env, name, args) {
  switch (name) {
    case 'whoami': return toolWhoami(env);
    case 'list_dir': return toolListDir(env, args);
    case 'read_file': return toolReadFile(env, args);
    case 'write_file': return toolWriteFile(env, args);
    case 'delete_file': return toolDeleteFile(env, args);
    case 'push_files': return toolPushFiles(env, args);
    case 'list_branches': return toolListBranches(env, args);
    case 'create_branch': return toolCreateBranch(env, args);
    case 'delete_branch': return toolDeleteBranch(env, args);
    case 'list_pull_requests': return toolListPullRequests(env, args);
    case 'get_pull_request': return toolGetPullRequest(env, args);
    case 'get_pull_request_diff': return toolGetPullRequestDiff(env, args);
    case 'create_pull_request': return toolCreatePullRequest(env, args);
    case 'update_pull_request': return toolUpdatePullRequest(env, args);
    case 'merge_pull_request': return toolMergePullRequest(env, args);
    case 'comment_pull_request': return toolCommentPullRequest(env, args);
    case 'review_pull_request': return toolReviewPullRequest(env, args);
    case 'list_issues': return toolListIssues(env, args);
    case 'get_issue': return toolGetIssue(env, args);
    case 'create_issue': return toolCreateIssue(env, args);
    case 'update_issue': return toolUpdateIssue(env, args);
    case 'comment_issue': return toolCommentIssue(env, args);
    case 'list_workflow_runs': return toolListWorkflowRuns(env, args);
    case 'get_workflow_run': return toolGetWorkflowRun(env, args);
    case 'list_workflow_run_jobs': return toolListWorkflowRunJobs(env, args);
    case 'get_pages_site': return toolGetPagesSite(env, args);
    case 'get_pages_build_status': return toolGetPagesBuildStatus(env, args);
    default: throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

// ---------- MCP JSON-RPC ----------

async function handleRpc(env, body) {
  const { id, method, params } = body;

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'alexcordeiro-github-mcp', version: '2.2.0' }
    });
  }
  if (method === 'notifications/initialized') {
    return null;
  }
  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: TOOLS });
  }
  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    try {
      const result = await callTool(env, name, args || {});
      return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      return jsonRpcResult(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
    }
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}

// ---------- Router ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const oauth = await handleOAuth(request, env, 'MCP GitHub');
    if (oauth) return oauth;

    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }
      const denied = await requireAccess(request, env);
      if (denied) return denied;

      let body;
      try {
        body = await request.json();
      } catch {
        return json(jsonRpcError(null, -32700, 'Parse error'), 400);
      }

      const isBatch = Array.isArray(body);
      const messages = isBatch ? body : [body];
      const results = [];
      for (const msg of messages) {
        const result = await handleRpc(env, msg);
        if (result) results.push(result);
      }
      if (results.length === 0) return new Response(null, { status: 204 });
      return json(isBatch ? results : results[0]);
    }

    return new Response('Not found', { status: 404 });
  }
};
