const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { criarLidFallback } = require("../lidFallback");
const { aplicar } = require("../scripts/patch-baileys");

test("Baileys corrigido: assertSessions chama o lidFallback no bad-request", () => {
  assert.ok(["aplicado", "ja-aplicado"].includes(aplicar()));
  const f = require.resolve("@whiskeysockets/baileys/lib/Socket/messages-send.js");
  const s = fs.readFileSync(f, "utf8");
  assert.ok(s.includes("keller-lid-fallback") && s.includes("config.lidFallback"));
});

test("lidFallback: busca pelo LID (contato e próprio Keller) e grava a sessão no número", async () => {
  const store = {};
  const keys = {
    get: async (t, ids) => Object.fromEntries(ids.filter((i) => store[i]).map((i) => [i, store[i]])),
    set: async (d) => Object.assign(store, d.session),
  };
  const pedidos = [];
  const keyQuery = async (lista) => (pedidos.push(lista), lista);
  const inject = async (lista) => { for (const j of lista) { const [u, srv] = j.split("@"); const [user, dev] = u.split(":"); store[`${user}.${dev || 0}`] = "sessao:" + j; } };
  const sock = { onWhatsApp: async (jid) => [{ exists: true, jid, lid: "4539847557257@lid" }] };
  const { fallback } = criarLidFallback({ sock: () => sock, log: {} });
  const me = { id: "5514988324456:80@s.whatsapp.net", lid: "126108829745365:80@lid" };
  await fallback(["5514996110574@s.whatsapp.net", "5514996110574:36@s.whatsapp.net", "5514988324456@s.whatsapp.net"], { keyQuery, inject, keys, me });
  assert.deepStrictEqual(pedidos[0], ["4539847557257@lid", "4539847557257:36@lid", "126108829745365@lid"]);
  assert.equal(store["5514996110574.0"], "sessao:4539847557257@lid");
  assert.equal(store["5514996110574.36"], "sessao:4539847557257:36@lid");
  assert.equal(store["5514988324456.0"], "sessao:126108829745365@lid");
});

test("lidFallback: sem LID devolve erro", async () => {
  const sock = { onWhatsApp: async () => [{ exists: false }] };
  const { fallback } = criarLidFallback({ sock: () => sock, log: {} });
  await assert.rejects(fallback(["5514900000000@s.whatsapp.net"], { keyQuery: async () => [], inject: async () => {}, keys: { get: async () => ({}), set: async () => {} }, me: {} }), /bad-request/);
});
