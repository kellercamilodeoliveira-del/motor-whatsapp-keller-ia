/**
 * Caixa Livre — Pix automático pelo Mercado Pago (app em apps/caixa-livre do site).
 *
 * - O gerente do mercado cola o Access Token da conta Mercado Pago DO MERCADO no app
 *   (Configurações › Pix automático). O motor confere o token no Mercado Pago, guarda
 *   CRIPTOGRAFADO (cofre) em config/caixa_<loja> e devolve ao totem só o código da loja
 *   e uma chave. O token nunca volta para o aparelho.
 * - Na compra, o totem pede um Pix com o valor: o motor cria a cobrança no Mercado Pago
 *   (QR dinâmico, vence em 30 min) e o totem consulta o status a cada poucos segundos.
 *   Quando o Mercado Pago responde "approved", a compra fecha sozinha.
 * - O dinheiro cai direto na conta Mercado Pago do mercado. O motor só repassa os pedidos.
 *
 * Comprovante no WhatsApp: o totem se registra (/caixa/registrar, sem Mercado Pago) e, no fim
 * da compra, o cliente digita o número dele. O motor monta o texto do comprovante (modelo fixo,
 * nada de texto livre) e manda pelo WhatsApp conectado no motor. Tem limite por loja, por número
 * e no total do dia, pra ninguém usar a rota pra mandar mensagem em massa.
 *
 * Câmera de conferência (IA): antes do pagamento, o totem manda até 3 fotos da área da sacola
 * e a lista do que passou no leitor (/caixa/conferir). O motor pergunta a um modelo de visão
 * (Groq, GROQ_MODELO_VISAO) se aparece algum produto que NÃO está na lista. As fotos não ficam
 * guardadas no motor: só passam para a IA e somem.
 */
const crypto = require("crypto");
const fsdbPadrao = require("./firestore");

const ORIGENS = ["https://kellercamilodeoliveira-del.github.io", "http://localhost:8765"];
const MP_BASE = "https://api.mercadopago.com";
const VALOR_MAX = 1000000; // R$ 10.000,00 em centavos
const CACHE_MS = 5 * 60 * 1000;
const MODELO_VISAO = process.env.GROQ_MODELO_VISAO || "qwen/qwen3.8-27b";
const FOTO_MAX = 900 * 1024; // cada foto em base64 (o totem manda JPEG de 640 px, ~60 KB)

