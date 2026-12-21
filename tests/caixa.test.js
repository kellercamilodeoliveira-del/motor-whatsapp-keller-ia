// Testes do Pix automático do Caixa Livre (Mercado Pago simulado). Rodar: node --test --test-force-exit tests/*.test.js
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const crypto = require("crypto");
const { registrarCaixa, _teste: C } = require("../caixa");

// cofre simples (o real usa AES-GCM); aqui só precisa ida e volta
const cofre = { cifrar: (o) => Buffer.from(JSON.stringify(o)).toString("base64"), decifrar: (b) => JSON.parse(Buffer.from(b, "base64").toString()) };
const banco = new Map();
const db = {
  async getDoc(c) { return banco.has(c) ? { d: banco.get(c) } : null; },
  async setCampos(c, campos) { banco.set(c, campos.d); },
  async apagarDoc(c) { banco.delete(c); },
};

// Mercado Pago de mentira
const TOKEN = "APP_USR-1234567890123456-121612-abcdefabcdefabcdefabcdefabcdef-123456";
const pagamentos = new Map();
const chamadas = [];
async function fetchMP(url, op) {
  chamadas.push({ url, op });
  const caminho = url.replace("https://api.mercadopago.com", "");
  const resp = (status, corpo) => ({ ok: status < 400, status, json: async () => corpo });
  if (op.headers.Authorization !== "Bearer " + TOKEN) return resp(401, { message: "invalid access token" });
  if (caminho === "/users/me") return resp(200, { id: 99, nickname: "MERCADOTESTE" });
  if (caminho === "/v1/payments" && op.method === "POST") {
    assert.ok(op.headers["X-Idempotency-Key"], "precisa da chave de idempotência");
    const b = JSON.parse(op.body);
    const id = String(1000 + pagamentos.size);
    pagamentos.set(id, { id, status: "pending", transaction_amount: b.transaction_amount, external_reference: b.external_reference, body: b });
    return resp(201, { id: Number(id), status: "pending", date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "00020126PIXCOPIAECOLA" + id, qr_code_base64: "x" } } });
  }
  const m = caminho.match(/^\/v1\/payments\/(\d+)$/);
  if (m) {
    const p = pagamentos.get(m[1]);
    if (!p) return resp(404, { message: "not found" });
    if (op.method === "PUT") { p.status = JSON.parse(op.body).status; }
    return resp(200, p);
  }
  return resp(404, {});
}

// WhatsApp de mentira
const enviados = [];
let zapLigado = true;
const whatsapp = {
  conectado: () => zapLigado,
  resolver: async (n) => (n.endsWith("00000000") ? null : n + "@s.whatsapp.net"),
  enviar: async (jid, c) => { enviados.push({ jid, c }); },
};

let base, servidor;
test.before(async () => {
  const app = express();
  app.use(express.json());
  registrarCaixa(app, { cofre: () => cofre, db, fetchMP, whatsapp });
  await new Promise((ok) => { servidor = app.listen(0, ok); });
  base = "http://127.0.0.1:" + servidor.address().port;
});
test.after(() => servidor.close());
const post = async (rota, corpo, origem) => {
  const r = await fetch(base + rota, { method: "POST", headers: { "Content-Type": "application/json", ...(origem ? { Origin: origem } : {}) }, body: JSON.stringify(corpo) });
  return { status: r.status, cors: r.headers.get("access-control-allow-origin"), j: await r.json() };
};

let loja, chave;
test("recusa token com formato errado e token que o Mercado Pago não aceita", async () => {
  assert.strictEqual((await post("/caixa/conectar", { token: "abc" })).status, 400);
  const r = await post("/caixa/conectar", { token: "APP_USR-0000000000000000-000000-000000000000000000000000000000-000" });
  assert.strictEqual(r.status, 400);
  assert.match(r.j.erro, /Access Token/);
});

