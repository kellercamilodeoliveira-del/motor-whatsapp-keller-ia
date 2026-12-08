// Testes do envio automático de prospecção. Rodar: node --test --test-force-exit tests/*.test.js
// (opcional: TIME_KEY=<chave do time> para testar também a rota com a chave certa)
process.env.PROSPECCAO_ESPERA_MS = "200";
process.env.ATENDENTE_LIGADO = "sim"; // mesmo com o atendente ligado, lead não pode cair nele
const test = require("node:test");
const assert = require("node:assert");
const { _teste: P } = require("../prospeccaoEnvio");
const { _teste: M } = require("../index");

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
// Segunda 07/12/2026: 10h, 7h e 18h30 em Brasília; sábado 12/12 10h.
const SEG_10H = Date.parse("2026-12-07T13:00:00Z");
const SEG_7H = Date.parse("2026-12-07T10:00:00Z");
const SEG_18H30 = Date.parse("2026-12-07T21:30:00Z");
const SAB_10H = Date.parse("2026-12-12T13:00:00Z");

const enviadas = [];
const avisos = () => enviadas.filter((e) => e.jid === "5514988324456@s.whatsapp.net").map((e) => e.conteudo.text);
const paraLeads = () => enviadas.filter((e) => e.jid !== "5514988324456@s.whatsapp.net");
const semWhats = new Set(["5514990000000@s.whatsapp.net"]);
const sock = {
  user: { id: "5514988324456:3@s.whatsapp.net" },
  async sendMessage(jid, conteudo, opt) {
    enviadas.push({ jid, conteudo });
    return { key: { id: opt?.messageId || "id" + enviadas.length }, message: { conversation: conteudo.text } };
  },
  async onWhatsApp(jid) {
    return [{ exists: !semWhats.has(jid), jid }];
  },
  async sendPresenceUpdate() {},
};
const memoria = {
  dados: { conhecimento: [], pendencias: {}, pausas: {}, ajustes: { ativo: true, ignorar: ["14955554444"] }, enviadas: {}, sistemas: { "5514977776666": { cliente: "Betolub", sistema: "Ponto" } }, alteracoes: {}, conversas: {}, prospeccao: {} },
  salvar() {},
};
let atendeu = 0;
M.preparar({ sock, memoria, atendente: { responder: async () => (atendeu++, { texto: "oi" }), anotarFalaDoKeller() {} }, status: "conectado" });
const E = M.envioProspeccao;
const TXT = "Olá, tudo bem? Aqui é o Keller, de Areiópolis. Trabalhei 15 anos com logística na Embraer. Pergunta 1? Pergunta 2?";

test("regras de número, recusa e texto", () => {
  assert.equal(P.normalizarCelular("(14) 99874-6412"), "5514998746412");
  assert.equal(P.normalizarCelular("(14) 3882-1234"), null); // fixo
  assert.equal(P.normalizarCelular("+1 555 123 4567"), null);
  assert.equal(P.chaveNumero("5514998746412"), P.chaveNumero("551498746412")); // com e sem o 9
  for (const t of ["Não", "nao obrigado", "Sem interesse", "Não temos interesse, obrigado", "pare", "Parar", "não mande mais", "me tira da lista", "Obrigado, mas não"]) assert.ok(P.eRecusa(t), t);
  for (const t of ["Não temos controle nenhum hoje, é tudo no papel", "Quanto custa?", "Pode me ligar amanhã", "Temos 12 caminhões"]) assert.ok(!P.eRecusa(t), t);
  assert.ok(P.montarTexto("Oi").endsWith("Se não fizer sentido para vocês, é só me avisar que não mando mais."));
  assert.ok(P.dentroDoHorario(SEG_10H));
  assert.ok(!P.dentroDoHorario(SEG_7H));
  assert.ok(!P.dentroDoHorario(SEG_18H30));
  assert.ok(!P.dentroDoHorario(SAB_10H));
});

