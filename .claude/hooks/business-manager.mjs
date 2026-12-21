#!/usr/bin/env node
// Registro automático de atividade no Business Manager, para sessões do Claude Code.
//
// Este arquivo fica em .claude/hooks/ de cada repositório acompanhado e é chamado
// pelos ganchos declarados em .claude/settings.json:
//
//   inicio     (gancho SessionStart)  anota quais commits já existiam quando a sessão começou.
//   fim        (gancho Stop)          ao fim de cada resposta, confere se a sessão gerou commits
//                                     ainda não registrados. Se gerou, pede ao Claude UMA frase
//                                     de resultado; se ele não escrever, registra assim mesmo,
//                                     com um texto automático.
//   registrar  (rodado pelo Claude)   envia a frase e a lista de commits da sessão ao painel.
//                                     A frase chega pela entrada do comando (não pela linha de
//                                     comando), para o terminal não mexer em "R$", crase ou aspas.
//   conferir   (rodado à mão)         testa a ligação com o painel sem gravar nada.
//
// O que NÃO está aqui: o token. Ele vem da variável de ambiente BUSINESS_MANAGER_TOKEN.
// Sem ela, este arquivo não faz nada e não atrapalha a sessão.
//
// Regras de segurança deste arquivo:
//   - nunca trava nem derruba a sessão: qualquer erro termina em silêncio, com saída 0;
//   - texto de commit não é lido nem repassado: só os códigos (sha) dos commits saem daqui;
//   - o git é chamado sem passar por um interpretador de comandos.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No Windows, impede que um "git.exe" deixado na pasta do repositório seja executado no lugar do git de verdade.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const ARQUIVO_DE_CONFIGURACAO = path.join(AQUI, "..", "business-manager.json");
const SESSAO = /^[A-Za-z0-9_-]{8,100}$/;
const SHA = /^[0-9a-f]{40,64}$/;
const MAXIMO_DE_COMMITS = 500;
const MAXIMO_DE_PONTAS = 400;

const modo = process.argv[2] ?? "";
// A pasta do repositório: este arquivo mora em <repositório>/.claude/hooks, então ela é achada
// pelo lugar do próprio arquivo, sem depender de onde o comando foi chamado.
const NO_LUGAR_CERTO = path.basename(AQUI) === "hooks" && path.basename(path.dirname(AQUI)) === ".claude";
const pasta = NO_LUGAR_CERTO ? path.resolve(AQUI, "..", "..") : process.env.CLAUDE_PROJECT_DIR || process.cwd();
// O comando que o Claude roda para registrar: caminho inteiro, para valer em qualquer pasta.
const ESTE_ARQUIVO = fileURLToPath(import.meta.url).split(path.sep).join("/");
const COMANDO = /^[A-Za-z0-9 _.:\/()@+~-]+$/.test(ESTE_ARQUIVO)
  ? `node "${ESTE_ARQUIVO}"`
  : "node .claude/hooks/business-manager.mjs";

function git(...argumentos) {
  return execFileSync("git", argumentos, {
    cwd: pasta, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  }).trim();
}

function lerConfiguracao() {
  try {
    const c = JSON.parse(fs.readFileSync(ARQUIVO_DE_CONFIGURACAO, "utf8"));
    const projeto = typeof c.projeto === "string" ? c.projeto.trim().toLowerCase() : "";
    const painel = typeof c.painel === "string" ? c.painel.trim().replace(/\/+$/, "") : "";
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projeto)) return null;
    // Só endereço seguro (https). O endereço local sem https existe para os testes.
    if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(painel) && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(painel)) return null;
    return { projeto, painel };
  } catch {
    return null;
  }
}

function lerEntrada() {
  try {
    const texto = fs.readFileSync(0, "utf8");
    const dados = JSON.parse(texto);
    return dados && typeof dados === "object" ? dados : {};
  } catch {
    return {};
  }
}

/** Onde o estado da sessão fica guardado: dentro da pasta .git, que nunca vai para o repositório. */
function arquivoDeEstado(sessao) {
  const pastaGit = git("rev-parse", "--absolute-git-dir");
  return path.join(pastaGit, "business-manager", `${sessao}.json`);
}

function lerEstado(sessao) {
  try {
    const e = JSON.parse(fs.readFileSync(arquivoDeEstado(sessao), "utf8"));
    if (!e || typeof e !== "object" || typeof e.inicio !== "number" || !Array.isArray(e.base)) return null;
    return {
      inicio: e.inicio,
      base: e.base.filter((s) => typeof s === "string" && SHA.test(s)),
      registrados: Array.isArray(e.registrados) ? e.registrados.filter((s) => typeof s === "string" && SHA.test(s)) : [],
      pedido: typeof e.pedido === "string" ? e.pedido : "",
    };
  } catch {
    return null;
  }
}

function gravarEstado(sessao, estado) {
  const arquivo = arquivoDeEstado(sessao);
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  fs.writeFileSync(arquivo, JSON.stringify(estado));
}

