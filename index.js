/**
 * Motor de WhatsApp — Keller IA
 *
 * O que faz:
 *  - Conecta no WhatsApp do Keller (QR code na página inicial, só na primeira vez).
 *  - ATENDENTE: responde sozinho quem chama, com os dados de empresas/keller-ia.json
 *    e com tudo o que o Keller já ensinou.
 *  - Quando não sabe responder, avisa o cliente que vai confirmar e manda a pergunta
 *    pro Keller na conversa dele com ele mesmo ("Você"). O Keller responde ali
 *    (arrastando a mensagem pro lado) ou direto na conversa do cliente, e o motor
 *    guarda a resposta pra usar nas próximas vezes.
 *  - Conversa com todo mundo (clientes, família, amigos). Se o Keller digitar numa
 *    conversa, o atendente fica quieto nela por 2h. Grupos nunca são respondidos.
 *  - Endpoints /enviar e /auto-enviar continuam servindo o Painel de Leads.
 *  - Envio automático de prospecção (prospeccaoEnvio.js): /prospeccao/enviar e /prospeccao/enviados.
 *
 * Plano grátis do Render:
 *  - A sessão do WhatsApp fica salva no Firestore (criptografada), então reinício
 *    não pede QR code de novo.
 *  - O próprio motor se chama a cada 10 minutos pra não "dormir".
 *
 * Usa a biblioteca Baileys (não oficial). Funciona bem, mas evite volume alto de
 * mensagens iguais pra não arriscar o número.
 */

require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");
// Correção do Baileys (08/12/2026): chaves pelo LID quando o WhatsApp recusa pelo número. Antes de carregar o Baileys.
console.log("Correção do Baileys (chaves pelo LID):", require("./scripts/patch-baileys").aplicar());
const { criarLidFallback } = require("./lidFallback");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  downloadMediaMessage,
  generateMessageIDV2,
} = require("@whiskeysockets/baileys");

const fsdb = require("./firestore");
const { criarCofre } = require("./cofre");
const { usarSessaoFirestore } = require("./sessao");
const { carregarMemoria } = require("./memoria");
const { criarAtendente } = require("./atendente");
const { mensagemPadrao, hojeData } = require("./prospeccao");
const { registrarPonto } = require("./ponto");
const { iniciarVigia, registrarVigia } = require("./vigia");
const { registrarNfe } = require("./nfe");
const { registrarCaixa } = require("./caixa");
const { registrarTarefas } = require("./tarefas");
const { criarEnvioProspeccao, registrarProspeccao } = require("./prospeccaoEnvio");
const { criarContaExtra } = require("./contaExtra");

const EMPRESAS_DIR = path.join(__dirname, "empresas");
const EMPRESA_ARQUIVO = process.env.EMPRESA_ARQUIVO || "keller-ia.json";
const AUTH_DIR = path.join(__dirname, "auth_info");
const ATENDENTE_LIGADO = process.env.ATENDENTE_LIGADO === "sim"; // desligado por padrão
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || ""; // chave que o painel de leads usa pra autenticar o envio

const PAUSA_KELLER_FALOU_MS = 2 * 60 * 60 * 1000; // Keller entrou numa conversa: atendente fica quieto 2h pra não atropelar
const PAUSA_KELLER_RESOLVEU_MS = 10 * 60 * 1000; // Keller respondeu uma pendência na conversa: volta em 10 min
const ESPERA_JUNTAR_MS = 6000; // espera o cliente terminar de mandar várias mensagens seguidas
const IDADE_MAX_MSG_MS = 30 * 60 * 1000; // ignora mensagens antigas (histórico)
const LIMITE_ENVIOS_POR_DIA = 20;
const ENVIOS_POR_EXECUCAO = 2;

// ---------- IA ----------
let groq = null;
if (process.env.GROQ_API_KEY) {
  try {
    const Groq = require("groq-sdk");
    groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    console.log("🤖 Atendente de IA ativado (GROQ_API_KEY encontrada).");
  } catch (erro) {
    console.error("Não consegui iniciar a IA (seguindo sem ela):", erro.message);
  }
} else {
  console.log("ℹ️  GROQ_API_KEY não configurada — atendente desligado (só /enviar funciona).");
}

function carregarEmpresa() {
  const arquivo = path.join(EMPRESAS_DIR, EMPRESA_ARQUIVO);
  if (fs.existsSync(arquivo)) return JSON.parse(fs.readFileSync(arquivo, "utf-8"));
  const primeiro = fs.readdirSync(EMPRESAS_DIR).find((f) => f.endsWith(".json"));
  return primeiro ? JSON.parse(fs.readFileSync(path.join(EMPRESAS_DIR, primeiro), "utf-8")) : null;
}

const cofre = criarCofre();
if (!cofre) console.log("⚠️  Sem SEGREDO_SESSAO/GROQ_API_KEY: sessão e memória não serão salvas no Firestore.");

let memoria = null;
let atendente = null;
let sessao = null;
let sock = null;
let ultimoQrDataUrl = null;
let statusConexao = "iniciando"; // iniciando | aguardando_qr | conectado | caiu
let ultimaQueda = null; // { codigo, motivo, em } da última vez que a conexão caiu

// ---------- Utilidades ----------
const enviadasPeloMotor = new Set();
function lembrarEnviada(id) {
  enviadasPeloMotor.add(id);
  if (enviadasPeloMotor.size > 3000) enviadasPeloMotor.delete(enviadasPeloMotor.values().next().value);
}

// Guarda as mensagens que o motor mandou. Se o celular de quem recebe não
// conseguir abrir a criptografia, ele pede reenvio, e o Baileys busca aqui
// (getMessage). Sem isso a mensagem fica "Aguardando mensagem" pra sempre.
const MAX_GUARDADAS = 500;
const mensagensGuardadas = new Map(); // id -> conteúdo (proto.IMessage)
const MAX_SALVAS = 150; // quantas mensagens de texto ficam salvas no Firestore
function guardarMensagem(id, conteudo) {
  if (!id || !conteudo) return;
  mensagensGuardadas.set(id, conteudo);
  if (mensagensGuardadas.size > MAX_GUARDADAS) mensagensGuardadas.delete(mensagensGuardadas.keys().next().value);
  // Texto também vai pro Firestore: se o Render reiniciar antes do celular pedir
  // o reenvio, a mensagem ainda pode ser reenviada (senão fica "Aguardando mensagem").
  const texto = conteudo.conversation || conteudo.extendedTextMessage?.text;
  if (texto && memoria) {
    const salvas = memoria.dados.enviadas || (memoria.dados.enviadas = {});
    salvas[id] = { t: texto, em: Date.now() };
    const ids = Object.keys(salvas);
    if (ids.length > MAX_SALVAS) {
      ids.sort((a, b) => salvas[a].em - salvas[b].em);
      for (const velho of ids.slice(0, ids.length - MAX_SALVAS)) delete salvas[velho];
    }
    memoria.salvar("enviadas");
  }
}
function mensagemGuardada(id) {
  const m = mensagensGuardadas.get(id);
  if (m) return m;
  const salva = memoria?.dados?.enviadas?.[id];
  if (salva) {
    console.log(`🔁 Reenviando mensagem ${id} (recuperada do Firestore).`);
    return { conversation: salva.t };
  }
  console.log(`⚠️ Celular pediu reenvio da mensagem ${id}, mas ela não está guardada.`);
  return undefined;
}

// Contador de tentativas de reenvio (o Baileys usa pra não reenviar em loop).
const contadorReenvio = (() => {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    set: (k, v) => {
      m.set(k, v);
      if (m.size > 2000) m.delete(m.keys().next().value);
    },
    del: (k) => m.delete(k),
    flushAll: () => m.clear(),
  };
})();

async function enviar(jid, conteudo) {
  const messageId = generateMessageIDV2(sock.user?.id);
  lembrarEnviada(messageId); // antes de enviar: o eco da própria mensagem chega quase na hora
  const enviada = await sock.sendMessage(jid, conteudo, { messageId });
  guardarMensagem(enviada?.key?.id || messageId, enviada?.message);
  // Cada envio muda as chaves de criptografia: salva já, pra não perder se o Render reiniciar.
  sessao?.gravar().catch(() => {});
  return enviada;
}

function meusJids() {
  const me = sock?.authState?.creds?.me || sock?.user || {};
  const s = new Set();
  if (me.id) s.add(jidNormalizedUser(me.id));
  if (me.lid) s.add(jidNormalizedUser(me.lid));
  return s;
}
function meuJidPrincipal() {
  const me = sock?.authState?.creds?.me || sock?.user || {};
  return me.id ? jidNormalizedUser(me.id) : null;
}

const conversaPrivada = (jid) => /@(s\.whatsapp\.net|lid)$/.test(jid || "");
const digitos = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const ultimos8 = (n) => String(n || "").replace(/\D/g, "").slice(-8);

// O WhatsApp às vezes esconde o número (conversa "@lid"), mas costuma mandar o número
// verdadeiro junto da mensagem (senderPn). Guardamos o par pra mostrar o telefone ao Keller.
function lembrarTelefone(jid, m) {
  if (!memoria || !/@lid$/.test(jid || "")) return;
  const pn = [m?.key?.senderPn, m?.key?.remoteJidAlt].find((x) => /@s\.whatsapp\.net$/.test(x || ""));
  const d = digitos(pn);
  if (!d) return;
  const mapa = (memoria.dados.ajustes.telefones ||= {});
  if (mapa[jid] === d) return;
  delete mapa[jid];
  mapa[jid] = d;
  const chaves = Object.keys(mapa);
  if (chaves.length > 1000) chaves.slice(0, chaves.length - 1000).forEach((k) => delete mapa[k]);
  memoria.salvar("ajustes");
}
function telefoneDe(jid) {
  if (/@s\.whatsapp\.net$/.test(jid || "")) return digitos(jid);
  return memoria?.dados?.ajustes?.telefones?.[jid] || "";
}
function telefoneBonito(d) {
  const m = String(d || "").match(/^55(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : d ? `+${d}` : "";
}
function numeroBonito(jid) {
  const d = telefoneDe(jid);
  if (!d) return "número oculto pelo WhatsApp";
  return `${telefoneBonito(d)} — wa.me/${d}`;
}

function paraJid(numero) {
  let d = String(numero).replace(/\D/g, "");
  if (d.length <= 11) d = "55" + d;
  return `${d}@s.whatsapp.net`;
}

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
    c.templateButtonReplyMessage?.selectedDisplayText ||
    ""
  );
}
function idadeMs(m) {
  const t = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0);
  return t ? Date.now() - t * 1000 : 0;
}

