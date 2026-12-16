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

let base, servidor;
test.before(async () => {
  const app = express();
  app.use(express.json());
  registrarCaixa(app, { cofre: () => cofre, db, fetchMP });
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

test("desconectar apaga a conta guardada", async () => {
  const r = await post("/caixa/desconectar", { loja, chave });
  assert.strictEqual(r.status, 200);
  assert.ok(!banco.has("config/caixa_" + loja));
});

test("data no formato do Mercado Pago", () => {
  assert.strictEqual(C.dataMP(new Date("2026-12-16T15:00:00Z")), "2026-12-16T12:00:00.000-03:00");
});
