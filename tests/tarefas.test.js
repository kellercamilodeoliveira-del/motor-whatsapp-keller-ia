const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { registrarTarefas, _teste } = require("../tarefas");

test("mensagem da tarefa traz título, prazo, lembrete, quem criou e equipe", () => {
  const txt = _teste.montarMensagem({
    eq: { nome: "Equipe do Thiago" },
    t: { t: "Enviar orçamento", prazo: "2026-12-10", criadoPor: "Keller (Keller IA)", lem: [{ qd: "2026-12-09T09:00", txt: "Ligar antes", ok: false }], and: [] },
    membro: { nome: "Thiago" },
    motivo: "nova",
  });
  assert.match(txt, /Nova tarefa para você/);
  assert.match(txt, /\*Enviar orçamento\*/);
  assert.match(txt, /Prazo: 10\/12\/2026/);
  assert.match(txt, /Lembrete: 09\/12\/2026 às 09:00 — Ligar antes/);
  assert.match(txt, /Criada por: Keller/);
  assert.match(txt, /Equipe: Equipe do Thiago/);
  assert.match(txt, /apps\/tarefas\//);
});

test("rota recusa pedido sem login válido e aceita o formato certo", async () => {
  const app = express();
  app.use(express.json());
  registrarTarefas(app, { enviar: async () => {}, paraJid: (n) => n, estaConectado: () => false });
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/tarefas/aviso`;
  const post = (b) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.strictEqual((await post({ equipe: "eq", tarefa: "x" })).status, 400);
  assert.strictEqual((await post({ equipe: "equipe-do-thiago-ab12", tarefa: "tabc123", token: "a.b" })).status, 400);
  const tokenFalso = "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(20);
  const orig = global.fetch;
  global.fetch = async (u, o) => (String(u).includes("firestore") ? { ok: false, status: 403 } : orig(u, o));
  const r = await post({ equipe: "equipe-do-thiago-ab12", tarefa: "tabc123", token: tokenFalso });
  global.fetch = orig;
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).motivo, "tarefa_nao_encontrada");
  srv.close();
});

test("quandoDe usa o horário de Brasília", () => {
  assert.strictEqual(_teste.quandoDe("2026-12-10T09:00"), Date.parse("2026-12-10T12:00:00Z"));
  assert.ok(Number.isNaN(_teste.quandoDe("x")));
});

test("aviso e lembrete trazem como instalar o app", () => {
  const eq = { nome: "Equipe do Thiago" }, t = { t: "Tarefa", prazo: "2026-12-10" }, membro = { nome: "Thiago" };
  assert.match(_teste.montarMensagem({ eq, t, membro, motivo: "nova" }), /Adicionar à Tela de Início/);
  const l = _teste.montarLembrete({ eq, t, membro, lem: { txt: "Ligar para o cliente" } });
  assert.match(l, /Lembrete de tarefa/);
  assert.match(l, /Ligar para o cliente/);
  assert.match(l, /Instalar app/);
});

test("sincronizar guarda os lembretes futuros e apaga quando a tarefa some", async () => {
  const S = (v) => ({ stringValue: v });
  const futuro = new Date(Date.now() + 3 * 864e5);
  const qd = futuro.toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" }).slice(0, 16).replace(" ", "T");
  let tarefaExiste = true;
  const docs = {
    "os_oficinas/eq-thiago-ab12/tarefas/tabc123": () => ({ fields: { t: S("Enviar orçamento"), resp: S("U1"), col: S("todo"), lem: { arrayValue: { values: [
      { mapValue: { fields: { id: S("l1"), qd: S(qd), txt: S("Ligar antes"), ok: { booleanValue: false } } } },
      { mapValue: { fields: { id: S("l2"), qd: S("2020-01-01T09:00"), txt: S("Velho"), ok: { booleanValue: false } } } },
    ] } } } }),
    "os_oficinas/eq-thiago-ab12": () => ({ fields: { tipo: S("quadro"), nome: S("Equipe do Thiago"), status: S("ativo"), membros: { arrayValue: { values: [
      { mapValue: { fields: { uid: S("U1"), nome: S("Thiago"), wa: S("14999998888"), ativo: { booleanValue: true } } } },
    ] } } } }),
  };
  const orig = global.fetch;
  global.fetch = async (u, o) => {
    const s = String(u);
    if (!s.includes("firestore")) return orig(u, o);
    const caminho = s.split("/documents/")[1].split("?")[0];
    if (caminho.includes("tarefas") && !tarefaExiste) return { ok: false, status: 404 };
    const f = docs[caminho];
    return f ? { ok: true, status: 200, json: async () => f() } : { ok: false, status: 404 };
  };
  const mem = { dados: {}, salvar: () => {} };
  const app = express();
  app.use(express.json());
  registrarTarefas(app, { enviar: async () => {}, paraJid: (n) => n, estaConectado: () => false, memoria: () => mem });
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/tarefas/sincronizar`;
  const token = "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(20);
  const post = () => orig(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ equipe: "eq-thiago-ab12", tarefa: "tabc123", token }) });
  assert.strictEqual((await post()).status, 202);
  await new Promise((r) => setTimeout(r, 100));
  const ks = Object.keys(mem.dados.tarefasLembretes);
  assert.deepStrictEqual(ks, ["eq-thiago-ab12|tabc123|l1"]);
  assert.strictEqual(mem.dados.tarefasLembretes[ks[0]].wa, "14999998888");
  assert.match(mem.dados.tarefasLembretes[ks[0]].texto, /Ligar antes/);
  tarefaExiste = false;
  await post();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepStrictEqual(Object.keys(mem.dados.tarefasLembretes), []);
  global.fetch = orig;
  srv.close();
});