function estaIgnorado(jid, m) {
  const lista = memoria?.dados.ajustes.ignorar || [];
  const candidatos = [digitos(jid), digitos(m?.key?.senderPn), digitos(m?.key?.remoteJidAlt)].filter(Boolean);
  return lista.some((n) => candidatos.some((c) => ultimos8(c) === ultimos8(n)));
}
function numerosDaConversa(jid, m) {
  return [digitos(jid), digitos(m?.key?.senderPn), digitos(m?.key?.remoteJidAlt), telefoneDe(jid)].filter(Boolean);
}
function estaPausado(jid) {
  const ate = memoria?.dados.pausas[jid];
  if (!ate) return false;
  if (Date.now() < ate) return true;
  delete memoria.dados.pausas[jid];
  memoria.salvar("pausas");
  return false;
}
function pausar(jid, ms) {
  memoria.dados.pausas[jid] = Date.now() + ms;
  memoria.salvar("pausas");
}

function gerarCodigo() {
  const letras = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c;
  do {
    c = Array.from({ length: 3 }, () => letras[Math.floor(Math.random() * letras.length)]).join("");
  } while (memoria.dados.pendencias[c]);
  return c;
}
function pendenciaDoCliente(jid) {
  return Object.keys(memoria.dados.pendencias).find((c) => memoria.dados.pendencias[c].jid === jid) || null;
}

// ---------- Clientes de sistemas e pedidos de alteração ----------
// Só números cadastrados com #cliente podem pedir alteração em sistema.
// O agente "Mecânico" (tarefa agendada do time) lê os pedidos em /time/alteracoes,
// faz a mudança, manda link de teste e só publica depois da aprovação do cliente.
function numeroDoCliente(jid, m) {
  const sistemas = memoria?.dados?.sistemas || {};
  const candidatos = [digitos(jid), digitos(m?.key?.senderPn), digitos(m?.key?.remoteJidAlt)].filter(Boolean);
  return Object.keys(sistemas).find((n) => candidatos.some((c) => ultimos8(c) === ultimos8(n))) || null;
}
function alteracoesDoCliente(jid) {
  return Object.entries(memoria.dados.alteracoes || {})
    .filter(([, a]) => a.jid === jid)
    .sort((a, b) => (b[1].atualizadoEm || 0) - (a[1].atualizadoEm || 0));
}
function clienteSistemaDe(jid, m) {
  const numero = numeroDoCliente(jid, m);
  if (!numero) return null;
  const cs = { ...memoria.dados.sistemas[numero], numero };
  const aberto = alteracoesDoCliente(jid).find(([, a]) => STATUS_ABERTOS.includes(a.status));
  if (aberto) {
    const [id, a] = aberto;
    cs.pedidoAberto = { id, pedido: a.pedido, status: a.status, link: a.linkTeste || "" };
    if (a.status === "em_teste") cs.testeAberto = cs.pedidoAberto;
  }
  return cs;
}
const STATUS_ABERTOS = ["novo", "em_andamento", "em_teste", "aguardando_cliente", "escalado"];
function gerarIdAlteracao() {
  return "ALT-" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
}
function registrarAlteracao(jid, nome, cs, pedido) {
  const agora = Date.now();
  // Já tem pedido em aberto (ajuste no teste, detalhe a mais, aceite de orçamento):
  // entra no mesmo pedido e volta pra fila do Mecânico.
  if (cs.pedidoAberto && memoria.dados.alteracoes[cs.pedidoAberto.id]) {
    const a = memoria.dados.alteracoes[cs.pedidoAberto.id];
    if (a.status !== "escalado") a.status = "novo";
    a.historico.push({ em: agora, de: "cliente", texto: pedido });
    a.atualizadoEm = agora;
    memoria.salvar("alteracoes");
    console.log(`🛠️ Complemento no pedido ${cs.pedidoAberto.id} (${cs.cliente}): ${pedido}`);
    return cs.pedidoAberto.id;
  }
  const id = gerarIdAlteracao();
  memoria.dados.alteracoes[id] = {
    jid,
    numero: cs.numero,
    nome: nome || "",
    cliente: cs.cliente,
    sistema: cs.sistema,
    ...(cs.tipo ? { tipo: cs.tipo } : {}), // "documentos": pedido de preencher documento (Secretário de Documentos), não é mudança em app
    pedido,
    aprovador: cs.modo === "keller" ? "keller" : "cliente", // "keller": o Keller aprova o teste, o cliente não recebe nada do motor
    status: "novo", // novo | em_andamento | em_teste | aprovado | publicado | escalado | cancelado
    linkTeste: "",
    historico: [{ em: agora, de: "cliente", texto: pedido }],
    criadoEm: agora,
    atualizadoEm: agora,
  };
  // Guarda só os 100 mais recentes.
  const ids = Object.keys(memoria.dados.alteracoes);
  if (ids.length > 100) {
    ids.sort((x, y) => memoria.dados.alteracoes[x].atualizadoEm - memoria.dados.alteracoes[y].atualizadoEm);
    for (const velho of ids.slice(0, ids.length - 100)) delete memoria.dados.alteracoes[velho];
  }
  memoria.salvar("alteracoes");
  console.log(`🛠️ Novo pedido de alteração ${id} (${cs.cliente} / ${cs.sistema}): ${pedido}`);
  return id;
}
function aprovarTeste(cs) {
  if (!cs.testeAberto) return null;
  const a = memoria.dados.alteracoes[cs.testeAberto.id];
  if (!a) return null;
  a.status = "aprovado";
  a.historico.push({ em: Date.now(), de: "cliente", texto: "Aprovou o teste." });
  a.atualizadoEm = Date.now();
  memoria.salvar("alteracoes");
  console.log(`🛠️ Cliente aprovou o teste do pedido ${cs.testeAberto.id}.`);
  return cs.testeAberto.id;
}

// ---------- Modo "Keller aprova" (cliente cadastrado com modo "keller") ----------
// O motor NUNCA responde no chat desse cliente: o Keller conversa normal.
// O motor só lê a conversa; quando o cliente pede mudança no sistema, anota o pedido,
// o Mecânico faz no TESTE e manda pro Keller aprovar (OK) antes de ir pro oficial.
const ESPERA_ANALISAR_MS = 4 * 60 * 1000; // espera a conversa "assentar" antes de analisar
const timersSilenciosos = new Map(); // jid -> timer da análise (a conversa fica em memoria.dados.conversas)
const CONVERSA_MAX_IDADE_MS = 7 * 24 * 60 * 60 * 1000;
function conversaGuardada(jid) {
  if (!memoria.dados.conversas) memoria.dados.conversas = {};
  return memoria.dados.conversas[jid] || null;
}
function clienteSilencioso(jid, m) {
  if (!memoria) return null;
  const n = numeroDoCliente(jid, m);
  if (!n || memoria.dados.sistemas[n]?.modo !== "keller") return null;
  return clienteSistemaDe(jid, m);
}
function agendarAnaliseSilenciosa(jid, esperaMs = ESPERA_ANALISAR_MS) {
  clearTimeout(timersSilenciosos.get(jid));
  timersSilenciosos.set(
    jid,
    setTimeout(() => {
      timersSilenciosos.delete(jid);
      analisarSilencioso(jid).catch((e) => console.error("Erro ao analisar conversa:", e));
    }, esperaMs)
  );
}
function anotarSilencioso(jid, de, texto, nome, m) {
  if (!memoria) return;
  const c = conversaGuardada(jid) || { linhas: [], novas: 0, nome: "", numero: "" };
  c.linhas.push({ de, texto: String(texto).slice(0, 1500), em: Date.now() });
  c.linhas = c.linhas.filter((l) => Date.now() - l.em < CONVERSA_MAX_IDADE_MS).slice(-20);
  if (nome) c.nome = nome;
  if (m && de === "cliente") c.numero = numeroDoCliente(jid, m) || c.numero || "";
  if (de === "cliente") c.novas++;
  memoria.dados.conversas[jid] = c;
  memoria.salvar("conversas");
  // Cliente ou Keller ainda falando: adia a análise.
  if (c.novas > 0) agendarAnaliseSilenciosa(jid);
}
// Depois de um reinício: o que ficou sem analisar é analisado de novo.
function retomarConversasSilenciosas() {
  for (const [jid, c] of Object.entries(memoria?.dados?.conversas || {})) {
    if (c?.novas > 0 && !timersSilenciosos.has(jid)) agendarAnaliseSilenciosa(jid, 60 * 1000);
  }
}
async function analisarSilencioso(jid) {
  if (!memoria) return;
  const c = conversaGuardada(jid);
  if (!c || !c.novas) return;
  if (!atendente) return agendarAnaliseSilenciosa(jid);
  const novas = c.novas;
  const cs = clienteSilencioso(jid, c.numero ? { key: { senderPn: c.numero } } : null);
  if (!cs) {
    c.novas = 0;
    memoria.salvar("conversas");
    return;
  }
  let pedido = null;
  try {
    pedido = await atendente.detectarPedidoSistema(cs, c.linhas, novas);
  } catch (erro) {
    // IA fora do ar: tenta de novo daqui a pouco, sem perder as mensagens.
    console.error("IA não conseguiu analisar a conversa:", erro.message);
    return agendarAnaliseSilenciosa(jid, 10 * 60 * 1000);
  }
  c.novas = Math.max(0, c.novas - novas);
  memoria.salvar("conversas");
  if (!pedido) return;
  const complemento = cs.pedidoAberto && memoria.dados.alteracoes[cs.pedidoAberto.id];
  const id = registrarAlteracao(jid, c.nome || cs.cliente, cs, pedido);
  console.log(`🛠️ Pedido silencioso ${id} (${cs.cliente}): ${pedido}`);
  await avisarKeller(
    `${cs.tipo === "documentos" ? "📄" : "🛠️"} ${complemento ? "Complemento no pedido" : "Anotei um pedido"} da *${cs.cliente}* (${id}):\n\n“${pedido}”\n\n` +
      (cs.tipo === "documentos"
        ? `Eu preparo o documento ou a resposta e te mando aqui para você aprovar. Nada vai para ${cs.cliente} antes do seu OK.\n`
        : `O time faz na versão de TESTE e te manda aqui para você aprovar. Nada muda no sistema dele antes do seu OK.\n`) +
      `Se não era para fazer, mande: #cancelar ${id}`
  );
  await notificarCelular(`Pedido da ${cs.cliente}`, pedido);
}

