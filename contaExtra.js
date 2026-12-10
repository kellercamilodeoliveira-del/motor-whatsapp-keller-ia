/**
 * Conta extra de WhatsApp só para PROSPECÇÃO de um cliente da Keller IA (primeira: Duo Studio BK).
 *
 * - É um segundo WhatsApp conectado no mesmo motor, separado do número do Keller.
 *   Não tem atendente: só manda a fila de prospecção e avisa quando um lead responde.
 * - Conectar: o cliente abre o link /contas/<nome>/conectar?t=<token>, toca em "Gerar código" e digita
 *   o código no WhatsApp dele (Aparelhos conectados > Conectar com número de telefone).
 * - Login salvo no Firestore em "config/waSessao_<nome>0..7" (criptografado, como o do Keller).
 * - Fila e enviados em "config/conta_<nome>" (campo "prospeccao", criptografado).
 * - Só liga sozinho no início se já tiver login salvo. Sem login, só liga quando pedem o código.
 * - Respostas dos leads: aviso na conversa do próprio número com ele mesmo ("Você"), com o nome da
 *   empresa e a mensagem inteira. Problemas (fila pausada, aparelho desconectado) vão também para o Keller.
 */
const crypto = require("crypto");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  generateMessageIDV2,
} = require("@whiskeysockets/baileys");
const fsdb = require("./firestore");
const { usarSessaoFirestore } = require("./sessao");
const { criarLidFallback } = require("./lidFallback");
const { criarEnvioProspeccao, registrarProspeccao } = require("./prospeccaoEnvio");

const digitos = (x) => String(x || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const ultimos8 = (n) => String(n || "").replace(/\D/g, "").slice(-8);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);

function conteudoDa(m) {
  const msg = m.message || {};
  return msg.ephemeralMessage?.message || msg.viewOnceMessageV2?.message || msg.viewOnceMessage?.message || msg;
}
function textoDa(m) {
  const c = conteudoDa(m);
  return (
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    c.documentMessage?.caption ||
    c.buttonsResponseMessage?.selectedDisplayText ||
    c.listResponseMessage?.title ||
    ""
  );
}

/**
 * o: { nome: "duo", rotulo: "Duo Studio BK", numero: "5514996596289", tokenHash (sha256 do token do link),
 *      cofre, avisarKeller(texto), limite, linhaSaida, numeroKeller }
 */
