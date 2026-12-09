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
 *
 * Lembretes com data e hora: sempre que a tarefa muda, o app chama
 * POST /tarefas/sincronizar com { equipe, tarefa, token }. O motor lê a tarefa com o login,
 * guarda os lembretes que faltam (memória criptografada, sobrevive a reinício) e, na hora
 * marcada, manda no WhatsApp do responsável. Tarefa concluída ou apagada = lembretes cancelados.
 */
const PROJETO = "escritorio-c3acb";
const API_KEY_FIREBASE = "AIzaSyBZyZ4Dqs0BI5VSsm3HB2TNGpk7Z7330CE";
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJETO}/databases/(default)/documents`;
const ORIGENS = ["https://kellercamilodeoliveira-del.github.io", "http://localhost:8765"];
const SITE = "https://kellercamilodeoliveira-del.github.io/apps/tarefas/";
const LIMITE_DIA_EQUIPE = 300; // trava contra abuso
const FUSO = "America/Sao_Paulo";
const ATRASO_MAX_MS = 12 * 60 * 60 * 1000; // lembrete perdido há mais de 12h (motor fora do ar) não é mais mandado
const LIMITE_LEMBRETES_EQUIPE = 500;
const INSTALAR = [
  "📲 *Para usar como aplicativo:* abra o link no celular e",
  "• Android (Chrome): toque nos 3 pontinhos › *Instalar app*",
  "• iPhone (Safari): toque em Compartilhar › *Adicionar à Tela de Início*",
].join("\n");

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
async function lerComLoginStatus(caminho, token) {
  const r = await fetch(`${BASE}/${caminho}?key=${API_KEY_FIREBASE}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { status: r.status, dados: null }; // 401/403 = login inválido ou sem permissão; 404 = não existe
  const d = await r.json();
  return { status: 200, dados: campos(d.fields || {}) };
}
async function lerComLogin(caminho, token) {
  return (await lerComLoginStatus(caminho, token)).dados;
}
// "2026-12-10T09:00" no horário de Brasília -> milissegundos
const quandoDe = (qd) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(qd || ""));
  return m ? Date.parse(`${m[1]}T${m[2]}:00-03:00`) : NaN;
};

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
  linhas.push("");
  linhas.push(INSTALAR);
  return linhas.join("\n");
}

function montarLembrete({ eq, t, membro, lem }) {
  const linhas = ["⏰ *Lembrete de tarefa*", `Olá, ${membro.nome}!`, ""];
  linhas.push(`*${String(t.t).trim()}*`);
  linhas.push(`🔔 ${lem.txt}`);
  if (t.prazo) linhas.push(`📅 Prazo: ${dataBR(t.prazo)}`);
  linhas.push(`👥 Equipe: ${eq.nome}`);
  linhas.push("");
  linhas.push(`Abrir o quadro: ${SITE}`);
  linhas.push("");
  linhas.push(INSTALAR);
  return linhas.join("\n");
}

const TIPOS_ELOGIO = { joinha: "👍 um joinha", parabens: "👏 parabéns", top: "🌟 um \"mandou bem\"" };
function montarElogio({ eq, t, membro, el }) {
  const linhas = ["🎉 *Reconhecimento pela tarefa*", `Olá, ${membro.nome}!`, ""];
  linhas.push(`${el.por || "Alguém da equipe"} mandou ${TIPOS_ELOGIO[el.tipo] || TIPOS_ELOGIO.parabens} pela tarefa:`);
  linhas.push(`*${String(t.t).trim()}*`);
  if (el.txt) linhas.push(`💬 "${String(el.txt).trim()}"`);
  linhas.push(`👥 Equipe: ${eq.nome}`);
  linhas.push("");
  linhas.push(`Abrir o quadro: ${SITE}`);
  return linhas.join("\n");
}

function dadosValidos(equipe, tarefa, token) {
  return /^[a-z0-9-]{3,60}$/.test(String(equipe || "")) &&
    /^[A-Za-z0-9]{6,40}$/.test(String(tarefa || "")) &&
    typeof token === "string" && token.length >= 100 && token.length <= 4000 && token.split(".").length === 3;
}