test("fila: aceita celular novo e recusa fixo, repetido, cliente, ignorado e o próprio Keller", () => {
  const r = E.colocarNaFila([
    { id: "of-a", empresa: "Oficina A", numero: "(14) 99874-6412", texto: TXT },
    { id: "of-a2", empresa: "Oficina A filial", numero: "14998746412", texto: TXT }, // mesmo número
    { id: "of-a", empresa: "Oficina A", numero: "(14) 99111-2222", texto: TXT }, // mesmo id
    { id: "of-b", empresa: "Oficina B", numero: "(14) 3882-1234", texto: TXT }, // fixo
    { id: "of-c", empresa: "Betolub", numero: "(14) 97777-6666", texto: TXT }, // cliente de sistema
    { id: "of-d", empresa: "Ignorado", numero: "(14) 95555-4444", texto: TXT },
    { id: "of-e", empresa: "Keller", numero: "(14) 98832-4456", texto: TXT },
    { id: "of-f", empresa: "Sem texto", numero: "(14) 99333-1111", texto: "oi" },
    { id: "lo-g", empresa: "Transp G", numero: "(14) 99104-8097", texto: TXT },
    { id: "es-h", empresa: "Sem Whats H", numero: "(14) 99000-0000", texto: TXT },
  ]);
  assert.deepStrictEqual(r.aceitos, ["of-a", "lo-g", "es-h"]);
  assert.equal(r.recusados.length, 7);
  assert.equal(r.naFila, 3);
  assert.equal(r.limite, 50);
  assert.ok(memoria.dados.prospeccao.fila[0].texto.includes("não mando mais"));
});

test("não manda fora do horário nem no sábado", async () => {
  assert.equal(await E.passo(SEG_7H), null);
  assert.equal(await E.passo(SAB_10H), null);
  assert.equal(paraLeads().length, 0);
});

test("manda um por vez, com intervalo de 6 a 14 min, e pula número sem WhatsApp", async () => {
  let t = SEG_10H;
  assert.equal(await E.passo(t), null); // primeiro do dia: agenda uns minutos depois
  const p = memoria.dados.prospeccao;
  assert.ok(p.proximoEm > t && p.proximoEm <= t + 8 * 60 * 1000);
  assert.equal(await E.passo(p.proximoEm - 1000), null);
  t = p.proximoEm;
  assert.equal(await E.passo(t), "enviado");
  assert.equal(paraLeads().length, 1);
  assert.equal(paraLeads()[0].jid, "5514998746412@s.whatsapp.net");
  const intervalo = p.proximoEm - t;
  assert.ok(intervalo >= 6 * 60 * 1000 && intervalo <= 14 * 60 * 1000, String(intervalo));
  assert.equal(await E.passo(t + 60 * 1000), null); // ainda não deu o intervalo
  t = p.proximoEm;
  assert.equal(await E.passo(t), "enviado");
  t = p.proximoEm;
  assert.equal(await E.passo(t), "sem_whatsapp");
  assert.equal(paraLeads().length, 2);
  const l = E.listaPublica();
  assert.deepStrictEqual(l.enviados.map((e) => e.status).sort(), ["enviado", "enviado", "sem_whatsapp"]);
  assert.ok(!JSON.stringify(l).includes("99874"), "lista pública não pode ter telefone");
  // Depois de enviado, o mesmo número nunca volta pra fila.
  const r = E.colocarNaFila([{ id: "of-a-nova", empresa: "Oficina A", numero: "14998746412", texto: TXT }]);
  assert.equal(r.aceitos.length, 0);
});

test("resposta de lead: não vai pro atendente, avisa o Keller com empresa e texto", async () => {
  const antes = avisos().length;
  await M.tratarMensagem({ key: { remoteJid: "5514998746412@s.whatsapp.net", fromMe: false, id: "R1" }, message: { conversation: "Oi Keller, quanto custa?" }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: "João" }, "notify");
  await M.tratarMensagem({ key: { remoteJid: "5514998746412@s.whatsapp.net", fromMe: false, id: "R2" }, message: { conversation: "Temos 8 caminhões" }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: "João" }, "notify");
  assert.equal(M.filaCliente.size, 0);
  await espera(400);
  assert.equal(atendeu, 0);
  const novos = avisos().slice(antes);
  assert.equal(novos.length, 1);
  assert.match(novos[0], /^📩 Oficina A \(João\) respondeu a prospecção/);
  assert.match(novos[0], /quanto custa\?\nTemos 8 caminhões/);
  assert.match(novos[0], /wa\.me\/5514998746412/);
  assert.equal(E.listaPublica().enviados.find((e) => e.id === "of-a").status, "respondeu");
});