// Notificação que TOCA no celular (mensagem pra si mesmo no WhatsApp não toca).
// Usa o app gratuito ntfy; o tópico é criado pelo comando #aviso.
async function notificarCelular(titulo, texto) {
  const topico = memoria?.dados?.ajustes?.ntfy;
  if (!topico) return;
  try {
    await fetch(`https://ntfy.sh/${topico}`, {
      method: "POST",
      body: texto,
      headers: { Title: titulo, Priority: "high", Tags: "bell" },
    });
  } catch (erro) {
    console.error("Não consegui mandar a notificação pro celular:", erro.message);
  }
}

async function avisarKeller(texto) {
  const eu = meuJidPrincipal();
  if (!eu) return null;
  try {
    return await enviar(eu, { text: texto });
  } catch (erro) {
    console.error("Não consegui avisar o Keller:", erro.message);
    return null;
  }
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Atendimento ----------
const filaCliente = new Map(); // jid -> { partes, nome, timer, msg }

function enfileirarCliente(jid, nome, texto, m) {
  const f = filaCliente.get(jid) || { partes: [], nome, timer: null, msg: m };
  f.partes.push(texto);
  f.nome = nome || f.nome;
  f.msg = m;
  clearTimeout(f.timer);
  f.timer = setTimeout(() => {
    filaCliente.delete(jid);
    processarCliente(jid, f.nome, f.partes.join("\n"), f.msg).catch((e) =>
      console.error("Erro no atendimento:", e)
    );
  }, ESPERA_JUNTAR_MS);
  filaCliente.set(jid, f);
}

async function processarCliente(jid, nome, texto, m) {
  if (!memoria.dados.ajustes.ativo || estaPausado(jid) || estaIgnorado(jid, m)) return;
  const empresa = carregarEmpresa();
  if (!empresa) return;

  try {
    await sock.sendPresenceUpdate("composing", jid);
  } catch {}

  const cs = clienteSistemaDe(jid, m);
  let r;
  try {
    r = await atendente.responder(jid, nome, texto, cs);
  } catch (erro) {
    console.error("Erro da IA:", erro.message);
    await avisarKeller(
      `⚠️ A IA não conseguiu responder ${nome || "um cliente"} (${numeroBonito(jid)}). Mensagem dele:\n\n"${texto}"\n\nResponda você direto na conversa.`
    );
    return;
  }

  if (r.silencio) {
    console.log(`🤫 Mensagem pessoal de ${nome || jid}, não respondi.`);
    try {
      await sock.sendPresenceUpdate("paused", jid);
    } catch {}
    return;
  }

  // Se o Keller entrou na conversa enquanto a IA pensava, não atropela.
  if (estaPausado(jid)) return;

  if (r.texto) {
    // Como gente: às vezes 2 mensagens seguidas, com "digitando..." entre elas.
    const partes = r.texto.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const bolhas = partes.length > 2 ? [partes[0], partes.slice(1).join("\n")] : partes;
    for (let i = 0; i < bolhas.length; i++) {
      if (i > 0) {
        try {
          await sock.sendPresenceUpdate("composing", jid);
        } catch {}
      }
      await espera(Math.min(6000, 1000 + bolhas[i].length * 45 + Math.random() * 800));
      if (estaPausado(jid)) return; // Keller entrou na conversa no meio
      await enviar(jid, { text: bolhas[i] });
    }
    console.log(`📤 Respondi ${nome || jid}: ${bolhas.join(" / ")}`);
  }
  try {
    await sock.sendPresenceUpdate("paused", jid);
  } catch {}

  if (cs && (r.alteracao || r.aprovado)) {
    if (r.aprovado) aprovarTeste(cs);
    if (r.alteracao) registrarAlteracao(jid, nome, cs, r.alteracao.pedido);
    return; // pedido de sistema: quem cuida é o time, não precisa chamar o Keller
  }
  if (r.chamar && r.chamar.pergunta) await criarPendencia(jid, nome, r.chamar.pergunta);
  // Cliente de sistema falando do sistema (ex.: "o campo da agenda") não pode virar pendência por engano.
  else if (!cs && PEDIDO_DE_ACAO.test(texto)) await criarPendencia(jid, nome, `Pediu: "${texto}"`);
}

// "OK" do Keller num teste pronto. "ok, mas muda a cor" é ajuste, não aprovação.
function respostaDeAprovacao(t) {
  const x = String(t || "").trim().toLowerCase();
  if (/\b(mas|por[eé]m|s[oó] que|muda|mude|troca|troque|tira|tire|coloca|coloque|ajusta|ajuste|falta|faltou|errad|n[aã]o)\b/.test(x)) return false;
  return /^(ok+|okay|pode|aprov|sim|manda|publica|beleza|blz|perfeito|certo|ficou (bom|[oó]timo|top|show|certo|perfeito)|top|show|isso|👍|✅)/u.test(x);
}

// Coisas que a assistente não consegue fazer sozinha: se a pessoa pedir e a IA
// esquecer de chamar o Keller, o motor chama mesmo assim.
const PEDIDO_DE_ACAO =
  /\b(alarme|despertador|lembrete|lembra (ele|o keller)|agenda|agendar|marca(r)? (um|uma|o|a)? ?hor[aá]rio|pix|pagar|pagamento|transfer|encomend|comprar|reserva|buscar|busca (eu|a gente)|leva(r)? |traz(er)? |confirma)/i;

async function criarPendencia(jid, nome, pergunta, alteracaoId = null, tipo = "") {
  const existente = pendenciaDoCliente(jid);
  let codigo = existente;
  if (existente) {
    const p = memoria.dados.pendencias[existente];
    p.pergunta = `${p.pergunta} / ${pergunta}`;
  } else {
    codigo = gerarCodigo();
    memoria.dados.pendencias[codigo] = { jid, nome: nome || "", pergunta, criadaEm: Date.now(), alertaId: null };
  }
  const p = memoria.dados.pendencias[codigo];
  if (alteracaoId) p.alteracaoId = alteracaoId;
  const a = p.alteracaoId ? memoria.dados.alteracoes[p.alteracaoId] : null;
  if (tipo === "aprovar") p.aprovar = true;
  const alerta = await avisarKeller(
    tipo === "aprovar"
      ? `🛠️ *Pronto para você aprovar* (#${codigo})\n🏢 ${a?.cliente || p.nome || "Cliente"} — ${a?.sistema || ""}\n\n` +
          `${pergunta}\n\n` +
          (a?.tipo === "documentos"
            ? `*Arraste esta mensagem pro lado e responda OK* que eu envio. `
            : `*Arraste esta mensagem pro lado e responda OK* que eu coloco no sistema oficial. `) +
          `Se quiser mudar algo, escreva o que ajustar.`
      : p.alteracaoId
      ? `🛠️ *O time precisa de você* (#${codigo})\n` +
          `👤 ${p.nome || "Cliente"} — ${numeroBonito(jid)}\n\n` +
          `${p.pergunta}\n\n` +
          `*Arraste esta mensagem pro lado e responda* (ex.: "pode fazer", "cobra R$ 300", "não faz"). O time segue a partir da sua resposta${a?.aprovador === "keller" ? "." : " e fala com o cliente."}`
      : `❓ *Pergunta de cliente* (#${codigo})\n` +
          `👤 ${p.nome || "Cliente"} — ${numeroBonito(jid)}\n\n` +
          `${p.pergunta}\n\n` +
          `Eu disse que ia confirmar com você. *Arraste esta mensagem pro lado e escreva a resposta*: eu mando pro cliente e guardo pra próxima vez. ` +
          `Se preferir, responda direto na conversa dele.`
  );
  if (alerta?.key?.id) p.alertaId = alerta.key.id;
  memoria.salvar("pendencias");
  await notificarCelular(
    tipo === "aprovar" ? `Pronto para aprovar (#${codigo})` : `Assistente precisa de voce (#${codigo})`,
    `${p.nome || "Contato"} (${numeroBonito(jid)}): ${p.pergunta}\n\nResponda na conversa com voce mesmo no WhatsApp.`
  );
}

function guardarConhecimento(pergunta, resposta) {
  const lista = memoria.dados.conhecimento.filter((c) => c.p.toLowerCase() !== pergunta.toLowerCase());
  lista.push({ p: pergunta, r: resposta, em: new Date().toISOString().slice(0, 10) });
  memoria.dados.conhecimento = lista.slice(-300);
  memoria.salvar("conhecimento");
}

async function resolverPendencia(codigo, resposta, origem) {
  const p = memoria.dados.pendencias[codigo];
  if (!p) return;
  if (!resposta) {
    await avisarKeller(`Faltou a resposta da #${codigo}. Escreva assim: #${codigo} sua resposta`);
    return;
  }
  delete memoria.dados.pendencias[codigo];
  memoria.salvar("pendencias");
  if (p.alteracaoId && memoria.dados.alteracoes[p.alteracaoId]) {
    // Resposta do Keller sobre um pedido de alteração: volta pro Mecânico com a decisão dele.
    const a = memoria.dados.alteracoes[p.alteracaoId];
    const aprovou = a.aprovador === "keller" && a.status === "em_teste" && respostaDeAprovacao(resposta);
    a.historico.push({ em: Date.now(), de: "keller", texto: aprovou ? "Aprovou o teste (OK)." : resposta });
    a.status = aprovou ? "aprovado" : "novo";
    a.atualizadoEm = Date.now();
    const respostaAprovada = aprovou && a.tipo === "documentos" ? a.respostaPendente : "";
    delete a.respostaPendente;
    memoria.salvar("alteracoes");
    if (respostaAprovada) {
      // Cliente de documentos: manda EXATAMENTE o texto que o Keller aprovou.
      try {
        await enviar(a.jid, { text: respostaAprovada });
        anotarSilencioso(a.jid, "keller", respostaAprovada, "", null);
        a.historico.push({ em: Date.now(), de: "time→cliente", texto: respostaAprovada });
        const temEmail = a.historico.some((h) => h.de === "time" && /RASCUNHO:/.test(h.texto || ""));
        if (!temEmail) a.status = "publicado";
        memoria.salvar("alteracoes");
        await avisarKeller(
          `✅ Respondi a ${a.cliente} no WhatsApp:\n\n"${respostaAprovada}"` +
            (temEmail ? `\n\nO e-mail com o documento sai na próxima rodada (em até 1 hora).` : "")
        );
      } catch (erro) {
        console.error("Não consegui mandar a resposta aprovada:", erro.message);
        a.respostaPendente = respostaAprovada;
        a.status = "em_teste";
        memoria.salvar("alteracoes");
        await criarPendencia(
          a.jid,
          a.nome,
          `⚠️ Não consegui mandar agora (${erro.message}). Responda OK de novo para eu tentar.\n\n💬 *Resposta para ${a.cliente}:*\n"${respostaAprovada}"`,
          p.alteracaoId,
          "aprovar"
        );
      }
      return;
    }
    // Não repassa direto pro cliente: o Mecânico lê a decisão e conversa com ele.
    if (aprovou && a.tipo === "documentos") await avisarKeller(`✅ Aprovado! Envio o pedido ${p.alteracaoId} na próxima rodada (em até 1 hora) e te aviso.`);
    else if (aprovou) await avisarKeller(`✅ Aprovado! O pedido ${p.alteracaoId} vai para o sistema oficial na próxima rodada do time (em até 1 hora). Te aviso quando estiver no ar.`);
    else if (a.aprovador === "keller") await avisarKeller(`✅ Anotei para o pedido ${p.alteracaoId}: "${resposta}". O time ajusta no teste e te manda de novo.`);
    else await avisarKeller(`✅ Recebi sua decisão sobre o pedido ${p.alteracaoId}. O time continua daqui e fala com ${p.nome || "o cliente"}.`);
    return;
  }
  guardarConhecimento(p.pergunta, resposta);

  if (origem === "conversa") {
    atendente.anotarFalaDoKeller(p.jid, resposta);
    pausar(p.jid, PAUSA_KELLER_RESOLVEU_MS);
    await avisarKeller(`✅ Guardei sua resposta pra "${p.pergunta}". Daqui a 10 minutos eu volto a atender ${p.nome || "esse cliente"}.`);
    return;
  }

  try {
    const texto = await atendente.redigirResposta(p.jid, p.pergunta, resposta);
    await enviar(p.jid, { text: texto });
    await avisarKeller(`✅ Respondi ${p.nome || "o cliente"} e guardei pra próxima:\n\n"${texto}"`);
  } catch (erro) {
    console.error("Erro ao mandar a resposta do Keller:", erro.message);
    await enviar(p.jid, { text: resposta });
    await avisarKeller(`✅ Mandei sua resposta pro ${p.nome || "cliente"} do jeito que você escreveu e guardei pra próxima.`);
  }
}

const AJUDA =
  "🤖 *Comandos do atendente* (mande aqui, na conversa com você mesmo):\n\n" +
  "• Arraste uma pergunta pro lado e responda: eu repasso e guardo.\n" +
  "• #ABC resposta → responde a pergunta #ABC\n" +
  "• #ensinar pergunta | resposta → ensina algo novo\n" +
  "• #esquecer pergunta → apaga algo que ensinou\n" +
  "• #ignorar 14999999999 → nunca responder esse número\n" +
  "• #liberar 14999999999 → voltar a responder esse número\n" +
  "• #desligar / #ligar → para ou volta todo o atendimento\n" +
  "• #status → o que está pendente\n" +
  "• #aviso → liga a notificação que toca no celular quando eu precisar de você\n" +
  "• #aviso desligar → desliga essa notificação\n" +
  "• #aprendido → tudo o que você já ensinou\n\n" +
  "🧾 *App de Nota Fiscal* (DuaPi.NFe):\n" +
  "• #nfe nova Nome da Empresa → cria o acesso de uma empresa\n" +
  "• #nfe empresas → lista as empresas\n" +
  "• #nfe senha código → gera senha nova\n\n" +
  "🛠️ *Clientes de sistemas* (o time cuida das alterações):\n" +
  "• #cliente 14999999999 | Empresa | Sistema → cadastra quem pode pedir alteração\n" +
  "• #cliente remover 14999999999 → tira do cadastro\n" +
  "• #clientes → lista os cadastrados\n" +
  "• #pedidos → pedidos de alteração em aberto\n" +
  "• #cancelar ALT-xxx → cancela um pedido de alteração\n\n" +
  "📤 *Prospecção automática* (leads quentes do app):\n" +
  "• #prospeccao → quantas foram hoje, fila e quem respondeu\n" +
  "• #prospeccao parar / #prospeccao ligar → pausa ou volta o envio\n" +
  "• #prospeccao repetir → devolve para a fila as que deram erro no envio";

// Avisos que o próprio motor manda na conversa do Keller. Se um deles voltar
// como "mensagem do Keller" (eco depois de reinício/reenvio), não pode virar resposta pro cliente.
function pareceAvisoDoMotor(texto) {
  const t = String(texto || "").trim();
  return (
    /^(❓|✅|📋|📚|🔔|🔕|⚠️|🤖|⏸️|▶️|🗑️|🛠️|🛰️|🔴|🟢|⏳|🧾|📩|🚫|📤|📄)/u.test(t) ||
    /Pergunta de cliente|O time precisa de você|Arraste esta mensagem|Respondi .* e guardei|Comandos do atendente/i.test(t)
  );
}

async function comandoDoKeller(m, texto) {
  const t = texto.trim();
  const pend = memoria.dados.pendencias;
  const citado = conteudoDa(m).extendedTextMessage?.contextInfo?.stanzaId;

  // 1) Resposta a uma pergunta pendente
  const mc = t.match(/^#([A-Za-z0-9]{3})(?=\s|:|,|-|$)[\s:,-]*/);
  if (mc && pend[mc[1].toUpperCase()]) return resolverPendencia(mc[1].toUpperCase(), t.slice(mc[0].length).trim(), "chat");
  if (citado) {
    const codigo = Object.keys(pend).find((c) => pend[c].alertaId === citado);
    if (codigo) return resolverPendencia(codigo, t, "chat");
  }

  // 2) Comandos
  if (t.startsWith("#")) {
    const [cmd, ...resto] = t.slice(1).split(/\s+/);
    const arg = resto.join(" ").trim();
    const respostaVigia = vigia ? vigia.comando(cmd.toLowerCase(), arg) : null;
    if (cmd.toLowerCase() === "nfe") {
      try { return avisarKeller(await nfe.comando(arg)); } catch (e) { return avisarKeller("⚠️ App de nota: " + e.message); }
    }
    if (respostaVigia) return avisarKeller(respostaVigia);
    if (["prospeccao", "prospecção"].includes(cmd.toLowerCase())) return avisarKeller(envioProspeccao.comando(arg));
    switch (cmd.toLowerCase()) {
      case "ajuda":
      case "comandos":
        return avisarKeller(AJUDA);
      case "status": {
        const lista = Object.entries(pend).map(([c, p]) => `• #${c} ${p.nome || "Cliente"} (${numeroBonito(p.jid)}): ${p.pergunta}`);
        return avisarKeller(
          `📋 Atendente ${memoria.dados.ajustes.ativo ? "LIGADO" : "DESLIGADO"}\n` +
            `Ensinamentos guardados: ${memoria.dados.conhecimento.length}\n` +
            `Números ignorados: ${memoria.dados.ajustes.ignorar.length}\n\n` +
            (lista.length ? `Perguntas esperando você:\n${lista.join("\n")}` : "Nenhuma pergunta pendente. ✅")
        );
      }
      case "aprendido": {
        const lista = memoria.dados.conhecimento.slice(-40).map((c) => `• ${c.p}\n   → ${c.r}`);
        return avisarKeller(lista.length ? `📚 O que você já me ensinou:\n\n${lista.join("\n")}` : "Ainda não aprendi nada com você.");
      }
      case "ensinar":
      case "aprender": {
        const [p, r] = arg.split("|").map((s) => (s || "").trim());
        if (!p || !r) return avisarKeller("Escreva assim: #ensinar pergunta | resposta");
        guardarConhecimento(p, r);
        return avisarKeller(`✅ Aprendi: "${p}" → "${r}"`);
      }
      case "esquecer": {
        const antes = memoria.dados.conhecimento.length;
        memoria.dados.conhecimento = memoria.dados.conhecimento.filter((c) => !c.p.toLowerCase().includes(arg.toLowerCase()));
        memoria.salvar("conhecimento");
        return avisarKeller(`🗑️ Apaguei ${antes - memoria.dados.conhecimento.length} ensinamento(s).`);
      }
      case "ignorar": {
        const n = arg.replace(/\D/g, "");
        if (n.length < 8) return avisarKeller("Escreva assim: #ignorar 14999999999");
        if (!memoria.dados.ajustes.ignorar.includes(n)) memoria.dados.ajustes.ignorar.push(n);
        memoria.salvar("ajustes");
        return avisarKeller(`🔕 Não vou mais responder o ${n}.`);
      }
      case "liberar": {
        const n = arg.replace(/\D/g, "");
        memoria.dados.ajustes.ignorar = memoria.dados.ajustes.ignorar.filter((x) => ultimos8(x) !== ultimos8(n));
        for (const jid of Object.keys(memoria.dados.pausas)) if (ultimos8(digitos(jid)) === ultimos8(n)) delete memoria.dados.pausas[jid];
        memoria.salvar("ajustes");
        memoria.salvar("pausas");
        return avisarKeller(`🔔 Voltei a responder o ${n}.`);
      }
      case "aviso":
      case "notificacao":
      case "notificação": {
        if (/^(desligar|off|parar)$/i.test(arg)) {
          delete memoria.dados.ajustes.ntfy;
          memoria.salvar("ajustes");
          return avisarKeller("🔕 Notificação no celular desligada.");
        }
        if (!memoria.dados.ajustes.ntfy) {
          memoria.dados.ajustes.ntfy = "keller-" + require("crypto").randomBytes(9).toString("hex");
          memoria.salvar("ajustes");
        }
        const topico = memoria.dados.ajustes.ntfy;
        await avisarKeller(
          "🔔 *Notificação no celular*\n\n" +
            "1. Instale o app gratuito *ntfy* (App Store ou Play Store).\n" +
            "2. Abra, toque em *+* e assine este tópico (copie exatamente):\n\n" +
            `${topico}\n\n` +
            "3. Permita as notificações.\n\n" +
            "Pronto: toda vez que alguém pedir algo que só você resolve, seu celular apita. Mandei um teste agora. Não compartilhe esse nome de tópico."
        );
        return notificarCelular("Teste da assistente", "Se apareceu, a notificação está funcionando!");
      }
      case "cliente": {
        if (/^remover\b/i.test(arg)) {
          const n = arg.replace(/\D/g, "");
          const achado = Object.keys(memoria.dados.sistemas).find((x) => ultimos8(x) === ultimos8(n));
          if (!achado) return avisarKeller("Não achei esse número no cadastro. Mande #clientes pra ver a lista.");
          delete memoria.dados.sistemas[achado];
          memoria.salvar("sistemas");
          return avisarKeller(`🗑️ Tirei o ${achado} do cadastro de clientes de sistema.`);
        }
        const [num, cliente, sistema, obs] = arg.split("|").map((x) => (x || "").trim());
        const n = (num || "").replace(/\D/g, "");
        if (n.length < 10 || !cliente || !sistema)
          return avisarKeller("Escreva assim: #cliente 14999999999 | Nome da empresa | Nome do sistema");
        memoria.dados.sistemas[n] = { cliente, sistema, ...(obs ? { obs } : {}) };
        memoria.salvar("sistemas");
        return avisarKeller(`🛠️ Cadastrado: ${n} (${cliente}) pode pedir alterações no ${sistema}. O time cuida e só te chama no que não resolver.`);
      }
      case "clientes": {
        const lista = Object.entries(memoria.dados.sistemas).map(([n, c]) => `• ${n} — ${c.cliente} (${c.sistema})${c.modo === "keller" ? " · você aprova, o motor não responde" : ""}`);
        return avisarKeller(lista.length ? `🛠️ Clientes de sistema:\n${lista.join("\n")}` : "🛠️ Nenhum cliente de sistema cadastrado ainda.");
      }
      case "cancelar": {
        const id = arg.trim().toUpperCase();
        const a = memoria.dados.alteracoes[id];
        if (!a) return avisarKeller("Não achei esse pedido. Mande #pedidos pra ver os abertos.");
        a.status = "cancelado";
        a.historico.push({ em: Date.now(), de: "keller", texto: "Cancelou o pedido." });
        a.atualizadoEm = Date.now();
        memoria.salvar("alteracoes");
        for (const c of Object.keys(pend)) if (pend[c].alteracaoId === id) delete pend[c];
        memoria.salvar("pendencias");
        return avisarKeller(`🗑️ Pedido ${id} cancelado. Nada foi mudado no sistema oficial.`);
      }
      case "pedidos": {
        const nomes = { novo: "na fila", em_andamento: "sendo feito", em_teste: "esperando o cliente aprovar", aprovado: "aprovado, vai pro ar", escalado: "esperando você" };
        const abertos = Object.entries(memoria.dados.alteracoes)
          .filter(([, a]) => nomes[a.status])
          .map(([id, a]) => `• ${id} ${a.cliente}: ${a.pedido} — ${a.aprovador === "keller" && a.status === "em_teste" ? "esperando o SEU OK" : nomes[a.status]}`);
        return avisarKeller(abertos.length ? `🛠️ Pedidos de alteração em aberto:\n${abertos.join("\n")}` : "🛠️ Nenhum pedido de alteração em aberto.");
      }
      case "desligar":
      case "pausar":
        memoria.dados.ajustes.ativo = false;
        memoria.salvar("ajustes");
        return avisarKeller("⏸️ Atendente desligado. Mande #ligar pra voltar.");
      case "ligar":
      case "ativar":
        memoria.dados.ajustes.ativo = true;
        memoria.salvar("ajustes");
        return avisarKeller(
          ATENDENTE_LIGADO
            ? "▶️ Atendente ligado."
            : "⏸️ O atendente de IA está desligado no sistema. Pra religar, peça pro Claude (ou crie ATENDENTE_LIGADO=sim no Render)."
        );
      default:
        return avisarKeller(`Não conheço o comando #${cmd}.\n\n${AJUDA}`);
    }
  }

  // 3) Texto solto: se só tem uma pergunta pendente (de menos de 12h), vale como resposta dela.
  const codigos = Object.keys(pend);
  if (
    codigos.length === 1 &&
    !pareceAvisoDoMotor(t) &&
    Date.now() - (pend[codigos[0]].criadaEm || 0) < 12 * 60 * 60 * 1000
  ) {
    return resolverPendencia(codigos[0], t, "chat");
  }
}

async function textoDeAudio(m) {
  try {
    const buffer = await downloadMediaMessage(m, "buffer", {}, { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage });
    return await atendente.transcrever(buffer);
  } catch (erro) {
    console.error("Não consegui transcrever áudio:", erro.message);
    return null;
  }
}

// Arquivos que clientes de documentos mandam (carta, formulário, foto de documento).
// Ficam no Firestore (config/arqTime_<id>), CRIPTOGRAFADOS, e o time lê em GET /time/arquivos/:id.
const ARQUIVO_MAX_BYTES = 450 * 1024; // limite do documento do Firestore (1 MB) depois de criptografar
async function guardarArquivoDoCliente(m, nome, mime) {
  if (!cofre) return null;
  try {
    const buffer = await downloadMediaMessage(m, "buffer", {}, { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage });
    if (!buffer || buffer.length > ARQUIVO_MAX_BYTES) {
      console.error(`Arquivo ${nome} grande demais (${buffer?.length || 0} bytes); não guardei.`);
      return null;
    }
    const id = "ARQ-" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
    await fsdb.setCampos(`config/arqTime_${id}`, {
      dados: cofre.cifrar({ nome: String(nome), mime: String(mime || ""), base64: buffer.toString("base64") }),
      criadoEm: Date.now(),
    });
    console.log(`📎 Arquivo guardado ${id}: ${nome} (${buffer.length} bytes)`);
    return { id, nome: String(nome) };
  } catch (erro) {
    console.error("Não consegui guardar o arquivo do cliente:", erro.message);
    return null;
  }
}

async function tratarMensagem(m, type) {
  if (!m.message || !m.key?.remoteJid) return;
  const jid = jidNormalizedUser(m.key.remoteJid);
  if (!conversaPrivada(jid)) return; // grupos, status, canais: nunca
  if (!m.key.fromMe) lembrarTelefone(jid, m);
  if (idadeMs(m) > IDADE_MAX_MSG_MS) return; // histórico antigo
  const c = conteudoDa(m);
  if (c.protocolMessage || c.reactionMessage || c.stickerMessage || c.senderKeyDistributionMessage && !textoDa(m)) return;

  const eu = meusJids();
  const naMinhaConversa = eu.has(jid);

  if (m.key.fromMe) {
    // Foi o próprio motor (inclusive mensagens de antes de um reinício, salvas no Firestore).
    if (enviadasPeloMotor.has(m.key.id) || memoria?.dados?.enviadas?.[m.key.id]) return;
    const texto = textoDa(m);
    if (naMinhaConversa && pareceAvisoDoMotor(texto)) return; // eco de um aviso do motor: nunca é resposta do Keller
    if (naMinhaConversa) {
      if (texto && memoria) await comandoDoKeller(m, texto);
      return;
    }
    // Keller digitou numa conversa de cliente
    if (!memoria) return;
    if (!numeroDoCliente(jid, m)) envioProspeccao.kellerFalou(numerosDaConversa(jid, m));
    if (clienteSilencioso(jid, m)) {
      // Cliente no modo "Keller aprova": só guarda a fala do Keller como contexto.
      if (texto) anotarSilencioso(jid, "keller", texto, "", null);
      return;
    }
    const f = filaCliente.get(jid);
    if (f) {
      clearTimeout(f.timer);
      filaCliente.delete(jid);
    }
    const codigo = pendenciaDoCliente(jid);
    if (codigo && texto) return resolverPendencia(codigo, texto, "conversa");
    pausar(jid, PAUSA_KELLER_FALOU_MS);
    if (texto && atendente) atendente.anotarFalaDoKeller(jid, texto);
    console.log(`👤 Keller falou com ${jid}: atendente pausado 2h nessa conversa.`);
    return;
  }

  // Mensagem de cliente
  // Lead da prospecção automática: o atendente não responde e não vira pedido; só avisa o Keller.
  if (memoria && type === "notify" && !naMinhaConversa && !numeroDoCliente(jid, m) && envioProspeccao.leadDe(numerosDaConversa(jid, m))) {
    let texto = textoDa(m);
    if (!texto && c.audioMessage && atendente) {
      const transcrito = await textoDeAudio(m);
      texto = transcrito ? `(áudio) ${transcrito}` : "(mandou um áudio)";
    }
    if (!texto && c.audioMessage) texto = "(mandou um áudio)";
    if (!texto && c.imageMessage) texto = "(mandou uma foto)";
    if (!texto && c.documentMessage) texto = `(mandou um arquivo: ${c.documentMessage.fileName || "documento"})`;
    console.log(`📩 Lead da prospecção ${m.pushName || jid}: ${texto}`);
    envioProspeccao.tratarResposta(numerosDaConversa(jid, m), texto, m.pushName || "");
    return;
  }
  // Cliente no modo "Keller aprova": o motor nunca responde; só lê e anota pedido de sistema.
  if (memoria && type === "notify" && !naMinhaConversa && clienteSilencioso(jid, m)) {
    let texto = textoDa(m);
    if (!texto && c.audioMessage && atendente) {
      const transcrito = await textoDeAudio(m);
      if (transcrito) texto = `(áudio) ${transcrito}`;
    }
    // Cliente de documentos: guarda o arquivo/foto que ele mandou pro Secretário de Documentos usar.
    const csDoc = clienteSilencioso(jid, m);
    if (csDoc?.tipo === "documentos") {
      const doc = c.documentMessage || c.documentWithCaptionMessage?.message?.documentMessage || null;
      const img = c.imageMessage || null;
      if (doc || img) {
        const legenda = texto || doc?.caption || "";
        const arq = await guardarArquivoDoCliente(m, doc ? doc.fileName || "documento" : "foto.jpg", (doc || img).mimetype || "");
        const desc = arq
          ? `(mandou o arquivo "${arq.nome}" — guardado como ${arq.id})`
          : `(mandou o arquivo "${doc?.fileName || "foto"}", mas não consegui guardar; peça pro Keller reenviar)`;
        texto = legenda ? `${legenda}\n${desc}` : desc;
      }
    }
    if (!texto && c.imageMessage) texto = "(mandou uma foto)";
    if (!texto) return;
    console.log(`👂 ${m.pushName || jid} (só lendo): ${texto}`);
    anotarSilencioso(jid, "cliente", texto, m.pushName || "", m);
    return;
  }
  // Atendente de IA DESLIGADO por decisão do Keller (nov/2026): não responde ninguém.
  // Pra religar no futuro, crie no Render a variável ATENDENTE_LIGADO=sim.
  // Exceção: clientes de sistema (cadastrados com #cliente) continuam atendidos, pra
  // pedidos de alteração e problemas nos apps chegarem no time (Mecânico).
  if (!ATENDENTE_LIGADO && !(memoria && numeroDoCliente(jid, m))) return;
  if (type !== "notify" || naMinhaConversa || !atendente || !memoria) return;
  if (!memoria.dados.ajustes.ativo || estaPausado(jid) || estaIgnorado(jid, m)) return;

  let texto = textoDa(m);
  if (!texto && c.audioMessage) {
    const transcrito = await textoDeAudio(m);
    texto = transcrito ? `(áudio) ${transcrito}` : "(a pessoa mandou um áudio que não consegui ouvir; peça com gentileza pra escrever)";
  }
  if (!texto && c.imageMessage) texto = "(o cliente mandou uma imagem sem texto)";
  if (!texto && c.documentMessage) texto = `(o cliente mandou um arquivo: ${c.documentMessage.fileName || "documento"})`;
  if (!texto && c.locationMessage) texto = "(o cliente mandou uma localização)";
  if (!texto && c.contactMessage) texto = "(o cliente mandou um contato)";
  if (!texto) return;

  console.log(`📩 ${m.pushName || jid}: ${texto}`);
  enfileirarCliente(jid, m.pushName || "", texto, m);
}

// ---------- Conexão ----------
async function prepararSessao() {
  if (cofre) {
    try {
      sessao = await usarSessaoFirestore(cofre);
      console.log(sessao.tinhaSessao ? "🔐 Sessão do WhatsApp recuperada do Firestore." : "🔐 Nenhuma sessão salva ainda: vai pedir QR code.");
      return;
    } catch (erro) {
      console.error("Não consegui usar a sessão do Firestore, usando disco:", erro.message);
    }
  }
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  sessao = { state, saveCreds, gravar: async () => {}, apagarTudo: async () => fs.rmSync(AUTH_DIR, { recursive: true, force: true }) };
}

async function iniciar() {
  if (!sessao) await prepararSessao();

  // Versão do WhatsApp Web anunciada na conexão. Se for antiga, o WhatsApp recusa (erro 405).
  // 1º: lê direto do web.whatsapp.com; 2º: lista do Baileys; senão, uma versão recente fixa.
  const VERSAO_RESERVA = [2, 3000, 1056491763];
  let version = VERSAO_RESERVA;
  if (process.env.WA_VERSION) {
    version = process.env.WA_VERSION.split(".").map(Number);
  } else {
    try {
      const web = await fetchLatestWaWebVersion();
      if (web?.isLatest && web.version) version = web.version;
      else {
        const bl = await fetchLatestBaileysVersion();
        if (bl?.isLatest && bl.version) version = bl.version;
      }
    } catch (erro) {
      console.error("Não consegui checar a versão mais recente do WhatsApp, seguindo com a reserva:", erro.message);
    }
  }
  console.log(`Conectando com a versão do WhatsApp Web ${version.join(".")}`);

  const lidFallback = criarLidFallback({ sock: () => sock });
  sock = makeWASocket({
    version,
    auth: sessao.state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    markOnlineOnConnect: false, // não "rouba" as notificações do celular do Keller
    syncFullHistory: false,
    msgRetryCounterCache: contadorReenvio,
    getMessage: async (key) => mensagemGuardada(key.id),
    lidFallback: lidFallback.fallback, // usado pelo Baileys corrigido (scripts/patch-baileys.js)
  });

  sock.ev.on("creds.update", () => sessao.saveCreds().catch((e) => console.error("Erro ao salvar login:", e.message)));

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      statusConexao = "aguardando_qr";
      try {
        ultimoQrDataUrl = await QRCode.toDataURL(qr);
        console.log("📱 Novo QR code gerado — abra a página inicial do serviço pra escanear.");
      } catch (erro) {
        console.error("Erro ao gerar imagem do QR code:", erro);
      }
    }

    if (connection === "close") {
      statusConexao = "caiu";
      const codigo = lastDisconnect?.error?.output?.statusCode;
      const saiu = codigo === DisconnectReason.loggedOut;
      ultimaQueda = { codigo: codigo ?? null, motivo: String(lastDisconnect?.error?.message || "").slice(0, 160), em: Date.now() };
      console.log(`Conexão caiu (código ${codigo}).${saiu ? " O aparelho foi desconectado: vou pedir QR code de novo." : " Reconectando..."}`);
      if (saiu) {
        await sessao.apagarTudo();
        sessao = null;
      } else {
        await sessao.gravar().catch(() => {});
      }
      setTimeout(() => iniciar().catch((e) => console.error("Erro ao reconectar:", e)), saiu ? 3000 : 2000);
    } else if (connection === "open") {
      statusConexao = "conectado";
      ultimoQrDataUrl = null;
      console.log("✅ Conectado ao WhatsApp!");
    }
  });

  // Agenda de contatos: quando vem o par "número oculto" + número verdadeiro, guardamos.
  const guardarContatos = (lista) => {
    try {
      for (const c of lista || []) {
        const ids = [c.id, c.lid, c.jid].filter(Boolean).map((x) => jidNormalizedUser(x));
        const lid = ids.find((x) => /@lid$/.test(x));
        const pn = ids.find((x) => /@s\.whatsapp\.net$/.test(x));
        if (lid && pn) lembrarTelefone(lid, { key: { senderPn: pn } });
      }
    } catch (e) {
      console.error("Erro ao ler contatos:", e.message);
    }
  };
  sock.ev.on("contacts.upsert", guardarContatos);
  sock.ev.on("contacts.update", guardarContatos);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const m of messages) {
      try {
        await tratarMensagem(m, type);
      } catch (erro) {
        console.error("Erro ao tratar mensagem:", erro);
      }
    }
  });
}