test("conecta a conta e não devolve o token", async () => {
  const r = await post("/caixa/conectar", { token: TOKEN, nome: "Mercado do Zé" }, "https://kellercamilodeoliveira-del.github.io");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cors, "https://kellercamilodeoliveira-del.github.io");
  assert.strictEqual(r.j.conta, "MERCADOTESTE");
  assert.ok(r.j.loja && r.j.chave);
  assert.ok(!JSON.stringify(r.j).includes(TOKEN));
  loja = r.j.loja; chave = r.j.chave;
  const salvo = cofre.decifrar(banco.get("config/caixa_" + loja));
  assert.strictEqual(salvo.token, TOKEN);
  assert.ok(!JSON.stringify(salvo).includes(chave), "a chave do totem fica só como hash");
});

test("site de fora não ganha CORS", async () => {
  const r = await post("/caixa/pix", { loja, chave, valor: 100 }, "https://site-estranho.com");
  assert.strictEqual(r.cors, null);
});

test("chave errada é recusada", async () => {
  const r = await post("/caixa/pix", { loja, chave: "errada", valor: 1000 });
  assert.strictEqual(r.status, 401);
  assert.ok(r.j.desconectar);
});

test("cria o Pix, fica pendente e aprova quando o Mercado Pago aprovar", async () => {
  const r = await post("/caixa/pix", { loja, chave, valor: 6877, ref: "CL12", descricao: "Compra 12" });
  assert.strictEqual(r.status, 200);
  assert.match(r.j.qr, /^00020126/);
  const p = pagamentos.get(r.j.id);
  assert.strictEqual(p.body.transaction_amount, 68.77);
  assert.strictEqual(p.body.payment_method_id, "pix");
  assert.match(p.body.date_of_expiration, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000-03:00$/);
  let s = await post("/caixa/pix/status", { loja, chave, id: r.j.id });
  assert.strictEqual(s.j.aprovado, false);
  p.status = "approved";
  s = await post("/caixa/pix/status", { loja, chave, id: r.j.id });
  assert.strictEqual(s.j.aprovado, true);
  assert.strictEqual(s.j.valor, 6877);
});

test("valor inválido é recusado", async () => {
  assert.strictEqual((await post("/caixa/pix", { loja, chave, valor: 0 })).status, 400);
  assert.strictEqual((await post("/caixa/pix", { loja, chave, valor: 99999999 })).status, 400);
});

test("cancelar pendente cancela; cancelar já pago avisa que foi pago", async () => {
  const a = await post("/caixa/pix", { loja, chave, valor: 500, ref: "A" });
  const c = await post("/caixa/pix/cancelar", { loja, chave, id: a.j.id });
  assert.strictEqual(c.j.aprovado, false);
  assert.strictEqual(pagamentos.get(a.j.id).status, "cancelled");
  const b = await post("/caixa/pix", { loja, chave, valor: 500, ref: "B" });
  pagamentos.get(b.j.id).status = "approved";
  const d = await post("/caixa/pix/cancelar", { loja, chave, id: b.j.id });
  assert.strictEqual(d.j.aprovado, true);
});

test("não consulta pagamento de outro caixa", async () => {
  pagamentos.set("555", { id: "555", status: "approved", transaction_amount: 10, external_reference: "outra_loja" });
  const r = await post("/caixa/pix/status", { loja, chave, id: "555" });
  assert.strictEqual(r.status, 400);
});

test("reconectar com a chave atual troca a chave e mantém a loja", async () => {
  const r = await post("/caixa/conectar", { token: TOKEN, loja, chave });
  assert.strictEqual(r.j.loja, loja);
  assert.notStrictEqual(r.j.chave, chave);
  assert.strictEqual((await post("/caixa/pix", { loja, chave, valor: 100 })).status, 401, "chave antiga deixa de valer");
  chave = r.j.chave;
});