/** As pontas de todos os ramos (locais e remotos) neste momento. */
function pontasAtuais() {
  let saida = "";
  try {
    saida = git("for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes");
  } catch { /* repositório vazio */ }
  const pontas = new Set(saida.split("\n").map((l) => l.trim()).filter((l) => SHA.test(l)));
  try {
    const cabeca = git("rev-parse", "--verify", "--quiet", "HEAD");
    if (SHA.test(cabeca)) pontas.add(cabeca);
  } catch { /* sem commit ainda */ }
  return [...pontas].slice(0, MAXIMO_DE_PONTAS);
}

function estadoNovo() {
  return { inicio: Date.now(), base: pontasAtuais(), registrados: [], pedido: "" };
}

/** Commits que a sessão criou: os que não existiam no começo e foram feitos depois dele. */
function commitsDaSessao(estado) {
  const desde = new Date(estado.inicio - 60_000).toISOString();
  const argumentos = ["rev-list", `--max-count=${MAXIMO_DE_COMMITS}`, `--since=${desde}`, "--branches", "HEAD"];
  if (estado.base.length > 0) argumentos.push("--not", ...estado.base);
  let saida = "";
  try {
    saida = git(...argumentos);
  } catch {
    return [];
  }
  return saida.split("\n").map((l) => l.trim()).filter((l) => SHA.test(l));
}