// ---------- Servidor HTTP ----------
const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  if (statusConexao === "conectado") {
    const pend = memoria ? Object.keys(memoria.dados.pendencias).length : 0;
    res.send(`
      <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
      <body style="font-family:sans-serif;text-align:center;padding:60px 16px">
        <h1>${ATENDENTE_LIGADO ? "✅ Atendente Keller IA ligado" : "⏸️ Atendente de IA desligado (WhatsApp conectado)"}</h1>
        <p>${atendente ? "Respondendo clientes sozinho." : "IA desligada: falta a GROQ_API_KEY no Render."}</p>
        <p>Perguntas esperando o Keller: <b>${pend}</b></p>
        <p style="color:#666">Mande <b>#ajuda</b> na sua conversa com você mesmo no WhatsApp pra ver os comandos.</p>
      </body></html>
    `);
  } else if (ultimoQrDataUrl) {
    res.send(`
      <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
      <body style="font-family:sans-serif;text-align:center;padding:40px 16px">
        <h1>📱 Escaneie pra conectar seu WhatsApp</h1>
        <p>No celular: WhatsApp → Configurações → Aparelhos conectados → Conectar um aparelho</p>
        <img src="${ultimoQrDataUrl}" style="width:300px;height:300px;max-width:100%" />
        <p style="color:#888">A página atualiza sozinha a cada 5 segundos.</p>
        <script>setTimeout(() => location.reload(), 5000);</script>
      </body></html>
    `);
  } else {
    res.send(`
      <html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;text-align:center;padding:60px">
        <h1>⏳ Conectando...</h1>
        <p>Atualiza a página em alguns segundos.</p>
        <script>setTimeout(() => location.reload(), 4000);</script>
      </body></html>
    `);
  }
});