const venda = { id: 7, ts: Date.now(), total: 1550, forma: "pix", itens: [{ n: "Arroz 5kg", q: 1, t: 1250 }, { n: "Banana <b>", p: 0.5, t: 300 }] };
test("comprovante no WhatsApp: manda no modelo fixo e confere número", async () => {
  let r = await post("/caixa/comprovante", { loja, chave, telefone: "(14) 98832-4456", venda });
  assert.strictEqual(r.status, 200, JSON.stringify(r.j));
  const e = enviados.pop();
  assert.strictEqual(e.jid, "5514988324456@s.whatsapp.net");
  assert.match(e.c.text, /Comprovante de compra/);
  assert.match(e.c.text, /1x Arroz 5kg — R\$ 12,50/);
  assert.match(e.c.text, /0,500 kg Banana/);
  assert.ok(!e.c.text.includes("<b>"));
  assert.match(e.c.text, /Total: R\$ 15,50/);
  assert.match(e.c.text, /não é documento fiscal/);
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "123", venda })).status, 400);
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "14900000000", venda })).status, 400, "número sem WhatsApp");
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave: "errada", telefone: "14988324456", venda })).status, 401);
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "14988324456", venda: { ...venda, total: 0 } })).status, 400);
});
test("comprovante: limite por número e WhatsApp desligado", async () => {
  for (let i = 0; i < 2; i++) assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "14988324456", venda })).status, 200);
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "14988324456", venda })).status, 429, "4º seguido pro mesmo número");
  zapLigado = false;
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "11988887777", venda })).status, 503);
  zapLigado = true;
});

test("relatório do dia no WhatsApp do dono", async () => {
  const relatorio = { dia: "2026-12-16", total: 154300, compras: 41, pix: 100000, cartao: 54300,
    itens: [{ n: "Pão francês", q: 3.25, u: "kg", t: 4875 }, { n: "Leite 1 L", q: 22, u: "un", t: 10978 }], ocorr: { tirados: 3, semCadastro: 1 } };
  const r = await post("/caixa/relatorio", { loja, chave, telefone: "14988324456", relatorio });
  assert.strictEqual(r.status, 200, JSON.stringify(r.j));
  const t = enviados.pop().c.text;
  assert.match(t, /16\/12\/2026/);
  assert.match(t, /Vendido: \*R\$ 1\.543,00\* em 41 compra/);
  assert.match(t, /1\. Pão francês — 3,250 kg · R\$ 48,75/);
  assert.match(t, /2\. Leite 1 L — 22 un · R\$ 109,78/);
  assert.match(t, /3 produto\(s\) tirado/);
  assert.ok(!/fiscal/.test(t.split("Atenção")[1]), "só mostra o que aconteceu");
  assert.strictEqual((await post("/caixa/relatorio", { loja, chave, telefone: "14988324456", relatorio: { ...relatorio, dia: "ontem" } })).status, 400);
});

test("desconectar tira só o Mercado Pago; o caixa continua registrado", async () => {
  const r = await post("/caixa/desconectar", { loja, chave });
  assert.strictEqual(r.status, 200);
  assert.ok(banco.has("config/caixa_" + loja));
  assert.strictEqual((await post("/caixa/pix", { loja, chave, valor: 100 })).status, 409);
  assert.strictEqual((await post("/caixa/comprovante", { loja, chave, telefone: "11977776666", venda })).status, 200);
  assert.strictEqual((await post("/caixa/desconectar", { loja, chave, tudo: true })).status, 200);
  assert.ok(!banco.has("config/caixa_" + loja));
});

test("registrar sem Mercado Pago e depois conectar mantém a loja", async () => {
  const r = await post("/caixa/registrar", { nome: "Mercado Zé" });
  assert.strictEqual(r.status, 200);
  assert.ok(r.j.loja && r.j.chave && r.j.mp === false);
  const r2 = await post("/caixa/registrar", { nome: "Mercado do Zé", loja: r.j.loja, chave: r.j.chave });
  assert.strictEqual(r2.j.loja, r.j.loja);
  assert.strictEqual(r2.j.chave, r.j.chave);
  const c = await post("/caixa/conectar", { token: TOKEN, loja: r.j.loja, chave: r.j.chave, nome: "Mercado do Zé" });
  assert.strictEqual(c.j.loja, r.j.loja);
  assert.strictEqual((await post("/caixa/pix", { loja: c.j.loja, chave: c.j.chave, valor: 100 })).status, 200);
});