test("resposta por conversa @lid com recusa: marca para não mandar mais", async () => {
  const antes = avisos().length;
  await M.tratarMensagem({ key: { remoteJid: "998877665544@lid", senderPn: "5514991048097@s.whatsapp.net", fromMe: false, id: "R3" }, message: { conversation: "Não, obrigado" }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: "Maria" }, "notify");
  await espera(400);
  const novos = avisos().slice(antes);
  assert.equal(novos.length, 1);
  assert.match(novos[0], /^🚫 Transp G pediu para não receber mais mensagens/);
  assert.equal(E.listaPublica().enviados.find((e) => e.id === "lo-g").status, "recusou");
  assert.equal(atendeu, 0);
});

test("pessoa que não é lead continua indo pro atendente", async () => {
  await M.tratarMensagem({ key: { remoteJid: "5514912345678@s.whatsapp.net", fromMe: false, id: "R4" }, message: { conversation: "Bom dia" }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: "Zé" }, "notify");
  assert.equal(M.filaCliente.size, 1);
  for (const f of M.filaCliente.values()) clearTimeout(f.timer);
  M.filaCliente.clear();
});

test("limite de 50 por dia", () => {
  const p = memoria.dados.prospeccao;
  const itens = Array.from({ length: 60 }, (_, i) => ({ id: "x-" + i, empresa: "Empresa " + i, numero: "149" + String(80000000 + i), texto: TXT }));
  const r = E.colocarNaFila(itens);
  const hoje = Object.values(p.enviados).filter((e) => e.enviadoEm && P.horaSP(e.enviadoEm).data === P.horaSP().data).length;
  assert.equal(r.aceitos.length, 50 - hoje);
  assert.ok(r.recusados.every((x) => /limite/.test(x.motivo)));
});

test("rotas: /prospeccao/enviados público com CORS e /prospeccao/enviar exige a chave", async () => {
  const srv = M.app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const g = await fetch(base + "/prospeccao/enviados");
    assert.equal(g.status, 200);
    assert.equal(g.headers.get("access-control-allow-origin"), "*");
    const j = await g.json();
    assert.ok(Array.isArray(j.enviados) && Array.isArray(j.fila));
    const semChave = await fetch(base + "/prospeccao/enviar", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(semChave.status, 401);
    if (process.env.TIME_KEY) {
      const ok = await fetch(base + "/prospeccao/enviar", { method: "POST", headers: { "content-type": "application/json", "x-time-key": process.env.TIME_KEY }, body: JSON.stringify({ id: "of-a", empresa: "Oficina A", numero: "14998746412", texto: TXT }) });
      assert.equal(ok.status, 200);
      const jj = await ok.json();
      assert.equal(jj.aceitos.length, 0);
      assert.match(jj.recusados[0].motivo, /já recebeu/);
    }
  } finally {
    srv.close();
  }
});

test("#prospeccao mostra o resumo", async () => {
  const antes = avisos().length;
  await M.tratarMensagem({ key: { remoteJid: "5514988324456@s.whatsapp.net", fromMe: true, id: "C1" }, message: { conversation: "#prospeccao" }, messageTimestamp: Math.floor(Date.now() / 1000) }, "notify");
  const novos = avisos().slice(antes);
  assert.equal(novos.length, 1);
  assert.match(novos[0], /Prospecção automática\* ligada/);
  assert.match(novos[0], /Responderam: 1 · Não querem: 1/);
});