app.get("/status", (req, res) => {
  res.json({
    status: statusConexao,
    atendente: !!atendente,
    ligado: memoria ? memoria.dados.ajustes.ativo : null,
    sessaoSalva: !!cofre,
    pendencias: memoria ? Object.keys(memoria.dados.pendencias).length : 0,
    ensinamentos: memoria ? memoria.dados.conhecimento.length : 0,
    ultimaQueda,
  });
});

// Página simples com os horários marcados (usada pelos agentes de agendamento).
// ---------- Time de agentes (Mecânico) ----------
// Protegido por uma chave do time; aqui fica só o "resumo" (hash) dela, nunca a chave.
const HASH_CHAVE_TIME = "c87535395d8de249f44684a823cdd50c68980073734a8cf26e6d36c7c7cff5c7";
function chaveDoTimeOk(req) {
  const chave = String(req.headers["x-time-key"] || "");
  if (!chave) return false;
  const hash = require("crypto").createHash("sha256").update(chave).digest("hex");
  return hash === HASH_CHAVE_TIME;
}
const STATUS_VALIDOS = ["novo", "em_andamento", "em_teste", "aguardando_cliente", "aprovado", "publicado", "escalado", "cancelado"];

app.get("/time/alteracoes", (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  const filtro = req.query.status ? String(req.query.status).split(",") : null;
  // Pedidos de documentos são só do Secretário de Documentos (?tipo=documentos);
  // sem esse parâmetro (Mecânico) eles não aparecem.
  const soDocumentos = req.query.tipo === "documentos";
  const lista = Object.entries(memoria.dados.alteracoes)
    .filter(([, a]) => !filtro || filtro.includes(a.status))
    .filter(([, a]) => (a.tipo === "documentos") === soDocumentos)
    .map(([id, a]) => ({ id, ...a, jid: undefined }))
    .sort((x, y) => x.criadoEm - y.criadoEm);
  res.json({ alteracoes: lista, whatsapp: statusConexao });
});