test("celular brasileiro", () => {
  assert.strictEqual(C.celularBR("14 98832-4456"), "5514988324456");
  assert.strictEqual(C.celularBR("+55 (14) 3262-1234"), "551432621234");
  assert.strictEqual(C.celularBR("988324456"), null);
  assert.strictEqual(C.celularBR("01988324456"), null);
});

test("data no formato do Mercado Pago", () => {
  assert.strictEqual(C.dataMP(new Date("2026-12-16T15:00:00Z")), "2026-12-16T12:00:00.000-03:00");
});

// ---------- Câmera de conferência (IA) ----------
test("lerRespostaIA entende a resposta e ignora dúvida", () => {
  assert.deepStrictEqual(C.lerRespostaIA('<think>x</think>{"conferido":false,"fora_da_lista":["picanha"],"confianca":"alta","obs":"carne na sacola"}'), { conferido: false, fora: ["picanha"], confianca: "alta", obs: "carne na sacola" });
  assert.strictEqual(C.lerRespostaIA('{"conferido":false,"fora_da_lista":["algo"],"confianca":"baixa"}').conferido, true, "baixa confiança não acusa");
  assert.strictEqual(C.lerRespostaIA('{"conferido":false,"fora_da_lista":[]}').conferido, true, "sem produto apontado não acusa");
  assert.strictEqual(C.lerRespostaIA("sem json"), null);
  assert.ok(C.promptConferencia([{ nome: "ARROZ 5KG", qtd: 2 }]).includes("2x ARROZ 5KG"));
});

test("/caixa/conferir manda fotos e lista para a IA e devolve o resultado", async () => {
  const app = express();
  app.use(express.json());
  const pedidos = [];
  let resposta = '{"conferido":false,"fora_da_lista":["vinho tinto"],"confianca":"alta","obs":"garrafa na sacola"}';
  const ia = { chat: { completions: { create: async (p) => { pedidos.push(p); return { choices: [{ message: { content: resposta } }] }; } } } };
  registrarCaixa(app, { cofre: () => cofre, db, fetchMP, whatsapp, ia: () => ia });
  const srv = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const url = "http://127.0.0.1:" + srv.address().port;
  try {
    const reg = await (await fetch(url + "/caixa/registrar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nome: "Mercado IA" }) })).json();
    const foto = "data:image/jpeg;base64," + Buffer.alloc(200 * 1024, 7).toString("base64"); // maior que o limite geral de 100 KB
    const manda = (corpo) => fetch(url + "/caixa/conferir", { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(corpo) });
    let r = await manda({ loja: reg.loja, chave: reg.chave, itens: [{ nome: "ARROZ 5KG", qtd: 1 }], fotos: [foto, foto, foto, foto] });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), { conferido: false, fora: ["vinho tinto"], confianca: "alta", obs: "garrafa na sacola" });
    assert.strictEqual(pedidos[0].messages[0].content.filter((c) => c.type === "image_url").length, 3, "no máximo 3 fotos");
    assert.ok(pedidos[0].messages[0].content[0].text.includes("1x ARROZ 5KG"));
    resposta = '{"conferido":true,"fora_da_lista":[],"confianca":"alta"}';
    r = await manda({ loja: reg.loja, chave: reg.chave, itens: [], fotos: [foto] });
    assert.strictEqual((await r.json()).conferido, true);
    r = await manda({ loja: reg.loja, chave: "errada", fotos: [foto] });
    assert.strictEqual(r.status, 401);
    r = await manda({ loja: reg.loja, chave: reg.chave, fotos: ["data:image/png;base64,AAAA"] });
    assert.strictEqual(r.status, 400, "só JPEG");
  } finally { srv.close(); }
});
