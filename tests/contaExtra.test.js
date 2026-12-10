// Testes da conta extra (WhatsApp da Duo Studio BK só para prospecção). Rodar: npm test
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const fsdb = require("../firestore");
const { criarContaExtra, _teste: C } = require("../contaExtra");

// Sem Firestore de verdade nos testes.
const gravados = {};
fsdb.getDoc = async () => null;
fsdb.setCampos = async (caminho, campos) => { gravados[caminho] = campos; };

const cofre = { cifrar: (o) => JSON.stringify(o), decifrar: (s) => JSON.parse(s), hash: (t) => C.sha256(t).slice(0, 16) };
const TOKEN = "token-de-teste";
const conta = criarContaExtra({
  nome: "duo",
  rotulo: "Duo Studio BK",
  numero: "5514996596289",
  tokenHash: C.sha256(TOKEN),
  cofre,
  avisarKeller: async () => {},
  numeroKeller: "5514988324456",
  limite: 30,
  linhaSaida: "Se não fizer sentido para vocês, é só avisar que não mandamos mais.",
});
const app = express();
app.use(express.json());
conta.registrar(app, (req) => req.headers["x-time-key"] === "k");
let base;
test.before(async () => {
  await conta.iniciarSeTiverLogin(); // sem login salvo: carrega a fila e NÃO liga o WhatsApp
  await new Promise((r) => { const s = app.listen(0, () => { base = `http://127.0.0.1:${s.address().port}`; r(); }); });
});

test("sem login salvo, a conta não liga sozinha", async () => {
  const r = await fetch(`${base}/contas/duo/status?t=${TOKEN}`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.status, "desligado");
  assert.equal(j.limite, 30);
});

test("página de conectar só abre com o token certo", async () => {
  assert.equal((await fetch(`${base}/contas/duo/conectar?t=errado`)).status, 401);
  const r = await fetch(`${base}/contas/duo/conectar?t=${TOKEN}`);
  assert.equal(r.status, 200);
  const h = await r.text();
  assert.ok(h.includes("Conectar o WhatsApp da Duo Studio BK"));
  assert.ok(h.includes("(14) 99659-6289"));
  assert.equal((await fetch(`${base}/contas/duo/status?t=errado`)).status, 401);
});

test("fila própria: limite 30, linha final da Duo e sem o número do Keller", async () => {
  const sem = await fetch(`${base}/contas/duo/prospeccao/enviar`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(sem.status, 401);
  const texto = "Olá, tudo bem? Somos a Duo Studio BK, de Botucatu: fotografia e produção de vídeos. Pergunta?\n\nSe não fizer sentido para vocês, é só avisar que não mandamos mais.";
  const r = await fetch(`${base}/contas/duo/prospeccao/enviar`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-time-key": "k" },
    body: JSON.stringify({ itens: [
      { id: "ca-espaco", empresa: "Espaço Teste", numero: "14999990001", texto },
      { id: "ca-keller", empresa: "Keller", numero: "14988324456", texto },
      { id: "fe-sem-linha", empresa: "Buffet Teste", numero: "14999990002", texto: "Olá! Somos a Duo Studio BK, de Botucatu. Vocês indicam fotógrafo para as festas?" },
    ] }),
  });
  const j = await r.json();
  assert.deepEqual(j.aceitos, ["ca-espaco", "fe-sem-linha"]);
  assert.equal(j.recusados[0].id, "ca-keller");
  assert.equal(j.limite, 30);
  const fila = conta._memoria.dados.prospeccao.fila;
  assert.equal(fila[0].texto, texto); // não repete a linha final
  assert.ok(fila[1].texto.endsWith("é só avisar que não mandamos mais."));
  assert.ok(!fila[1].texto.includes("não mando mais"));
  const pub = await (await fetch(`${base}/contas/duo/prospeccao/enviados`)).json();
  assert.deepEqual(pub.fila.map((f) => f.id), ["ca-espaco", "fe-sem-linha"]);
  assert.ok(!JSON.stringify(pub).includes("99990001"), "lista pública sem telefone");
});

test("sem WhatsApp conectado, a fila espera (não manda nada)", async () => {
  assert.equal(await conta.passo(), null);
  assert.equal(conta._memoria.dados.prospeccao.fila.length, 2);
});