// Perguntas de clientes esperando o Keller (o Plantonista lê pra avisar com nome e pergunta).
app.get("/time/pendencias", (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  const lista = Object.entries(memoria.dados.pendencias)
    .map(([codigo, p]) => ({
      codigo,
      nome: p.nome || "",
      contato: numeroBonito(p.jid || ""),
      telefone: telefoneBonito(telefoneDe(p.jid || "")),
      pergunta: p.pergunta || "",
      criadaEm: p.criadaEm || null,
      tipo: p.aprovar ? "aprovar" : p.alteracaoId ? "time" : "pergunta",
    }))
    .sort((x, y) => (x.criadaEm || 0) - (y.criadaEm || 0));
  res.json({ pendencias: lista, whatsapp: statusConexao });
});

// Cadastro de clientes de sistema pelo time (o mesmo que o comando #cliente).
app.get("/time/clientes", (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  res.json({ clientes: memoria.dados.sistemas });
});
// Transcreve um áudio (ogg/opus) mandado pelo time — para entender áudios que o Keller encaminha.
app.post("/time/transcrever", express.raw({ type: "*/*", limit: "15mb" }), async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!atendente) return res.status(503).json({ erro: "IA desligada (falta GROQ_API_KEY)." });
  if (!req.body || !req.body.length) return res.status(400).json({ erro: "Mande o áudio no corpo." });
  try {
    res.json({ texto: await atendente.transcrever(req.body) });
  } catch (erro) {
    res.status(500).json({ erro: String(erro.message || erro).slice(0, 300) });
  }
});

