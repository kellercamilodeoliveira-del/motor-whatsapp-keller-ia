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
  assert.strictEqual(r.status, 202);
  srv.close();
});