async function enviar(configuracao, token, corpo) {
  if (typeof fetch !== "function") return { ok: false, status: 0 };
  try {
    const resposta = await fetch(`${configuracao.painel}/api/claude/atividade`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    let dados = null;
    try { dados = await resposta.json(); } catch { /* resposta sem corpo */ }
    return { ok: resposta.ok, status: resposta.status, dados };
  } catch {
    return { ok: false, status: 0 };
  }
}

function instrucao(sessao, quantos) {
  return [
    `Registro de atividade do Business Manager: esta sessão gerou ${quantos} ${quantos === 1 ? "commit ainda não registrado" : "commits ainda não registrados"} no painel.`,
    "Antes de encerrar, rode exatamente um comando, e nada mais. Copie as linhas abaixo como estão, trocando só FRASE e DETALHE:",
    `${COMANDO} registrar ${sessao} <<'BM_FIM'`,
    "FRASE",
    "DETALHE",
    "BM_FIM",
    "FRASE (primeira linha): uma frase, em português do Brasil, que descreve o resultado para o negócio de TODO o trabalho desta sessão até agora. Sem nome de arquivo, biblioteca, comando ou termo técnico.",
    'Certo: "Cadastro de alunos pronto para teste". Errado: "refatora AuthProvider e corrige hook".',
    "DETALHE (linhas seguintes): opcional; duas ou três frases simples com o que mais importa. Sem detalhe, deixe só a linha da frase.",
    "Descreva só o que foi feito de verdade. Não escreva BM_FIM dentro do texto.",
    "Depois do comando, encerre com uma linha dizendo que a atividade foi registrada.",
  ].join("\n");
}

// ---------------------------------------------------------------------------

async function aoIniciar() {
  const entrada = lerEntrada();
  const sessao = typeof entrada.session_id === "string" ? entrada.session_id : "";
  if (!SESSAO.test(sessao)) return;
  // Sessão retomada: o começo já está anotado e continua valendo.
  if (lerEstado(sessao)) return;
  gravarEstado(sessao, estadoNovo());
}

async function aoParar() {
  const entrada = lerEntrada();
  const sessao = typeof entrada.session_id === "string" ? entrada.session_id : "";
  if (!SESSAO.test(sessao)) return;

  const configuracao = lerConfiguracao();
  const token = (process.env.BUSINESS_MANAGER_TOKEN ?? "").trim();

  let estado = lerEstado(sessao);
  if (!estado) {
    // O gancho entrou no meio da sessão: daqui para a frente passa a contar.
    gravarEstado(sessao, estadoNovo());
    return;
  }
  if (!configuracao || !token) return;

  const commits = commitsDaSessao(estado);
  const pendentes = commits.filter((s) => !estado.registrados.includes(s));
  if (pendentes.length === 0) return;

  const marca = [...pendentes].sort().join(",");
  const jaPedido = estado.pedido === marca;
  if (entrada.stop_hook_active !== true && !jaPedido) {
    estado = { ...estado, pedido: marca };
    gravarEstado(sessao, estado);
    process.stdout.write(JSON.stringify({ decision: "block", reason: instrucao(sessao, pendentes.length) }));
    return;
  }

  // O Claude já foi avisado e não registrou: grava com texto automático, para nada se perder.
  const resposta = await enviar(configuracao, token, {
    projeto: configuracao.projeto,
    resumo: "Sessão do Claude Code sem resumo escrito",
    detalhe: null,
    commits,
    chave_de_idempotencia: sessao,
    provisorio: true,
  });
  if (resposta.ok) gravarEstado(sessao, { ...estado, registrados: commits });
}

function lerOpcoes(argumentos) {
  const opcoes = { resumo: "", detalhe: "" };
  for (let i = 0; i < argumentos.length; i += 1) {
    if (argumentos[i] === "--resumo" && typeof argumentos[i + 1] === "string") { opcoes.resumo = argumentos[i + 1]; i += 1; }
    else if (argumentos[i] === "--detalhe" && typeof argumentos[i + 1] === "string") { opcoes.detalhe = argumentos[i + 1]; i += 1; }
  }
  return opcoes;
}

/** A frase e o detalhe vindos pela entrada do comando: a primeira linha com texto é a frase; o resto, o detalhe. */
function lerTextoDaEntrada() {
  if (process.stdin.isTTY) return { resumo: "", detalhe: "" };
  let texto = "";
  try { texto = fs.readFileSync(0, "utf8"); } catch { /* sem entrada */ }
  const linhas = texto.replace(/^\uFEFF/, "").split(/\r?\n/);
  const primeira = linhas.findIndex((l) => l.trim() !== "");
  if (primeira < 0) return { resumo: "", detalhe: "" };
  return { resumo: linhas[primeira].trim(), detalhe: linhas.slice(primeira + 1).join("\n").trim() };
}

async function registrar() {
  const sessao = process.argv[3] ?? "";
  let opcoes = lerOpcoes(process.argv.slice(4));
  if (!SESSAO.test(sessao)) return falhar("Faltou o identificador da sessão (o primeiro valor depois de \"registrar\").");
  if (!opcoes.resumo.trim()) opcoes = lerTextoDaEntrada();
  if (!opcoes.resumo.trim()) return falhar("Faltou a frase: ela vem na primeira linha da entrada do comando.");

  const configuracao = lerConfiguracao();
  if (!configuracao) return falhar("O arquivo .claude/business-manager.json está ausente ou mal escrito.");
  const token = (process.env.BUSINESS_MANAGER_TOKEN ?? "").trim();
  if (!token) return falhar("A variável BUSINESS_MANAGER_TOKEN não está definida neste ambiente. Nada foi registrado.");

  const estado = lerEstado(sessao) ?? estadoNovo();
  const commits = commitsDaSessao(estado);
  const resposta = await enviar(configuracao, token, {
    projeto: configuracao.projeto,
    resumo: opcoes.resumo,
    detalhe: opcoes.detalhe.trim() ? opcoes.detalhe : null,
    commits,
    chave_de_idempotencia: sessao,
  });

  if (!resposta.ok) {
    const motivo = resposta.status === 0 ? "o painel não respondeu (rede bloqueada ou fora do ar)"
      : resposta.status === 401 ? "o painel recusou o token"
      : `o painel respondeu ${resposta.status}${typeof resposta.dados?.erro === "string" ? `: ${resposta.dados.erro}` : ""}`;
    return falhar(`Não foi registrado: ${motivo}.`);
  }
  try { gravarEstado(sessao, { ...estado, registrados: commits }); } catch { /* o registro já foi feito */ }
  const quantos = typeof resposta.dados?.vinculados === "number" ? resposta.dados.vinculados : 0;
  console.log(`Atividade ${resposta.dados?.situacao === "atualizada" ? "atualizada" : "registrada"} no Business Manager (${commits.length} ${commits.length === 1 ? "commit informado" : "commits informados"}, ${quantos} já no painel).`);
}

/**
 * Confere a ligação sem gravar nada: manda um pedido vazio de propósito. Com o token certo, o
 * painel responde "campo faltando" (400); com o token errado, recusa (401).
 */
async function conferir() {
  const configuracao = lerConfiguracao();
  if (!configuracao) return falhar("O arquivo .claude/business-manager.json está ausente ou mal escrito.");
  const token = (process.env.BUSINESS_MANAGER_TOKEN ?? "").trim();
  if (!token) return falhar("A variável BUSINESS_MANAGER_TOKEN não está definida neste ambiente.");
  const resposta = await enviar(configuracao, token, {});
  if (resposta.status === 400) return console.log(`Tudo certo: o painel respondeu e reconheceu o token. Projeto deste repositório: ${configuracao.projeto}. Nada foi gravado.`);
  if (resposta.status === 0) return falhar("O painel não respondeu: rede bloqueada neste ambiente ou painel fora do ar.");
  if (resposta.status === 401) return falhar("O painel recusou o token: o token deste ambiente não é o que o painel conhece.");
  if (resposta.status === 503) return falhar("O painel ainda não tem o token configurado (ou falta publicar de novo depois de criar o token).");
  return falhar(`Resposta inesperada do painel: ${resposta.status}.`);
}

function falhar(mensagem) {
  console.error(mensagem);
  process.exitCode = 1;
}

try {
  if (modo === "inicio") await aoIniciar();
  else if (modo === "fim") await aoParar();
  else if (modo === "registrar") await registrar();
  else if (modo === "conferir") await conferir();
  else falhar("Uso: business-manager.mjs inicio | fim | conferir | registrar <sessao> (a frase vem pela entrada do comando)");
} catch {
  // Um gancho nunca pode travar a sessão: nos modos automáticos, erro vira silêncio.
  if (modo === "registrar" || modo === "conferir") falhar("Não foi possível falar com o painel agora.");
}