const so = (v) => String(v ?? "").replace(/\D/g, "");
const txt = (v, max = 60) => String(v ?? "").replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const idOk = (v) => /^[a-z0-9]{8,24}$/.test(String(v || ""));
const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
const mesmaChave = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(String(b || "")); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Data no formato que o Mercado Pago pede (horário de Brasília)
function dataMP(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000-03:00`;
}

// Mensagens do Mercado Pago em português simples
function erroMP(status, corpo) {
  const msg = String(corpo?.message || corpo?.error || "").toLowerCase();
  if (status === 401 || msg.includes("invalid access token") || msg.includes("unauthorized")) return "O Mercado Pago recusou o Access Token. Confira se copiou o token de PRODUÇÃO inteiro.";
  if (status === 403) return "A conta Mercado Pago não tem permissão para cobrar por Pix. Confira se a conta tem uma chave Pix cadastrada.";
  if (msg.includes("key") && msg.includes("pix")) return "A conta Mercado Pago precisa ter uma chave Pix cadastrada.";
  if (status === 404) return "Pagamento não encontrado no Mercado Pago.";
  if (status === 429) return "Muitas consultas seguidas no Mercado Pago. Tente de novo em instantes.";
  return "Mercado Pago: " + (corpo?.message || "erro " + status);
}

const reais = (c) => "R$ " + (Math.round(c) / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
function dataHoraBR(ms) {
  return new Date(ms).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
// Celular brasileiro com DDD (10 ou 11 dígitos, com ou sem 55 na frente)
function celularBR(v) {
  let d = so(v);
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) d = d.slice(2);
  if (!/^[1-9]{2}9?\d{8}$/.test(d)) return null;
  return "55" + d;
}
// Texto do comprovante, sempre no mesmo modelo
function textoComprovante(nomeLoja, v) {
  const itens = (Array.isArray(v?.itens) ? v.itens : []).slice(0, 80);
  if (!itens.length) throw new Error("Comprovante sem produtos.");
  const linhas = itens.map((i) => {
    const total = parseInt(i?.t, 10);
    if (!(total >= 0 && total <= VALOR_MAX)) throw new Error("Valor de produto inválido.");
    const peso = Number(i?.p) > 0 ? Number(i.p).toFixed(3).replace(".", ",") + " kg " : (Math.max(1, Math.min(999, parseInt(i?.q, 10) || 1))) + "x ";
    return `${peso}${txt(i?.n, 40) || "Produto"} — ${reais(total)}`;
  });
  const total = parseInt(v?.total, 10);
  if (!(total >= 1 && total <= VALOR_MAX)) throw new Error("Total da compra inválido.");
  const quando = Number(v?.ts) > 0 && Math.abs(Date.now() - Number(v.ts)) < 3 * 86400000 ? Number(v.ts) : Date.now();
  const forma = v?.forma === "cartao" ? "Cartão" : "Pix";
  return [
    `🧾 *Comprovante de compra*`,
    `*${txt(nomeLoja, 60) || "Mercado"}* · Autoatendimento`,
    `Compra nº ${parseInt(v?.id, 10) || 0} · ${dataHoraBR(quando)}`,
    ``,
    ...linhas,
    ``,
    `*Total: ${reais(total)}*`,
    `Pagamento: ${forma}`,
    ``,
    `_Comprovante de compra, não é documento fiscal._`,
    `Obrigado e volte sempre! (mensagem automática, não precisa responder)`,
  ].join("\n");
}

// Relatório diário para o dono do mercado (modelo fixo)
function textoRelatorio(nomeLoja, r) {
  const dia = String(r?.dia || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw new Error("Dia do relatório inválido.");
  const num = (v, max = VALOR_MAX * 1000) => { const n = parseInt(v, 10); if (!(n >= 0 && n <= max)) throw new Error("Número inválido no relatório."); return n; };
  const total = num(r.total), compras = num(r.compras, 100000), pix = num(r.pix), cartao = num(r.cartao);
  const itens = (Array.isArray(r.itens) ? r.itens : []).slice(0, 10).map((i, k) => {
    const kg = i?.u === "kg";
    const q = Number(i?.q);
    if (!(q > 0 && q < 1e6)) throw new Error("Quantidade inválida no relatório.");
    const qt = kg ? q.toFixed(3).replace(".", ",") + " kg" : Math.round(q) + " un";
    return `${k + 1}. ${txt(i?.n, 40) || "Produto"} — ${qt} · ${reais(num(i?.t))}`;
  });
  const o = r.ocorr || {};
  const avisos = [
    [num(o.tirados ?? 0, 100000), "produto(s) tirado(s) ou compra(s) cancelada(s)"],
    [num(o.semCadastro ?? 0, 100000), "código(s) sem cadastro"],
    [num(o.fiscal ?? 0, 100000), "chamada(s) do fiscal"],
    [num(o.abandono ?? 0, 100000), "compra(s) abandonada(s)"],
  ].filter(([n]) => n > 0).map(([n, t]) => `• ${n} ${t}`);
  const [a, m, d] = dia.split("-");
  return [
    `📊 *Relatório do autoatendimento — ${d}/${m}/${a}*`,
    `*${txt(nomeLoja, 60) || "Mercado"}*`,
    ``,
    `Vendido: *${reais(total)}* em ${compras} compra(s)`,
    `Ticket médio: ${reais(compras ? Math.round(total / compras) : 0)}`,
    `Pix: ${reais(pix)} · Cartão: ${reais(cartao)}`,
    ...(itens.length ? [``, `🏆 *Mais vendidos do dia*`, ...itens] : []),
    ...(avisos.length ? [``, `⚠️ *Atenção*`, ...avisos] : []),
    ``,
    `_Caixa Livre · relatório automático_`,
  ].join("\n");
}

// ---------- Conferência por IA ----------
function promptConferencia(itens) {
  const lista = itens.length ? itens.map((i) => `- ${i.qtd}x ${i.nome}`).join("\n") : "(nenhum produto passou no leitor)";
  return [
    "Você confere um caixa de autoatendimento de supermercado no Brasil.",
    "As fotos mostram a área da sacola/embalagem, vista de cima, no fim da compra e nos momentos em que algo foi para a sacola.",
    "Lista do que o cliente passou no leitor de código de barras:",
    lista,
    "",
    "Diga se aparece nas fotos algum PRODUTO DO MERCADO que claramente não corresponde a nenhum item da lista.",
    "Regras: compare pelo tipo de produto (ex.: 'refrigerante 2L' bate com 'COCA COLA 2L'); nomes da lista podem estar abreviados.",
    "Não conte: sacolas, mãos, braços, bolsa, carteira, celular, chaves, roupas, carrinho, cesta, objetos pessoais, o próprio caixa.",
    "Produto escondido, borrado ou que você não consegue identificar NÃO conta como fora da lista.",
    "Na dúvida, considere conferido. Só aponte o que estiver bem visível.",
    'Responda SOMENTE com JSON, sem mais nada: {"conferido": true ou false, "fora_da_lista": ["descrição curta de cada produto fora da lista"], "confianca": "alta" ou "media" ou "baixa", "obs": "frase curta"}',
  ].join("\n");
}
function lerRespostaIA(texto) {
  const t = String(texto || "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch (_) { return null; }
  const fora = (Array.isArray(j.fora_da_lista) ? j.fora_da_lista : []).map((x) => txt(x, 60)).filter(Boolean).slice(0, 5);
  const confianca = ["alta", "media", "baixa"].includes(j.confianca) ? j.confianca : "baixa";
  // Só vale como "fora da lista" se a IA apontou o produto e não está em dúvida
  const conferido = !(j.conferido === false && fora.length && confianca !== "baixa");
  return { conferido, fora: conferido ? [] : fora, confianca, obs: txt(j.obs, 120) };
}

function registrarCaixa(app, { cofre, db = fsdbPadrao, fetchMP = (...a) => fetch(...a), whatsapp = null, ia = () => null }) {
  const cache = new Map(); // loja -> { l, t }
  const limites = new Map(); // chave -> { n, desde }

  function dentroDoLimite(chave, max, janelaMs) {
    const agora = Date.now();
    const t = limites.get(chave) || { n: 0, desde: agora };
    if (agora - t.desde > janelaMs) { t.n = 0; t.desde = agora; }
    t.n++;
    limites.set(chave, t);
    if (limites.size > 5000) limites.clear();
    return t.n <= max;
  }

  async function mp(token, metodo, caminho, corpo) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (metodo === "POST") headers["X-Idempotency-Key"] = crypto.randomUUID();
    let resp;
    try {
      resp = await fetchMP(MP_BASE + caminho, { method: metodo, headers, body: corpo ? JSON.stringify(corpo) : undefined, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw new Error("Não foi possível falar com o Mercado Pago agora. Tente de novo.");
    }
    let dados = null;
    try { dados = await resp.json(); } catch (_) { dados = null; }
    if (!resp.ok) throw new Error(erroMP(resp.status, dados));
    return dados || {};
  }

  const caminhoLoja = (id) => "config/caixa_" + id;
  async function lerLoja(id) {
    if (!idOk(id)) return null;
    const c = cache.get(id);
    if (c && Date.now() - c.t < CACHE_MS) return c.l;
    const doc = await db.getDoc(caminhoLoja(id));
    const l = doc?.d ? cofre().decifrar(doc.d) : null;
    if (l) cache.set(id, { l, t: Date.now() });
    return l;
  }
  async function salvarLoja(l) {
    await db.setCampos(caminhoLoja(l.id), { d: cofre().cifrar(l) });
    cache.set(l.id, { l, t: Date.now() });
  }

  // ---------- CORS ----------
  app.use("/caixa", (req, res, next) => {
    const origem = req.headers.origin;
    if (ORIGENS.includes(origem)) {
      res.set("Access-Control-Allow-Origin", origem);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    if (!cofre()) return res.status(503).json({ erro: "Motor sem chave de segurança configurada." });
    next();
  });
  const ipDe = (req) => String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  const rota = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      const m = String(e?.message || e);
      console.error("Caixa Livre:", m);
      if (!res.headersSent) res.status(400).json({ erro: m.slice(0, 300) });
    }
  };
  async function autenticar(req, res, next) {
    try {
      const { loja, chave } = req.body || {};
      const l = await lerLoja(String(loja || ""));
      if (!l || !mesmaChave(String(chave || ""), l.chaveHash)) return res.status(401).json({ erro: "Este caixa não está conectado ao Pix automático. Conecte de novo em Configurações.", desconectar: true });
      req.loja = l;
      next();
    } catch (e) {
      res.status(503).json({ erro: "Motor ocupado. Tente de novo." });
    }
  }

  app.get("/caixa/saude", (req, res) => res.json({ ok: true }));

  // Conecta (ou troca) a conta Mercado Pago do mercado
  app.post("/caixa/conectar", rota(async (req, res) => {
    if (!dentroDoLimite("conectar:" + ipDe(req), 10, 15 * 60 * 1000)) return res.status(429).json({ erro: "Muitas tentativas. Espere 15 minutos." });
    const token = String(req.body?.token || "").trim();
    if (!/^(APP_USR|TEST)-[A-Za-z0-9-]{20,}$/.test(token)) throw new Error("Esse não parece um Access Token do Mercado Pago (começa com APP_USR-).");
    const eu = await mp(token, "GET", "/users/me");
    let l = null;
    const { loja, chave } = req.body || {};
    if (loja && chave) { const atual = await lerLoja(String(loja)); if (atual && mesmaChave(String(chave), atual.chaveHash)) l = atual; }
    const chaveNova = crypto.randomBytes(24).toString("base64url");
    l = Object.assign(l || { id: crypto.randomBytes(8).toString("hex"), criado: Date.now() }, {
      nome: txt(req.body?.nome, 60) || "Mercado",
      token,
      conta: txt(eu.nickname || eu.first_name || "", 60),
      contaId: String(eu.id || ""),
      teste: token.startsWith("TEST-") || !!eu.test_data?.test_user,
      chaveHash: sha(chaveNova),
      atualizado: Date.now(),
    });
    await salvarLoja(l);
    res.json({ loja: l.id, chave: chaveNova, conta: l.conta, teste: l.teste });
  }));

  // Registra o totem sem Mercado Pago (usado pelo comprovante no WhatsApp).
  // Se já tem loja e chave válidas, só atualiza o nome e devolve as mesmas.
  app.post("/caixa/registrar", rota(async (req, res) => {
    const { loja, chave } = req.body || {};
    const nome = txt(req.body?.nome, 60) || "Mercado";
    if (loja && chave) {
      const atual = await lerLoja(String(loja));
      if (atual && mesmaChave(String(chave), atual.chaveHash)) {
        if (atual.nome !== nome) { atual.nome = nome; atual.atualizado = Date.now(); await salvarLoja(atual); }
        return res.json({ loja: atual.id, chave: String(chave), mp: !!atual.token });
      }
    }
    if (!dentroDoLimite("registrar:" + ipDe(req), 5, 24 * 60 * 60 * 1000)) return res.status(429).json({ erro: "Muitos caixas registrados deste lugar hoje. Tente amanhã." });
    const chaveNova = crypto.randomBytes(24).toString("base64url");
    const l = { id: crypto.randomBytes(8).toString("hex"), criado: Date.now(), atualizado: Date.now(), nome, chaveHash: sha(chaveNova) };
    await salvarLoja(l);
    res.json({ loja: l.id, chave: chaveNova, mp: false });
  }));

  // Desconecta só o Mercado Pago (o registro do caixa continua, pro comprovante no WhatsApp).
  // Com { tudo: true } apaga o registro inteiro.
  app.post("/caixa/desconectar", autenticar, rota(async (req, res) => {
    if (req.body?.tudo) {
      await db.apagarDoc(caminhoLoja(req.loja.id));
      cache.delete(req.loja.id);
    } else {
      const l = req.loja;
      delete l.token; delete l.conta; delete l.contaId; delete l.teste;
      l.atualizado = Date.now();
      await salvarLoja(l);
    }
    res.json({ ok: true });
  }));

  // Manda o relatório do dia no WhatsApp do dono
  app.post("/caixa/relatorio", autenticar, rota(async (req, res) => {
    const l = req.loja;
    if (!whatsapp || !whatsapp.conectado()) return res.status(503).json({ erro: "O WhatsApp do motor está desligado agora. O relatório vai de novo mais tarde." });
    const numero = celularBR(req.body?.telefone);
    if (!numero) throw new Error("Número do dono inválido. Confira o DDD e o número em Configurações.");
    const texto = textoRelatorio(l.nome, req.body?.relatorio);
    if (!dentroDoLimite("rel-loja:" + l.id, 6, 24 * 60 * 60 * 1000) || !dentroDoLimite("rel-num:" + numero, 6, 24 * 60 * 60 * 1000)) return res.status(429).json({ erro: "Limite de relatórios de hoje atingido." });
    const jid = await whatsapp.resolver(numero);
    if (!jid) throw new Error("Esse número do dono não tem WhatsApp.");
    await whatsapp.enviar(jid, { text: texto });
    res.json({ ok: true });
  }));

  // Manda o comprovante da compra no WhatsApp do cliente
  app.get("/caixa/whatsapp", (req, res) => res.json({ ligado: !!whatsapp && whatsapp.conectado() }));
  app.post("/caixa/comprovante", autenticar, rota(async (req, res) => {
    const l = req.loja;
    if (!whatsapp || !whatsapp.conectado()) return res.status(503).json({ erro: "O envio pelo WhatsApp está desligado agora. Imprima ou leia o QR Code do comprovante." });
    const numero = celularBR(req.body?.telefone);
    if (!numero) throw new Error("Número inválido. Digite o DDD e o número do celular.");
    const texto = textoComprovante(l.nome, req.body?.venda);
    if (!dentroDoLimite("compr-num:" + numero, 3, 30 * 60 * 1000)) return res.status(429).json({ erro: "Já mandamos comprovantes para esse número agora há pouco. Tente de novo mais tarde." });
    if (!dentroDoLimite("compr-loja-h:" + l.id, 60, 60 * 60 * 1000) || !dentroDoLimite("compr-loja-d:" + l.id, 400, 24 * 60 * 60 * 1000)) return res.status(429).json({ erro: "Limite de comprovantes no WhatsApp atingido. Imprima o comprovante." });
    if (!dentroDoLimite("compr-total", 1500, 24 * 60 * 60 * 1000)) return res.status(429).json({ erro: "Limite de comprovantes no WhatsApp atingido hoje. Imprima o comprovante." });
    const jid = await whatsapp.resolver(numero);
    if (!jid) throw new Error("Esse número não tem WhatsApp. Confira o DDD e o número.");
    await whatsapp.enviar(jid, { text: texto });
    res.json({ ok: true });
  }));

  // Cria a cobrança Pix (QR dinâmico) no valor da compra
  app.post("/caixa/pix", autenticar, rota(async (req, res) => {
    const l = req.loja;
    if (!l.token) return res.status(409).json({ erro: "O Pix automático não está conectado neste caixa. Conecte em Configurações." });
    if (!dentroDoLimite("pix:" + l.id, 40, 60 * 1000)) return res.status(429).json({ erro: "Muitas cobranças seguidas. Espere um minuto." });
    const valor = parseInt(req.body?.valor, 10);
    if (!(valor >= 1 && valor <= VALOR_MAX)) throw new Error("Valor da compra inválido.");
    const ref = txt(req.body?.ref, 60).replace(/[^A-Za-z0-9_-]/g, "") || "caixa";
    const p = await mp(l.token, "POST", "/v1/payments", {
      transaction_amount: Math.round(valor) / 100,
      description: txt(req.body?.descricao, 120) || `Compra no ${l.nome}`,
      payment_method_id: "pix",
      external_reference: `caixalivre_${l.id}_${ref}`,
      date_of_expiration: dataMP(new Date(Date.now() + 30 * 60 * 1000)),
      payer: { email: `totem.${l.id}@kellercamilodeoliveira-del.github.io` },
    });
    const td = p.point_of_interaction?.transaction_data || {};
    if (!td.qr_code) throw new Error("O Mercado Pago não devolveu o QR Code do Pix. Confira se a conta tem chave Pix cadastrada.");
    res.json({ id: String(p.id), status: p.status, qr: td.qr_code, expira: p.date_of_expiration || null });
  }));

  // Consulta se o Pix já foi pago
  app.post("/caixa/pix/status", autenticar, rota(async (req, res) => {
    const id = so(req.body?.id);
    if (!id) throw new Error("Pagamento sem número.");
    if (!req.loja.token) return res.status(409).json({ erro: "O Pix automático não está conectado neste caixa." });
    if (!dentroDoLimite("status:" + req.loja.id, 400, 60 * 1000)) return res.status(429).json({ erro: "Muitas consultas. Espere um instante." });
    const p = await mp(req.loja.token, "GET", "/v1/payments/" + id);
    if (!String(p.external_reference || "").startsWith(`caixalivre_${req.loja.id}_`)) throw new Error("Este pagamento não é deste caixa.");
    res.json({ id, status: p.status, detalhe: p.status_detail || "", aprovado: p.status === "approved", valor: Math.round(Number(p.transaction_amount || 0) * 100) });
  }));

  // Câmera de conferência: a IA olha as fotos da sacola e compara com o que passou no leitor.
  // Chega como text/plain (JSON dentro) pra aceitar as fotos sem mexer no limite geral do motor.
  app.post("/caixa/conferir", require("express").text({ type: "text/plain", limit: "3mb" }), rota(async (req, res) => {
    let b;
    try { b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}; } catch (_) { throw new Error("Pedido inválido."); }
    const l = await lerLoja(String(b.loja || ""));
    if (!l || !mesmaChave(String(b.chave || ""), l.chaveHash)) return res.status(401).json({ erro: "Este caixa não está registrado no motor. Abra Configurações e conecte de novo.", desconectar: true });
    const g = ia();
    if (!g) return res.status(503).json({ erro: "A conferência por IA está desligada no motor." });
    if (!dentroDoLimite("conferir-h:" + l.id, 60, 60 * 60 * 1000) || !dentroDoLimite("conferir-d:" + l.id, 600, 24 * 60 * 60 * 1000)) return res.status(429).json({ erro: "Limite de conferências por IA atingido. A compra segue sem a conferência." });
    const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 150).map((i) => ({ nome: txt(i?.nome, 60), qtd: Math.max(1, Math.min(999, parseInt(i?.qtd, 10) || 1)) })).filter((i) => i.nome);
    const fotos = (Array.isArray(b.fotos) ? b.fotos : []).filter((f) => typeof f === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(f) && f.length <= FOTO_MAX).slice(0, 3);
    if (!fotos.length) throw new Error("Nenhuma foto válida para conferir.");
    const conteudo = [{ type: "text", text: promptConferencia(itens) }, ...fotos.map((url) => ({ type: "image_url", image_url: { url } }))];
    const pedir = (extra) => g.chat.completions.create({ model: MODELO_VISAO, temperature: 0, max_tokens: 1200, messages: [{ role: "user", content: conteudo }], ...extra });
    let r;
    try { r = await pedir({ reasoning_effort: "none" }); } catch (e) {
      if (/reasoning/i.test(String(e?.message || ""))) r = await pedir({}); else throw new Error("A IA não respondeu agora. A compra segue sem a conferência.");
    }
    const resp = lerRespostaIA(r?.choices?.[0]?.message?.content);
    if (!resp) return res.json({ conferido: true, fora: [], confianca: "baixa", obs: "A IA não deu uma resposta clara.", semResposta: true });
    res.json(resp);
  }));

  // Cancela uma cobrança que o cliente desistiu de pagar
  app.post("/caixa/pix/cancelar", autenticar, rota(async (req, res) => {
    const id = so(req.body?.id);
    if (!id) throw new Error("Pagamento sem número.");
    if (!req.loja.token) return res.status(409).json({ erro: "O Pix automático não está conectado neste caixa." });
    const p = await mp(req.loja.token, "GET", "/v1/payments/" + id);
    if (!String(p.external_reference || "").startsWith(`caixalivre_${req.loja.id}_`)) throw new Error("Este pagamento não é deste caixa.");
    if (p.status === "approved") return res.json({ id, status: "approved", aprovado: true });
    if (p.status === "pending") await mp(req.loja.token, "PUT", "/v1/payments/" + id, { status: "cancelled" }).catch(() => {});
    res.json({ id, status: "cancelled", aprovado: false });
  }));
}

module.exports = { registrarCaixa, _teste: { dataMP, erroMP, celularBR, textoComprovante, textoRelatorio, promptConferencia, lerRespostaIA } };