function criarContaExtra(o) {
  const DOC = `config/conta_${o.nome}`;
  const PREFIXO_SESSAO = `config/waSessao_${o.nome}`;
  let sock = null;
  let sessao = null;
  let status = "desligado"; // desligado | iniciando | aguardando_codigo | conectado | caiu | desconectado
  let ultimaQueda = null;
  let pareamentoPedidoEm = 0;
  let iniciando = false;
  const enviadasPorMim = new Set();

  // "Caderno" da conta (só a prospecção), no mesmo formato que o envio de prospecção espera.
  const memoria = { dados: { prospeccao: {} }, salvar };
  let carregada = false;
  let timerSalvar = null;
  function salvar() {
    if (!o.cofre || timerSalvar) return;
    timerSalvar = setTimeout(async () => {
      timerSalvar = null;
      try {
        await fsdb.setCampos(DOC, { prospeccao: o.cofre.cifrar(memoria.dados.prospeccao) });
      } catch (erro) {
        console.error(`[${o.rotulo}] Erro ao salvar a fila:`, erro.message);
        salvar();
      }
    }, 3000);
  }
  async function carregar() {
    if (carregada) return;
    try {
      const doc = await fsdb.getDoc(DOC);
      if (doc?.prospeccao && o.cofre) memoria.dados.prospeccao = o.cofre.decifrar(doc.prospeccao) || {};
    } catch (erro) {
      console.error(`[${o.rotulo}] Erro ao carregar a fila:`, erro.message);
    }
    carregada = true;
  }

  const paraJid = (numero) => {
    let d = String(numero).replace(/\D/g, "");
    if (d.length <= 11) d = "55" + d;
    return `${d}@s.whatsapp.net`;
  };
  const telefoneBonito = (d) => {
    const m = String(d || "").match(/^55(\d{2})(\d{4,5})(\d{4})$/);
    return m ? `(${m[1]}) ${m[2]}-${m[3]}` : d ? `+${d}` : "";
  };
  const estaConectado = () => status === "conectado" && !!sock;

  async function enviar(jid, conteudo) {
    const messageId = generateMessageIDV2(sock.user?.id);
    enviadasPorMim.add(messageId);
    if (enviadasPorMim.size > 500) enviadasPorMim.delete(enviadasPorMim.values().next().value);
    const r = await sock.sendMessage(jid, conteudo, { messageId });
    sessao?.gravar().catch(() => {});
    return r;
  }
  // Aviso na conversa do próprio número com ele mesmo ("Você").
  async function avisarDono(texto) {
    if (!estaConectado()) return;
    const me = sock.authState?.creds?.me || sock.user || {};
    if (!me.id) return;
    try {
      await enviar(jidNormalizedUser(me.id), { text: texto });
    } catch (erro) {
      console.error(`[${o.rotulo}] Não consegui avisar no WhatsApp da conta:`, erro.message);
    }
  }
  async function avisar(texto) {
    const t = String(texto || "");
    if (t.startsWith("⚠️")) {
      // Problema: o Keller também precisa saber (os comandos #prospeccao do aviso são do motor dele).
      o.avisarKeller?.(`[${o.rotulo}] ${t.replace(/Quando resolver, mande #prospeccao ligar\.?/, "Para voltar: POST /contas/" + o.nome + "/prospeccao/controle {\"acao\":\"ligar\"}.")}`)?.catch?.(() => {});
      return avisarDono(t.replace(/\n*Quando resolver, mande #prospeccao ligar\.?/, ""));
    }
    return avisarDono(t);
  }

  const envio = criarEnvioProspeccao({
    memoria: () => (carregada ? memoria : null),
    enviar,
    sock: () => sock,
    paraJid,
    estaConectado,
    avisarKeller: avisar,
    notificarCelular: null,
    telefoneBonito,
    limite: o.limite,
    linhaSaida: o.linhaSaida,
    rodapeResposta: "Responda direto na conversa com a empresa.",
    proibido: (numero) => {
      if (o.numeroKeller && ultimos8(numero) === ultimos8(o.numeroKeller)) return "é o número do Keller";
      if (ultimos8(numero) === ultimos8(o.numero)) return "é o próprio número da conta";
      return null;
    },
  });

  async function iniciar() {
    if (iniciando || sock) return;
    iniciando = true;
    status = "iniciando";
    try {
      await carregar();
      if (!o.cofre) throw new Error("sem cofre (SEGREDO_SESSAO/GROQ_API_KEY) para guardar o login");
      if (!sessao) sessao = await usarSessaoFirestore(o.cofre, PREFIXO_SESSAO);
      let version = [2, 3000, 1056491763];
      try {
        const web = await fetchLatestWaWebVersion();
        if (web?.isLatest && web.version) version = web.version;
      } catch {}
      const lidFallback = criarLidFallback({ sock: () => sock });
      sock = makeWASocket({
        version,
        auth: sessao.state,
        logger: pino({ level: "silent" }),
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        lidFallback: lidFallback.fallback,
      });
      const esteSock = sock;
      sock.ev.on("creds.update", () => sessao.saveCreds().catch((e) => console.error(`[${o.rotulo}] Erro ao salvar login:`, e.message)));
      sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
        if (esteSock !== sock) return;
        if (qr) status = "aguardando_codigo";
        if (connection === "open") {
          status = "conectado";
          console.log(`✅ [${o.rotulo}] WhatsApp conectado.`);
          return;
        }
        if (connection !== "close") return;
        const codigo = lastDisconnect?.error?.output?.statusCode;
        ultimaQueda = { codigo: codigo ?? null, motivo: String(lastDisconnect?.error?.message || "").slice(0, 160), em: Date.now() };
        const registrado = !!sessao?.state?.creds?.registered;
        sock = null;
        if (codigo === DisconnectReason.loggedOut) {
          status = "desconectado";
          console.log(`[${o.rotulo}] O aparelho foi desconectado no celular. Apago o login e espero um código novo.`);
          await sessao.apagarTudo().catch(() => {});
          sessao = null;
          o.avisarKeller?.(`⚠️ [${o.rotulo}] O WhatsApp da conta foi desconectado no celular. A prospecção automática dela parou até conectar de novo (link de conectar).`)?.catch?.(() => {});
          return;
        }
        // Sem login e sem pedido de código recente: não fica gerando código à toa.
        if (!registrado && Date.now() - pareamentoPedidoEm > 10 * 60 * 1000) {
          status = "desligado";
          return;
        }
        status = "caiu";
        await sessao?.gravar().catch(() => {});
        setTimeout(() => iniciar().catch((e) => console.error(`[${o.rotulo}] Erro ao reconectar:`, e)), 3000);
      });
      sock.ev.on("messages.upsert", ({ messages, type }) => {
        if (esteSock !== sock || type !== "notify") return;
        for (const m of messages) {
          try {
            const jid = m.key?.remoteJid || "";
            if (!/@(s\.whatsapp\.net|lid)$/.test(jid)) continue; // grupos e status: nada
            const numeros = [digitos(jid), digitos(m.key?.senderPn), digitos(m.key?.remoteJidAlt)].filter(Boolean);
            if (m.key?.fromMe) {
              if (!enviadasPorMim.has(m.key.id)) envio.kellerFalou(numeros); // a própria empresa respondeu o lead
              continue;
            }
            envio.tratarResposta(numeros, textoDa(m), m.pushName || "");
          } catch (erro) {
            console.error(`[${o.rotulo}] Erro ao tratar mensagem:`, erro.message);
          }
        }
      });
    } catch (erro) {
      status = "caiu";
      sock = null;
      console.error(`[${o.rotulo}] Não consegui ligar a conta:`, erro.message);
    } finally {
      iniciando = false;
    }
  }

  // Liga no início só se já tiver login salvo.
  async function iniciarSeTiverLogin() {
    try {
      const d = await fsdb.getDoc(`${PREFIXO_SESSAO}0`);
      await carregar();
      if (d && Object.keys(d).length) await iniciar();
    } catch (erro) {
      console.error(`[${o.rotulo}] Erro ao conferir login salvo:`, erro.message);
    }
  }

  async function gerarCodigo() {
    if (estaConectado()) return { ok: true, jaConectado: true };
    pareamentoPedidoEm = Date.now();
    if (!sock) await iniciar();
    for (let i = 0; i < 40 && status !== "aguardando_codigo" && status !== "conectado"; i++) await esperar(500);
    if (estaConectado()) return { ok: true, jaConectado: true };
    if (!sock || status !== "aguardando_codigo") return { erro: "O WhatsApp ainda está iniciando. Tente de novo em 30 segundos.", status };
    try {
      const codigo = await sock.requestPairingCode(o.numero);
      return { ok: true, codigo, numero: telefoneBonito(o.numero) };
    } catch (erro) {
      return { erro: "Não consegui gerar o código. Tente de novo.", detalhe: erro.message };
    }
  }

  function situacao() {
    return { conta: o.nome, rotulo: o.rotulo, status, numero: telefoneBonito(o.numero), ultimaQueda, ...(envio.resumo() || {}) };
  }

  function registrar(app, chaveDoTimeOk) {
    const base = `/contas/${o.nome}`;
    const tokenOk = (req) => !!o.tokenHash && sha256(req.query.t || req.body?.t) === o.tokenHash;
    registrarProspeccao(app, envio, chaveDoTimeOk, `${base}/prospeccao`);
    app.get(`${base}/status`, (req, res) => {
      if (!chaveDoTimeOk(req) && !tokenOk(req)) return res.status(401).json({ erro: "Sem acesso." });
      res.json(situacao());
    });
    app.post(`${base}/parear`, async (req, res) => {
      if (!chaveDoTimeOk(req) && !tokenOk(req)) return res.status(401).json({ erro: "Sem acesso." });
      const r = await gerarCodigo();
      res.status(r.erro ? 503 : 200).json(r);
    });
    // Página para a própria empresa conectar o WhatsApp dela (link com token).
    app.get(`${base}/conectar`, (req, res) => {
      if (!tokenOk(req)) return res.status(401).send("Link inválido.");
      res.set("Cache-Control", "no-store");
      res.type("html").send(paginaConectar(o, String(req.query.t || "")));
    });
  }

  return { iniciar, iniciarSeTiverLogin, gerarCodigo, situacao, registrar, envio, passo: () => envio.passo(), _memoria: memoria };
}

