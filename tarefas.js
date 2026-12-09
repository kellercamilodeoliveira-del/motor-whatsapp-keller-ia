/**
 * Quadro de Tarefas (apps/tarefas no site da Keller IA)
 *
 * Quando alguém cria uma tarefa (ou passa a tarefa para outra pessoa), o app chama
 * POST /tarefas/aviso com { equipe, tarefa, motivo, token }.
 * - token = login Firebase de quem criou. O motor lê a tarefa e a equipe no Firestore
 *   COM esse login, então as próprias regras do Firebase decidem se a pessoa pode ver.
 *   Ninguém de fora consegue disparar mensagem, e nada do texto vem do app.
 * - O WhatsApp de cada pessoa fica na equipe (os_oficinas/{equipe}.membros[].wa),
 *   cadastrado pelo Keller no painel de administrador.
 */
const PROJETO = "escritorio-c3acb";
const API_KEY_FIREBASE = "AIzaSyBZyZ4Dqs0BI5VSsm3HB2TNGpk7Z7330CE";
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJETO}/databases/(default)/documents`;
const ORIGENS = ["https://kellercamilodeoliveira-del.github.io", "http://localhost:8765"];
const SITE = "https://kellercamilodeoliveira-del.github.io/apps/tarefas/";
const LIMITE_DIA_EQUIPE = 300; // trava contra abuso
const FUSO = "America/Sao_Paulo";

function valor(v) {
  if (v == null) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return parseInt(v.integerValue, 10);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return new Date(v.timestampValue);
  if ("nullValue" in v) return null;
  if ("mapValue" in v) return campos(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(valor);
  return null;
}
function campos(f) {
  const o = {};
  for (const k in f) o[k] = valor(f[k]);
  return o;
}
async function lerComLogin(caminho, token) {
  const r = await fetch(`${BASE}/${caminho}?key=${API_KEY_FIREBASE}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null; // 401/403 = login inválido ou sem permissão; 404 = não existe
  const d = await r.json();
  return campos(d.fields || {});
}

const soNumeros = (v) => String(v || "").replace(/\D/g, "");
const dataBR = (s) => {
  const [a, m, d] = String(s || "").slice(0, 10).split("-");
  return a && m && d ? `${d}/${m}/${a}` : "";
};
const liberada = (e) => {
  if (!e) return false;
  if (e.status === "ativo") return true;
  return e.status === "teste" && e.fimTeste instanceof Date && e.fimTeste.getTime() > Date.now();
};

function montarMensagem({ eq, t, membro, motivo }) {
  const linhas = [];
  linhas.push(motivo === "responsavel" ? "📋 *Tarefa passada para você*" : "📋 *Nova tarefa para você*");
  linhas.push(`Olá, ${membro.nome}!`);
  linhas.push("");
  linhas.push(`*${String(t.t).trim()}*`);
  if (t.prazo) linhas.push(`📅 Prazo: ${dataBR(t.prazo)}`);
  const lem = (t.lem || []).filter((l) => l && !l.ok && l.qd).sort((a, b) => (a.qd < b.qd ? -1 : 1))[0];
  if (lem) linhas.push(`⏰ Lembrete: ${dataBR(lem.qd)} às ${String(lem.qd).slice(11, 16)} — ${lem.txt}`);
  const ultimo = (t.and || []).filter(Boolean).slice(-1)[0];
  if (ultimo && ultimo.txt) linhas.push(`📝 Andamento: ${ultimo.txt}`);
  if (t.criadoPor) linhas.push(`👤 Criada por: ${t.criadoPor}`);
  linhas.push(`👥 Equipe: ${eq.nome}`);
  linhas.push("");
  linhas.push(`Abrir o quadro: ${SITE}`);
  return linhas.join("\n");
}

function registrarTarefas(app, { enviar, paraJid, estaConectado }) {
  const jaEnviados = new Map(); // equipe|tarefa|responsável -> quando
  const contagem = new Map(); // equipe|dia -> quantas

  app.use("/tarefas", (req, res, next) => {
    const origem = req.headers.origin;
    if (ORIGENS.includes(origem)) {
      res.set("Access-Control-Allow-Origin", origem);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  async function esperarConexao(maxMs) {
    const ate = Date.now() + maxMs;
    while (!estaConectado() && Date.now() < ate) await new Promise((r) => setTimeout(r, 3000));
    return estaConectado();
  }

  async function processar(equipe, tarefa, motivo, token) {
    const t = await lerComLogin(`os_oficinas/${equipe}/tarefas/${tarefa}`, token);
    if (!t || !t.resp || !String(t.t || "").trim()) return;
    const eq = await lerComLogin(`os_oficinas/${equipe}`, token);
    if (!eq || eq.tipo !== "quadro" || !liberada(eq)) return;
    const membro = (eq.membros || []).find((m) => m && m.uid === t.resp && m.ativo !== false);
    if (!membro || soNumeros(membro.wa).length < 10) return;
    const chave = `${equipe}|${tarefa}|${t.resp}`;
    if (jaEnviados.has(chave)) return;
    jaEnviados.set(chave, Date.now());
    if (jaEnviados.size > 5000) jaEnviados.delete(jaEnviados.keys().next().value);
    const dia = new Date().toLocaleDateString("pt-BR", { timeZone: FUSO });
    const cont = `${equipe}|${dia}`;
    const n = (contagem.get(cont) || 0) + 1;
    contagem.set(cont, n);
    if (contagem.size > 2000) contagem.delete(contagem.keys().next().value);
    if (n > LIMITE_DIA_EQUIPE) return console.log(`⚠️ Tarefas: limite diário de avisos atingido em ${equipe}.`);
    if (!(await esperarConexao(120000))) return console.log("⚠️ Tarefas: WhatsApp desconectado, aviso não enviado.");
    await enviar(paraJid(membro.wa), { text: montarMensagem({ eq, t, membro, motivo }) });
    console.log(`📋 Tarefas: aviso enviado para ${membro.nome} (${equipe}).`);
  }

  app.post("/tarefas/aviso", (req, res) => {
    const { equipe, tarefa, motivo, token } = req.body || {};
    if (
      !/^[a-z0-9-]{3,60}$/.test(String(equipe || "")) ||
      !/^[A-Za-z0-9]{6,40}$/.test(String(tarefa || "")) ||
      typeof token !== "string" || token.length < 100 || token.length > 4000 || token.split(".").length !== 3
    ) {
      return res.status(400).json({ erro: "Dados inválidos." });
    }
    res.status(202).json({ ok: true });
    processar(equipe, tarefa, motivo === "responsavel" ? "responsavel" : "nova", token)
      .catch((e) => console.error("Tarefas: erro no aviso:", e.message));
  });
}

module.exports = { registrarTarefas, _teste: { montarMensagem, campos } };