app.post("/time/clientes", (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  const { numero, cliente, sistema, obs, remover, modo, tipo } = req.body || {};
  let n = String(numero || "").replace(/\D/g, "");
  if (n.length >= 10 && n.length <= 11) n = "55" + n;
  if (n.length < 12) return res.status(400).json({ erro: "Número inválido (use DDD + número)." });
  for (const x of Object.keys(memoria.dados.sistemas)) if (ultimos8(x) === ultimos8(n) && x !== n) delete memoria.dados.sistemas[x];
  if (remover) delete memoria.dados.sistemas[n];
  else {
    if (!cliente || !sistema) return res.status(400).json({ erro: "Informe cliente e sistema." });
    memoria.dados.sistemas[n] = {
      cliente: String(cliente),
      sistema: String(sistema),
      ...(obs ? { obs: String(obs) } : {}),
      ...(modo === "keller" ? { modo: "keller" } : {}),
      ...(tipo === "documentos" ? { tipo: "documentos" } : {}),
    };
  }
  memoria.salvar("sistemas");
  res.json({ ok: true, clientes: memoria.dados.sistemas });
});

// Conversa recente de um cliente "Keller aprova" (contexto para o time).
app.get("/time/conversas/:numero", (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  const n = String(req.params.numero || "").replace(/\D/g, "");
  if (n.length < 8) return res.status(400).json({ erro: "Número inválido." });
  const conversas = Object.entries(memoria.dados.conversas || {})
    .filter(([jid, c]) => ultimos8(digitos(jid)) === ultimos8(n) || ultimos8(c.numero || "") === ultimos8(n))
    .map(([, c]) => ({ nome: c.nome, numero: c.numero, linhas: c.linhas }));
  res.json({ conversas });
});

// Arquivo que um cliente de documentos mandou no WhatsApp (guardado por guardarArquivoDoCliente).
app.get("/time/arquivos/:id", async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!cofre) return res.status(503).json({ erro: "Sem cofre configurado." });
  const id = String(req.params.id || "");
  if (!/^ARQ-[A-Z0-9]+$/.test(id)) return res.status(400).json({ erro: "Id inválido." });
  try {
    const doc = await fsdb.getDoc(`config/arqTime_${id}`);
    if (!doc || !doc.dados) return res.status(404).json({ erro: "Arquivo não encontrado." });
    res.json({ id, ...cofre.decifrar(doc.dados), criadoEm: doc.criadoEm || null });
  } catch (erro) {
    res.status(500).json({ erro: "Falha ao ler o arquivo.", detalhe: erro.message });
  }
});

app.post("/time/alteracoes/:id", async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (!memoria) return res.status(503).json({ erro: "Motor ainda iniciando." });
  const id = req.params.id;
  const a = memoria.dados.alteracoes[id];
  if (!a) return res.status(404).json({ erro: "Pedido não encontrado." });
  const { status, linkTeste, nota, mensagemCliente, escalarKeller, mensagemKeller, respostaCliente } = req.body || {};
  // respostaCliente: só para clientes de documentos. Fica guardada e vai pro cliente no WhatsApp
  // SÓ quando o Keller responder OK (o texto aparece pra ele no pedido de aprovação).
  if (respostaCliente && (a.tipo !== "documentos" || (status || a.status) !== "em_teste" || !mensagemKeller))
    return res.status(400).json({ erro: "respostaCliente só vale para pedido de documentos, com status em_teste e mensagemKeller." });
  if (status && !STATUS_VALIDOS.includes(status)) return res.status(400).json({ erro: `Status inválido. Use: ${STATUS_VALIDOS.join(", ")}` });
  if (mensagemCliente && a.aprovador === "keller")
    return res.status(400).json({ erro: "Esse cliente é do modo 'Keller aprova': não mande mensagemCliente; use mensagemKeller." });
  if ((mensagemCliente || escalarKeller || mensagemKeller) && (statusConexao !== "conectado" || !sock))
    return res.status(503).json({ erro: "WhatsApp não está conectado agora; tente de novo depois." });

  const agora = Date.now();
  try {
    if (mensagemCliente) {
      await enviar(a.jid, { text: String(mensagemCliente) });
      atendente?.anotarFalaDoTime(a.jid, String(mensagemCliente));
      a.historico.push({ em: agora, de: "time→cliente", texto: String(mensagemCliente) });
    }
    if (escalarKeller) {
      await criarPendencia(a.jid, a.nome, `[Pedido ${id} — ${a.cliente} / ${a.sistema}] ${escalarKeller}`, id);
      a.historico.push({ em: agora, de: "time→keller", texto: String(escalarKeller) });
    }
    if (respostaCliente) a.respostaPendente = String(respostaCliente).slice(0, 3000);
    else if (mensagemKeller && (status || a.status) === "em_teste") delete a.respostaPendente;
    if (mensagemKeller) {
      // Teste pronto → vira pedido de aprovação (Keller responde OK). Senão, só um aviso.
      const comResposta = respostaCliente
        ? `${mensagemKeller}\n\n💬 *Resposta que vai para ${a.cliente} no WhatsApp:*\n"${a.respostaPendente}"`
        : String(mensagemKeller);
      if ((status || a.status) === "em_teste") await criarPendencia(a.jid, a.nome, comResposta, id, "aprovar");
      else await avisarKeller(String(mensagemKeller));
      a.historico.push({ em: agora, de: "time→keller", texto: String(mensagemKeller) });
    }
    if (nota) a.historico.push({ em: agora, de: "time", texto: String(nota) });
    if (linkTeste !== undefined) a.linkTeste = String(linkTeste);
    if (status) a.status = status;
    else if (escalarKeller) a.status = "escalado";
    a.historico = a.historico.slice(-40);
    a.atualizadoEm = agora;
    memoria.salvar("alteracoes");
    res.json({ ok: true, id, status: a.status });
  } catch (erro) {
    console.error("Erro ao atualizar pedido de alteração:", erro);
    res.status(500).json({ erro: "Falha ao atualizar o pedido.", detalhe: erro.message });
  }
});

app.get("/agenda", async (req, res) => {
  try {
    const numeroEmpresa = digitos(sock?.user?.id);
    const todos = await fsdb.listarColecao("agendamentos");
    const meus = todos
      .filter((a) => a.empresaNumero === numeroEmpresa)
      .sort((a, b) => `${a.data}${a.hora}`.localeCompare(`${b.data}${b.hora}`));
    const hoje = new Date().toISOString().slice(0, 10);
    const linhas = meus
      .map((a) => `<tr style="${a.data < hoje ? "opacity:.45" : ""}"><td>${a.data || "-"}</td><td>${a.hora || "-"}</td><td>${a.cliente || "-"}</td><td>${a.servico || "-"}</td><td><a href="https://wa.me/${a.clienteNumero}" target="_blank">abrir chat</a></td></tr>`)
      .join("");
    res.send(`<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{font-family:sans-serif;max-width:720px;margin:30px auto;padding:0 16px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #e3e3e3}</style></head>
      <body><a href="/">← voltar</a><h1>📅 Agenda</h1>
      ${meus.length ? `<table><tr><th>Data</th><th>Hora</th><th>Cliente</th><th>Serviço</th><th></th></tr>${linhas}</table>` : "<p>Nenhum horário marcado ainda.</p>"}
      </body></html>`);
  } catch (erro) {
    console.error("Erro ao carregar agenda:", erro);
    res.status(500).send("Não consegui carregar a agenda agora.");
  }
});

// O time manda uma mensagem pra um CLIENTE DE SISTEMA cadastrado (ex.: guia de instalação).
// Só pra números do cadastro #cliente, e só com a chave do time.
app.post("/time/enviar", async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (statusConexao !== "conectado" || !sock || !memoria) return res.status(503).json({ erro: "WhatsApp ainda não está conectado." });
  const { numero, mensagem } = req.body || {};
  const cadastrado = Object.keys(memoria.dados.sistemas || {}).find((n) => ultimos8(n) === ultimos8(numero));
  if (!cadastrado) return res.status(403).json({ erro: "Esse número não é cliente de sistema cadastrado." });
  if (!mensagem || String(mensagem).length > 3000) return res.status(400).json({ erro: "Mensagem vazia ou grande demais." });
  try {
    await enviar(paraJid(cadastrado), { text: String(mensagem) });
    res.json({ ok: true, para: cadastrado });
  } catch (erro) {
    res.status(500).json({ erro: "Falha ao enviar.", detalhe: erro.message });
  }
});

// Conectar o WhatsApp sem ler QR code: gera o código de 8 letras pra digitar no celular
// (WhatsApp > Aparelhos conectados > Conectar um aparelho > Conectar com número de telefone).
// Só pro número do próprio Keller, e só com a chave do time.
const NUMERO_PAREAR = (process.env.NUMERO_PAREAR || "5514988324456").replace(/\D/g, "");
app.post("/time/parear", async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  if (statusConexao === "conectado") return res.json({ ok: true, jaConectado: true });
  if (!sock || statusConexao !== "aguardando_qr") return res.status(503).json({ erro: "Motor ainda iniciando, tente em 30 segundos.", status: statusConexao });
  try {
    const codigo = await sock.requestPairingCode(NUMERO_PAREAR);
    res.json({ ok: true, codigo, numero: NUMERO_PAREAR });
  } catch (erro) {
    res.status(500).json({ erro: "Não consegui gerar o código.", detalhe: erro.message });
  }
});