function registrarTarefas(app, { enviar, paraJid, estaConectado, memoria }) {
  const agenda = () => {
    const m = memoria && memoria();
    if (!m) return null;
    if (!m.dados.tarefasLembretes) m.dados.tarefasLembretes = {};
    return m;
  };
  const jaEnviados = new Map(); // equipe|tarefa|responsável -> quando
  const contagem = new Map(); // equipe|dia -> quantas

  app.use("/tarefas", (req, res, next) => {
    if (typeof req.body === "string" && req.body) {
      try { req.body = JSON.parse(req.body); } catch { req.body = {}; }
    }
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

  // Acha o responsável e o WhatsApp dele. O número fica na equipe (membros[].wa); se faltar lá e quem
  // chamou for o administrador, busca no cadastro da pessoa (os_usuarios), que só ele consegue ler.
  async function responsavel(eq, t, token) {
    const membro = (eq.membros || []).find((m) => m && m.uid === t.resp && m.ativo !== false);
    if (!membro) return null;
    let wa = soNumeros(membro.wa);
    if (wa.length < 10) {
      const p = await lerComLogin(`os_usuarios/${t.resp}`, token).catch(() => null);
      if (p && soNumeros(p.wa).length >= 10) wa = soNumeros(p.wa);
    }
    return { ...membro, wa };
  }

  // Devolve o que aconteceu, pra o app mostrar: { enviado, motivo, nome }
  async function processar(equipe, tarefa, motivo, token) {
    const t = await lerComLogin(`os_oficinas/${equipe}/tarefas/${tarefa}`, token);
    if (!t) return { enviado: false, motivo: "tarefa_nao_encontrada" };
    if (!String(t.t || "").trim()) return { enviado: false, motivo: "sem_titulo" };
    if (!t.resp) return { enviado: false, motivo: "sem_responsavel" };
    const eq = await lerComLogin(`os_oficinas/${equipe}`, token);
    if (!eq || eq.tipo !== "quadro") return { enviado: false, motivo: "equipe_nao_encontrada" };
    if (!liberada(eq)) return { enviado: false, motivo: "equipe_bloqueada" };
    const membro = await responsavel(eq, t, token);
    if (!membro) return { enviado: false, motivo: "responsavel_fora_da_equipe" };
    if (membro.wa.length < 10) return { enviado: false, motivo: "sem_whatsapp", nome: membro.nome };
    const chave = `${equipe}|${tarefa}|${t.resp}`;
    if (jaEnviados.has(chave)) return { enviado: true, motivo: "ja_enviado", nome: membro.nome };
    const dia = new Date().toLocaleDateString("pt-BR", { timeZone: FUSO });
    const cont = `${equipe}|${dia}`;
    const n = (contagem.get(cont) || 0) + 1;
    contagem.set(cont, n);
    if (contagem.size > 2000) contagem.delete(contagem.keys().next().value);
    if (n > LIMITE_DIA_EQUIPE) {
      console.log(`⚠️ Tarefas: limite diário de avisos atingido em ${equipe}.`);
      return { enviado: false, motivo: "limite_do_dia", nome: membro.nome };
    }
    jaEnviados.set(chave, Date.now()); // trava antes de esperar, pra não mandar duas vezes
    if (jaEnviados.size > 5000) jaEnviados.delete(jaEnviados.keys().next().value);
    try {
      if (!(await esperarConexao(20000))) throw new Error("WhatsApp desconectado");
      await enviar(paraJid(membro.wa), { text: montarMensagem({ eq, t, membro, motivo }) });
    } catch (e) {
      jaEnviados.delete(chave); // deixa tentar de novo
      console.log(`⚠️ Tarefas: aviso não enviado para ${membro.nome}: ${e.message}`);
      return { enviado: false, motivo: "whatsapp_desconectado", nome: membro.nome };
    }
    console.log(`📋 Tarefas: aviso enviado para ${membro.nome} (${equipe}).`);
    return { enviado: true, motivo: "enviado", nome: membro.nome };
  }

  // Refaz os lembretes guardados de uma tarefa a partir do que está no Firebase agora.
  async function sincronizar(equipe, tarefa, token) {
    const m = agenda();
    if (!m) return;
    const lista = m.dados.tarefasLembretes;
    const prefixo = `${equipe}|${tarefa}|`;
    const limpar = () => {
      let mudou = false;
      for (const k of Object.keys(lista)) if (k.startsWith(prefixo)) { delete lista[k]; mudou = true; }
      return mudou;
    };
    const r = await lerComLoginStatus(`os_oficinas/${equipe}/tarefas/${tarefa}`, token);
    if (r.status === 404) { if (limpar()) m.salvar("tarefasLembretes"); return; } // tarefa apagada
    if (!r.dados) return; // login inválido ou sem permissão: não mexe em nada
    const t = r.dados;
    const eq = await lerComLogin(`os_oficinas/${equipe}`, token);
    if (!eq || eq.tipo !== "quadro") return;
    limpar();
    const membro = t.resp ? await responsavel(eq, t, token) : null;
    const agora = Date.now();
    let n = Object.keys(lista).filter((k) => k.startsWith(`${equipe}|`)).length;
    if (t.col !== "done" && liberada(eq) && membro && soNumeros(membro.wa).length >= 10 && String(t.t || "").trim()) {
      for (const lem of t.lem || []) {
        if (!lem || lem.ok || !lem.id || !lem.txt) continue;
        const quando = quandoDe(lem.qd);
        if (!(quando > agora - 60000)) continue;
        if (++n > LIMITE_LEMBRETES_EQUIPE) break;
        lista[`${prefixo}${lem.id}`] = { quando, wa: soNumeros(membro.wa), nome: membro.nome, equipe, texto: montarLembrete({ eq, t, membro, lem }) };
      }
    }
    m.salvar("tarefasLembretes");
  }

  // A cada 30 s manda os lembretes que chegaram na hora.
  let mandando = false;
  setInterval(async () => {
    const m = agenda();
    if (!m || mandando || !estaConectado()) return;
    mandando = true;
    try {
      const lista = m.dados.tarefasLembretes, agora = Date.now();
      for (const [k, l] of Object.entries(lista)) {
        if (!l || l.quando > agora) continue;
        delete lista[k];
        m.salvar("tarefasLembretes");
        if (agora - l.quando > ATRASO_MAX_MS) continue;
        try {
          await enviar(paraJid(l.wa), { text: l.texto });
          console.log(`⏰ Tarefas: lembrete enviado para ${l.nome} (${l.equipe}).`);
        } catch (e) {
          console.error("Tarefas: erro ao mandar lembrete:", e.message);
        }
      }
    } finally {
      mandando = false;
    }
  }, 30000).unref?.();

  // Elogio (joinha / parabéns) numa tarefa: avisa no WhatsApp quem fez a tarefa.
  const elogiosEnviados = new Set();
  app.post("/tarefas/elogio", async (req, res) => {
    const { equipe, tarefa, elogio, token } = req.body || {};
    if (!dadosValidos(equipe, tarefa, token) || !/^[A-Za-z0-9]{2,40}$/.test(String(elogio || ""))) {
      return res.status(400).json({ erro: "Dados inválidos." });
    }
    try {
      const t = await lerComLogin(`os_oficinas/${equipe}/tarefas/${tarefa}`, token);
      const el = t && (t.elog || []).find((x) => x && x.id === elogio);
      if (!el) return res.json({ ok: true, enviado: false, motivo: "elogio_nao_encontrado" });
      if (!t.resp) return res.json({ ok: true, enviado: false, motivo: "sem_responsavel" });
      if (el.porUid && el.porUid === t.resp) return res.json({ ok: true, enviado: false, motivo: "proprio" });
      const eq = await lerComLogin(`os_oficinas/${equipe}`, token);
      if (!eq || eq.tipo !== "quadro") return res.json({ ok: true, enviado: false, motivo: "equipe_nao_encontrada" });
      if (!liberada(eq)) return res.json({ ok: true, enviado: false, motivo: "equipe_bloqueada" });
      const membro = await responsavel(eq, t, token);
      if (!membro) return res.json({ ok: true, enviado: false, motivo: "responsavel_fora_da_equipe" });
      if (membro.wa.length < 10) return res.json({ ok: true, enviado: false, motivo: "sem_whatsapp", nome: membro.nome });
      const chave = `${equipe}|${tarefa}|${elogio}`;
      if (elogiosEnviados.has(chave)) return res.json({ ok: true, enviado: true, motivo: "ja_enviado", nome: membro.nome });
      elogiosEnviados.add(chave);
      if (elogiosEnviados.size > 5000) elogiosEnviados.delete(elogiosEnviados.values().next().value);
      try {
        if (!(await esperarConexao(20000))) throw new Error("WhatsApp desconectado");
        await enviar(paraJid(membro.wa), { text: montarElogio({ eq, t, membro, el }) });
      } catch (e) {
        elogiosEnviados.delete(chave);
        return res.json({ ok: true, enviado: false, motivo: "whatsapp_desconectado", nome: membro.nome });
      }
      console.log(`🎉 Tarefas: elogio enviado para ${membro.nome} (${equipe}).`);
      res.json({ ok: true, enviado: true, motivo: "enviado", nome: membro.nome });
    } catch (e) {
      console.error("Tarefas: erro no elogio:", e.message);
      res.json({ ok: false, enviado: false, motivo: "erro" });
    }
  });

  app.post("/tarefas/sincronizar", (req, res) => {
    const { equipe, tarefa, token } = req.body || {};
    if (!dadosValidos(equipe, tarefa, token)) return res.status(400).json({ erro: "Dados inválidos." });
    res.status(202).json({ ok: true });
    sincronizar(equipe, tarefa, token).catch((e) => console.error("Tarefas: erro nos lembretes:", e.message));
  });

  app.post("/tarefas/aviso", async (req, res) => {
    const { equipe, tarefa, motivo, token } = req.body || {};
    if (!dadosValidos(equipe, tarefa, token)) return res.status(400).json({ erro: "Dados inválidos." });
    try {
      const r = await processar(equipe, tarefa, motivo === "responsavel" ? "responsavel" : "nova", token);
      res.status(200).json({ ok: true, ...r });
    } catch (e) {
      console.error("Tarefas: erro no aviso:", e.message);
      res.status(200).json({ ok: false, enviado: false, motivo: "erro" });
    }
  });
}

module.exports = { registrarTarefas, _teste: { montarMensagem, montarLembrete, montarElogio, campos, quandoDe } };