function paginaConectar(o, token) {
  const r = esc(o.rotulo);
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar WhatsApp · ${r}</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#07090d;color:#eef2f8;display:grid;place-items:center;min-height:100vh}
.c{max-width:440px;padding:28px;background:#121722;border:1px solid #232a38;border-radius:20px;margin:16px}
h1{font-size:22px;margin:0 0 8px}p,li{color:#b9c2d0;line-height:1.5}button{width:100%;padding:16px;border:0;border-radius:14px;background:#25d366;color:#05230f;font-size:17px;font-weight:700;cursor:pointer}
button:disabled{opacity:.6}.cod{font:700 34px/1.2 ui-monospace,monospace;letter-spacing:4px;text-align:center;background:#07090d;border-radius:14px;padding:18px;margin:14px 0;color:#f0b46a}
.ok{color:#5fd4b0;font-weight:700}.err{color:#f07a8a}</style></head><body><div class="c">
<h1>Conectar o WhatsApp da ${r}</h1>
<p id="st">Conferindo…</p>
<div id="box" hidden>
<p>Faça no celular do número <b>${esc(o.numero.replace(/^55(\d{2})(\d{5})(\d{4})$/, "($1) $2-$3"))}</b>:</p>
<ol><li>Abra o WhatsApp &gt; <b>Aparelhos conectados</b> &gt; <b>Conectar um aparelho</b>.</li>
<li>Toque em <b>Conectar com número de telefone</b>.</li><li>Toque no botão abaixo e digite o código que aparecer.</li></ol>
<button id="b">Gerar código</button><div id="cod"></div></div></div>
<script>
const T=${JSON.stringify(token)},B=location.pathname.replace(/\\/conectar$/,"");
async function st(){try{const r=await fetch(B+"/status?t="+encodeURIComponent(T));const j=await r.json();
if(j.status==="conectado"){document.getElementById("st").innerHTML='<span class="ok">✅ WhatsApp conectado.</span> Pode fechar esta página.';document.getElementById("box").hidden=true;return true}
document.getElementById("st").textContent="Ainda não conectado.";document.getElementById("box").hidden=false}catch(e){document.getElementById("st").textContent="Sem resposta do servidor. Tente de novo em 1 minuto."}return false}
document.getElementById("b").onclick=async()=>{const b=document.getElementById("b"),c=document.getElementById("cod");b.disabled=true;b.textContent="Gerando… (pode levar até 1 minuto)";
try{const r=await fetch(B+"/parear",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({t:T})});const j=await r.json();
if(j.jaConectado){await st();return}
if(j.codigo){c.innerHTML='<div class="cod">'+j.codigo.replace(/(.{4})(.{4})/,"$1-$2")+'</div><p>Digite esse código no WhatsApp. Ele vale por poucos minutos.</p>';const t=setInterval(async()=>{if(await st())clearInterval(t)},4000)}
else c.innerHTML='<p class="err">'+(j.erro||"Não deu certo.")+'</p>'}catch(e){c.innerHTML='<p class="err">Sem resposta do servidor. Tente de novo.</p>'}
b.disabled=false;b.textContent="Gerar outro código"};
st();
</script></body></html>`;
}

module.exports = { criarContaExtra, _teste: { sha256, paginaConectar } };