test("WhatsApp recusando envios seguidos: pausa a fila, avisa o Keller e não queima a empresa; repetir devolve erros", async () => {
  const p = memoria.dados.prospeccao;
  p.fila = [];
  p.ligado = true;
  p.falhasSeguidas = 0;
  const r = E.colocarNaFila([{ id: "of-falha", empresa: "Oficina Falha", numero: "(14) 99222-3333", texto: TXT }]);
  assert.deepStrictEqual(r.aceitos, ["of-falha"]);
  const original = sock.sendMessage;
  sock.sendMessage = async (jid, conteudo, opt) => {
    if (jid === "5514988324456@s.whatsapp.net") return original(jid, conteudo, opt);
    throw new Error("recusado pelo servidor (463)");
  };
  const avisosAntes = avisos().length;
  let t = Date.parse("2026-12-08T13:00:00Z"); // terça 10h
  p.proximoEm = t;
  assert.equal(await E.passo(t), "erro");
  t = p.proximoEm; assert.equal(await E.passo(t), "erro");
  t = p.proximoEm; assert.equal(await E.passo(t), "pausado");
  assert.equal(p.ligado, false);
  assert.equal(p.fila.length, 1, "a empresa continua na fila");
  assert.ok(!Object.values(p.enviados).some((e) => e.id === "of-falha"));
  await espera(10);
  assert.equal(avisos().length, avisosAntes + 1);
  assert.match(avisos().at(-1), /PAUSADA[\s\S]*463/);
  assert.equal(await E.passo(t + 60 * 60 * 1000), null, "pausada não tenta mais");
  const d = E.diagnostico();
  assert.equal(d.fila[0].ultimoErro, "recusado pelo servidor (463)");
  // volta a funcionar
  sock.sendMessage = original;
  E.ligar(true);
  t = t + 60 * 60 * 1000;
  assert.equal(await E.passo(t), null); // reagenda
  assert.equal(await E.passo(p.proximoEm), "enviado");
  assert.equal(p.falhasSeguidas, 0);
  // erro antigo (sem texto) é liberado; com texto volta pra fila
  p.enviados["1499991111"] = { id: "es-velho", empresa: "Velho", numero: "5514999991111", status: "erro", erro: "x" };
  p.enviados["1499992222"] = { id: "es-texto", empresa: "Com texto", numero: "5514999992222", status: "erro", texto: TXT };
  const rr = E.repetirErros();
  assert.deepStrictEqual(rr.liberadas, ["es-velho"]);
  assert.deepStrictEqual(rr.voltaram, ["es-texto"]);
  assert.ok(!p.enviados["1499991111"]);
});

test("contato novo: número recusa as chaves (bad-request); busca pelo LID, copia e manda pelo NÚMERO", async () => {
  const p = memoria.dados.prospeccao;
  p.fila = []; p.ligado = true; p.falhasSeguidas = 0;
  E.colocarNaFila([{ id: "of-lid", empresa: "Oficina LID", numero: "(14) 99444-5555", texto: TXT }]);
  const origSend = sock.sendMessage, origOn = sock.onWhatsApp;
  const store = {};
  sock.authState = { keys: { get: async (t, ids) => Object.fromEntries(ids.filter((i) => store[i]).map((i) => [i, store[i]])), set: async (d) => Object.assign(store, d.session) } };
  sock.getUSyncDevices = async (jids) => [{ user: jids[0].split("@")[0], device: 0 }];
  sock.assertSessions = async (jids) => {
    for (const j of jids) {
      if (j.endsWith("@s.whatsapp.net")) throw new Error("bad-request");
      store[j.split("@")[0].split(":")[0] + ".0"] = "sessao-lid";
    }
    return true;
  };
  const tentativas = [];
  sock.onWhatsApp = async (jid) => [{ exists: true, jid, lid: "148842192351470@lid" }];
  sock.sendMessage = async (jid, conteudo, opt) => { tentativas.push(jid); return origSend(jid, conteudo, opt); };
  const t = Date.parse("2026-12-08T15:00:00Z");
  p.proximoEm = t;
  assert.equal(await E.passo(t), "enviado");
  assert.deepStrictEqual(tentativas, ["5514994445555@s.whatsapp.net"], "manda pelo número, não pelo LID");
  assert.equal(store["5514994445555.0"], "sessao-lid", "sessão do LID copiada para o número");
  assert.ok(E.leadDe(["5514994445555@s.whatsapp.net"]));
  assert.ok(E.leadDe(["148842192351470@lid"]), "resposta pelo LID também acha o lead");
  sock.onWhatsApp = origOn; sock.sendMessage = origSend;
  delete sock.authState; delete sock.getUSyncDevices; delete sock.assertSessions;
});

test("remover da fila pelo id", () => {
  const p = memoria.dados.prospeccao;
  p.fila = [];
  E.colocarNaFila([{ id: "of-carro", empresa: "Oficina de Carro", numero: "(14) 99777-1212", texto: TXT }, { id: "lo-fica", empresa: "Transp Fica", numero: "(14) 99777-3434", texto: TXT }]);
  const r = E.removerDaFila(["of-carro"]);
  assert.deepStrictEqual(r.removidos, ["of-carro"]);
  assert.deepStrictEqual(p.fila.map((f) => f.id), ["lo-fica"]);
});