// Reinício pelo time (Plantonista): quando a conexão trava em "caiu"/"iniciando",
// salva a sessão e encerra o processo; o Render sobe o serviço de novo sozinho.
app.post("/time/reiniciar", async (req, res) => {
  if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
  const forcar = String(req.query.forcar || "") === "1";
  if (statusConexao === "conectado" && !forcar) return res.json({ ok: false, jaConectado: true, status: statusConexao });
  console.log(`🔁 Reinício pedido pelo time (status: ${statusConexao}).`);
  res.json({ ok: true, reiniciando: true, statusAntes: statusConexao });
  setTimeout(async () => {
    try {
      await sessao?.gravar();
    } catch {}
    process.exit(1);
  }, 1500);
});

// Ponto Eletrônico: comprovante de cada batida no WhatsApp do colaborador e do gestor.
registrarPonto(app, { enviar, paraJid, estaConectado: () => statusConexao === "conectado" && !!sock, memoria: () => memoria });

// Quadro de Tarefas: avisa no WhatsApp quem ficou responsável por uma tarefa nova e manda os lembretes na hora marcada.
app.use("/tarefas", express.text({ type: "text/plain", limit: "20kb" }));
registrarTarefas(app, { enviar, paraJid, estaConectado: () => statusConexao === "conectado" && !!sock, memoria: () => memoria });

// Vigia de Sistemas: confere os sites a cada 5 min e avisa o Keller se algum cair ou voltar.
// DESLIGADO a pedido do Keller (13/11/2026). Pra religar, troque para true.
const VIGIA_LIGADO = false;
const vigia = VIGIA_LIGADO ? iniciarVigia({ memoria: () => memoria, avisarKeller, notificarCelular, estaConectado: () => statusConexao === "conectado" && !!sock }) : null;
if (vigia) registrarVigia(app, vigia);

// DuaPi.NFe: emissão de nota fiscal direto na Sefaz (app em apps/nfe do site).
const nfe = registrarNfe(app, { cofre: () => cofre, enviar, paraJid, estaConectado: () => statusConexao === "conectado" && !!sock, avisarKeller });

// Caixa Livre: Pix automático pelo Mercado Pago do mercado (app em apps/caixa-livre do site).
registrarCaixa(app, {
  cofre: () => cofre,
  ia: () => groq, // câmera de conferência (visão) usa a mesma GROQ_API_KEY do atendente
  whatsapp: {
    conectado: () => statusConexao === "conectado" && !!sock,
    // Acha o número certo no WhatsApp (resolve o 9º dígito de celulares antigos)
    resolver: async (numero) => {
      const r = await sock.onWhatsApp(numero + "@s.whatsapp.net").catch(() => null);
      return r?.[0]?.exists ? r[0].jid : null;
    },
    enviar: async (jid, conteudo) => {
      await enviar(jid, conteudo);
      try { pausar(jid, 24 * 60 * 60 * 1000); } catch (_) {} // cliente do mercado: o atendente da Keller IA não responde essa conversa
    },
  },
});

// Prospecção automática: a busca diária manda os leads quentes; o motor manda no WhatsApp com fila e limite.
const envioProspeccao = criarEnvioProspeccao({
  memoria: () => memoria,
  enviar,
  sock: () => sock,
  paraJid,
  estaConectado: () => statusConexao === "conectado" && !!sock,
  avisarKeller,
  notificarCelular,
  telefoneBonito,
  proibido: (numero) => {
    if (numeroDoCliente(paraJid(numero), null)) return "é cliente de sistema cadastrado";
    if (estaIgnorado(paraJid(numero), null)) return "número está na lista de ignorados";
    if ([...meusJids()].some((j) => ultimos8(digitos(j)) === ultimos8(numero))) return "é o próprio número do Keller";
    return null;
  },
});
registrarProspeccao(app, envioProspeccao, chaveDoTimeOk);

// Segundo WhatsApp, só para a prospecção da Duo Studio BK (cliente da Keller IA), no número dela.
// Conectar: /contas/duo/conectar?t=<token> (o token fica com o Keller; aqui só o sha256).
const contaDuo = criarContaExtra({
  nome: "duo",
  rotulo: "Duo Studio BK",
  numero: "5514996596289",
  tokenHash: "e5b9d520b0b534dbaee36bca327b30b67490c940ce14b55121467b1198676aa2",
  cofre,
  avisarKeller: (t) => avisarKeller(t),
  numeroKeller: NUMERO_PAREAR,
  limite: 30,
  linhaSaida: "Se não fizer sentido para vocês, é só avisar que não mandamos mais.",
});
contaDuo.registrar(app, chaveDoTimeOk);

// O Painel de Leads chama este endpoint pra mandar mensagem automaticamente.
app.post("/enviar", async (req, res) => {
  if (API_KEY && req.headers["x-api-key"] !== API_KEY) return res.status(401).json({ erro: "Chave de API inválida." });
  if (statusConexao !== "conectado" || !sock) return res.status(503).json({ erro: "WhatsApp ainda não está conectado." });
  const { numero, mensagem } = req.body || {};
  if (!numero || !mensagem) return res.status(400).json({ erro: "Informe 'numero' e 'mensagem'." });
  try {
    await enviar(paraJid(numero), { text: mensagem });
    res.json({ sucesso: true });
  } catch (erro) {
    console.error("Erro ao enviar mensagem via /enviar:", erro);
    res.status(500).json({ erro: "Falha ao enviar mensagem.", detalhe: erro.message });
  }
});

// Manda mensagem pros leads novos do Painel, com limite diário.
app.post("/auto-enviar", async (req, res) => {
  if (API_KEY && req.headers["x-api-key"] !== API_KEY) return res.status(401).json({ erro: "Chave de API inválida." });
  if (statusConexao !== "conectado" || !sock) return res.status(503).json({ erro: "WhatsApp ainda não está conectado." });
  try {
    const hoje = hojeData();
    const contador = await fsdb.getDoc("config/envioAutomatico");
    let enviadosHoje = contador && contador.data === hoje ? contador.enviadosHoje || 0 : 0;
    if (enviadosHoje >= LIMITE_ENVIOS_POR_DIA) {
      return res.json({ enviados: 0, motivo: "Limite diário já atingido", enviadosHoje, limite: LIMITE_ENVIOS_POR_DIA });
    }
    const empresaConfig = (await fsdb.getDoc("config/empresa")) || {};
    const leads = await fsdb.listarColecao("leads");
    const elegiveis = leads.filter((l) => (l.status || "Novo") === "Novo" && l.whatsapp);
    const quantos = Math.min(ENVIOS_POR_EXECUCAO, LIMITE_ENVIOS_POR_DIA - enviadosHoje, elegiveis.length);
    const feitos = [];
    for (let i = 0; i < quantos; i++) {
      const lead = elegiveis[i];
      try {
        await enviar(paraJid(lead.whatsapp), { text: mensagemPadrao(lead, empresaConfig) });
        await fsdb.setCampos(`leads/${lead.id}`, { status: "Contatado" });
        enviadosHoje++;
        feitos.push(lead.empresa || lead.id);
        await fsdb.setCampos("config/envioAutomatico", { data: hoje, enviadosHoje });
        if (i < quantos - 1) await espera(8000);
      } catch (erro) {
        console.error(`Erro ao enviar automático pro lead ${lead.id}:`, erro);
      }
    }
    res.json({ enviados: feitos.length, para: feitos, enviadosHoje, limite: LIMITE_ENVIOS_POR_DIA });
  } catch (erro) {
    console.error("Erro no envio automático:", erro);
    res.status(500).json({ erro: "Falha no envio automático.", detalhe: erro.message });
  }
});

// ---------- Partida ----------
async function principal() {
  memoria = await carregarMemoria(cofre);
  // Keller pediu (28/12/2026) pra tirar a prospecção do ar. Vale uma vez só: "#prospeccao ligar" religa normalmente.
  const prospeccao = memoria.dados.prospeccao;
  if (prospeccao?.fila && prospeccao.pausaAplicada !== "2026-12-28") {
    prospeccao.ligado = false;
    prospeccao.pausaAplicada = "2026-12-28";
    memoria.salvar("prospeccao");
  }
  const empresa = carregarEmpresa();
  if (groq && empresa) atendente = criarAtendente({ groq, empresa, memoria, cofre, fsdb });
  app.listen(PORT, () => console.log(`Servidor HTTP ouvindo na porta ${PORT}`));
  await iniciar();
  retomarConversasSilenciosas(); // mensagens de cliente que chegaram antes de um reinício e não foram analisadas
  setInterval(() => envioProspeccao.passo().catch((e) => console.error("Erro no envio de prospecção:", e)), 30 * 1000);
  contaDuo.iniciarSeTiverLogin().catch((e) => console.error("Erro ao ligar a conta da Duo:", e));
  setInterval(() => contaDuo.passo().catch((e) => console.error("Erro no envio de prospecção da Duo:", e)), 30 * 1000);

  // Mantém o serviço acordado no plano grátis do Render.
  const urlPublica = process.env.RENDER_EXTERNAL_URL;
  if (urlPublica) {
    setInterval(() => fetch(`${urlPublica}/status`).catch(() => {}), 10 * 60 * 1000);
    console.log(`⏰ Me chamando a cada 10 minutos em ${urlPublica} pra não dormir.`);
  }
}

async function desligar() {
  try {
    await sessao?.gravar();
  } catch {}
  process.exit(0);
}
if (require.main === module) {
  process.on("SIGTERM", desligar);
  process.on("SIGINT", desligar);
  principal().catch((err) => console.error("Erro ao iniciar:", err));
}

// Usado só pelos testes.
module.exports = {
  _teste: {
    preparar: (o) => {
      sock = o.sock;
      memoria = o.memoria;
      atendente = o.atendente;
      if (o.status) statusConexao = o.status;
    },
    tratarMensagem,
    filaCliente,
    envioProspeccao,
    contaDuo,
    app,
  },
};