test("aviso conta o motivo quando não manda e busca o WhatsApp no cadastro da pessoa", async () => {
  const S = (v) => ({ stringValue: v });
  let waCadastro = "";
  const docs = {
    "os_oficinas/eq-thiago-ab12/tarefas/tabc123": { t: S("Comprar luvas"), resp: S("U1"), col: S("todo") },
    "os_oficinas/eq-thiago-ab12": { tipo: S("quadro"), nome: S("Equipe do Thiago"), status: S("ativo"), membros: { arrayValue: { values: [
      { mapValue: { fields: { uid: S("U1"), nome: S("Thiago"), ativo: { booleanValue: true } } } } ] } } },
  };
  const orig = global.fetch;
  global.fetch = async (u, o) => {
    const s = String(u);
    if (!s.includes("firestore")) return orig(u, o);
    const c = s.split("/documents/")[1].split("?")[0];
    if (c === "os_usuarios/U1") return waCadastro ? { ok: true, status: 200, json: async () => ({ fields: { wa: S(waCadastro) } }) } : { ok: false, status: 403 };
    return docs[c] ? { ok: true, status: 200, json: async () => ({ fields: docs[c] }) } : { ok: false, status: 404 };
  };
  const enviados = [];
  const app = express();
  app.use("/tarefas", express.text({ type: "text/plain" }));
  app.use(express.json());
  registrarTarefas(app, { enviar: async (j, m) => enviados.push([j, m.text]), paraJid: (n) => n, estaConectado: () => true });
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/tarefas/aviso`;
  const token = "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(20);
  const corpo = JSON.stringify({ equipe: "eq-thiago-ab12", tarefa: "tabc123", token });
  let r = await (await orig(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: corpo })).json();
  assert.deepStrictEqual([r.enviado, r.motivo, r.nome], [false, "sem_whatsapp", "Thiago"]);
  waCadastro = "14999998888";
  r = await (await orig(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: corpo })).json();
  assert.deepStrictEqual([r.enviado, r.motivo], [true, "enviado"]);
  assert.strictEqual(enviados[0][0], "14999998888");
  global.fetch = orig;
  srv.close();
});

test("elogio vai para o WhatsApp de quem fez a tarefa, com nome de quem elogiou", async () => {
  const S = (v) => ({ stringValue: v });
  const docs = {
    "os_oficinas/eq-ssma-ab12/tarefas/tabc123": { t: S("Inspeção da frente 3"), resp: S("U1"), col: S("done"), elog: { arrayValue: { values: [
      { mapValue: { fields: { id: S("e1"), tipo: S("parabens"), por: S("Thiago"), porUid: S("U9"), txt: S("Ficou excelente, meninas!") } } },
      { mapValue: { fields: { id: S("e2"), tipo: S("joinha"), por: S("Ana"), porUid: S("U1") } } } ] } } },
    "os_oficinas/eq-ssma-ab12": { tipo: S("quadro"), nome: S("SSMA"), status: S("ativo"), membros: { arrayValue: { values: [
      { mapValue: { fields: { uid: S("U1"), nome: S("Ana"), wa: S("14999998888"), ativo: { booleanValue: true } } } } ] } } },
  };
  const orig = global.fetch;
  global.fetch = async (u, o) => {
    const s = String(u);
    if (!s.includes("firestore")) return orig(u, o);
    const c = s.split("/documents/")[1].split("?")[0];
    return docs[c] ? { ok: true, status: 200, json: async () => ({ fields: docs[c] }) } : { ok: false, status: 404 };
  };
  const enviados = [];
  const app = express();
  app.use("/tarefas", express.text({ type: "text/plain" }));
  registrarTarefas(app, { enviar: async (j, m) => enviados.push([j, m.text]), paraJid: (n) => n, estaConectado: () => true });
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${srv.address().port}/tarefas/elogio`;
  const token = "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(20);
  const ir = (elogio) => orig(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ equipe: "eq-ssma-ab12", tarefa: "tabc123", elogio, token }) }).then((r) => r.json());
  const r = await ir("e1");
  assert.deepStrictEqual([r.enviado, r.nome], [true, "Ana"]);
  assert.match(enviados[0][1], /Thiago mandou 👏 parabéns pela tarefa/);
  assert.match(enviados[0][1], /Ficou excelente, meninas!/);
  assert.match(enviados[0][1], /Equipe: SSMA/);
  assert.strictEqual((await ir("e2")).motivo, "proprio");
  assert.strictEqual((await ir("e1")).motivo, "ja_enviado");
  assert.strictEqual(enviados.length, 1);
  global.fetch = orig;
  srv.close();
});
