/**
 * Envio automático de prospecção (leads quentes do app de Prospecção Keller IA).
 *
 * - POST /prospeccao/enviar (x-time-key): a busca diária manda {id, empresa, numero, texto}
 *   (ou {itens: [...]}) e o motor põe na fila.
 * - Só celular do Brasil; nunca repete o mesmo número (nem o mesmo id); seg a sex, 8h às 18h
 *   (horário de Brasília); até LIMITE_DIA por dia; intervalo aleatório entre um envio e outro.
 * - GET /prospeccao/enviados (público, sem telefone): o app mostra "Mensagem enviada automaticamente em <data>".
 * - Quem responder NÃO entra no atendente nem vira pedido do Mecânico: o motor só avisa o Keller
 *   ("📩 <empresa> respondeu a prospecção"). Se for recusa ("não", "parar", "sem interesse"),
 *   marca para nunca mais mandar.
 * Tudo fica no caderno do motor (campo "prospeccao", criptografado).
 */

const LIMITE_PADRAO = 50; // pedido do Keller em 06/12/2026 (antes 20)
const INTERVALO_MIN_MS = 6 * 60 * 1000; // 50 por dia cabem entre 8h e 18h com 6 a 14 min entre envios
const INTERVALO_MAX_MS = 14 * 60 * 1000;
const HORA_INICIO = 8;
const HORA_FIM = 18; // não manda das 18h em diante
const ESPERA_JUNTAR_MS = Number(process.env.PROSPECCAO_ESPERA_MS) || 20 * 1000; // junta várias mensagens seguidas da mesma pessoa num aviso só
const FALHAS_PARA_PAUSAR = 3; // envios recusados seguidos (qualquer empresa) antes de pausar a fila
const LINHA_SAIDA = "Se não fizer sentido para vocês, é só me avisar que não mando mais.";

const so = (x) => String(x || "").replace(/\D/g, "");
const semAcento = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const aleatorio = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

// Número no formato 55 + DDD + 9 + 8 dígitos.
function normalizarCelular(numero) {
  let d = so(numero);
  if (d.length === 10 || d.length === 11) d = "55" + d;
  if (!/^55[1-9][1-9]9\d{8}$/.test(d)) return null;
  return d;
}

// Chave pra comparar números: DDD + últimos 8 (o WhatsApp às vezes guarda sem o 9).
function chaveNumero(numero) {
  let d = so(numero);
  if (!d) return "";
  if (d.startsWith("55") && (d.length === 12 || d.length === 13)) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return d.slice(-8);
  return d.slice(0, 2) + d.slice(-8);
}

function horaSP(ms = Date.now()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value])
  );
  const dias = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { data: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour), minuto: Number(p.minute), semana: dias[p.weekday] };
}
function dentroDoHorario(ms = Date.now()) {
  const h = horaSP(ms);
  return h.semana >= 1 && h.semana <= 5 && h.hora >= HORA_INICIO && h.hora < HORA_FIM;
}

function eRecusa(texto) {
  const t = semAcento(texto).replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/^(nao|n|no)( obrigad[oa]s?)?( valeu)?( nao)?$/.test(t)) return true;
  if (/^(obrigad[oa]s?|valeu)( mas)? nao( obrigad[oa]s?)?$/.test(t)) return true;
  if (
    /sem interesse|nao (tenho|temos|ha) interesse|nao me interess|nao nos interess|nao (quero|queremos)\b|nao (mande|manda|mandem|envie|enviem|precisa mandar)|para de (mandar|enviar)|parem de|pare de|remov|descadastr|me tira|tira (meu|nosso|esse) (numero|contato)|nao (precisamos|preciso)\b|nao faz sentido|nao e do nosso interesse|nao temos necessidade/.test(t)
  )
    return true;
  if (t.length <= 40 && /\b(pare|parar|para|stop|sair|chega)\b/.test(t)) return true;
  return false;
}

function montarTexto(texto, linhaSaida = LINHA_SAIDA) {
  let t = String(texto || "").trim();
  const n = semAcento(t);
  if (!n.includes("nao mando mais") && !n.includes("nao mandamos mais")) t += `\n\n${linhaSaida}`;
  return t;
}

function criarEnvioProspeccao(o) {
  // o: { memoria(), enviar(jid, conteudo), sock(), estaConectado(), avisarKeller(t), notificarCelular(titulo, t),
  //      paraJid(n), proibido(numero) -> motivo|null, telefoneBonito(d),
  //      limite (opcional, padrão LIMITE_DIA), linhaSaida (opcional), rodapeResposta (opcional) }
  // Também serve para outra conta de WhatsApp (ex.: Duo Studio BK, contaExtra.js), com memória e limite próprios.
  const LIMITE_DIA = o.limite || LIMITE_PADRAO;
  const RODAPE_RESPOSTA = o.rodapeResposta ?? "Responda direto na conversa dele. O atendente automático não responde esse número.";
  let enviando = false;
  const buffers = new Map(); // chave -> { partes, timer }

  function estado() {
    const mem = o.memoria();
    if (!mem) return null;
    const p = (mem.dados.prospeccao ||= {});
    p.fila ||= [];
    p.enviados ||= {};
    if (p.ligado === undefined) p.ligado = true;
    return p;
  }
  const salvar = () => o.memoria()?.salvar("prospeccao");

  function enviadosNoDia(p, data = horaSP().data) {
    return Object.values(p.enviados).filter((e) => e.enviadoEm && horaSP(e.enviadoEm).data === data).length;
  }
  function jaConhecido(p, chave, id) {
    if (p.enviados[chave]) return "esse número já recebeu mensagem antes";
    if (p.fila.some((f) => f.chave === chave)) return "esse número já está na fila";
    if (id && Object.values(p.enviados).some((e) => e.id === id)) return "essa empresa já recebeu mensagem antes";
    if (id && p.fila.some((f) => f.id === id)) return "essa empresa já está na fila";
    return null;
  }

  function colocarNaFila(itens) {
    const p = estado();
    if (!p) return { erro: "Motor ainda iniciando." };
    const aceitos = [];
    const recusados = [];
    for (const it of itens) {
      const id = String(it?.id || "").trim().slice(0, 120);
      const empresa = String(it?.empresa || "").trim().slice(0, 160);
      const texto = String(it?.texto || "").trim();
      const numero = normalizarCelular(it?.numero);
      const recusa = (motivo) => recusados.push({ id, empresa, motivo });
      if (!id || !empresa) { recusa("faltou id ou empresa"); continue; }
      if (!numero) { recusa("não é celular do Brasil (DDD + 9 + 8 dígitos)"); continue; }
      if (texto.length < 40 || texto.length > 1500) { recusa("texto vazio, curto ou grande demais"); continue; }
      const chave = chaveNumero(numero);
      const conhecido = jaConhecido(p, chave, id);
      if (conhecido) { recusa(conhecido); continue; }
      const proibido = o.proibido ? o.proibido(numero) : null;
      if (proibido) { recusa(proibido); continue; }
      if (p.fila.length + enviadosNoDia(p) >= LIMITE_DIA) { recusa(`limite de ${LIMITE_DIA} por dia (fila cheia)`); continue; }
      p.fila.push({ id, empresa, numero, chave, texto: montarTexto(texto, o.linhaSaida), criadoEm: Date.now() });
      aceitos.push(id);
    }
    if (aceitos.length) salvar();
    return { aceitos, recusados, ...resumo() };
  }

  function resumo() {
    const p = estado();
    if (!p) return {};
    const hoje = enviadosNoDia(p);
    return {
      ligado: p.ligado,
      naFila: p.fila.length,
      enviadosHoje: hoje,
      vagas: Math.max(0, LIMITE_DIA - hoje - p.fila.length),
      limite: LIMITE_DIA,
      horario: "seg a sex, 8h às 18h",
      proximoEnvio: p.fila.length && p.proximoEm ? new Date(p.proximoEm).toISOString() : null,
    };
  }

  function listaPublica() {
    const p = estado();
    if (!p) return null;
    return {
      enviados: Object.values(p.enviados)
        .map((e) => ({ id: e.id, empresa: e.empresa, status: e.status, enviadoEm: e.enviadoEm ? new Date(e.enviadoEm).toISOString() : null, respondeuEm: e.respondeuEm ? new Date(e.respondeuEm).toISOString() : null }))
        .sort((a, b) => String(b.enviadoEm || "").localeCompare(String(a.enviadoEm || ""))),
      fila: p.fila.map((f) => ({ id: f.id, empresa: f.empresa, criadoEm: new Date(f.criadoEm).toISOString() })),
      ...resumo(),
    };
  }

  // Roda a cada 30 s: manda o próximo da fila quando chega a hora.
  async function passo(agora = Date.now()) {
    const p = estado();
    if (!p || !p.ligado || !p.fila.length || enviando) return null;
    if (!o.estaConectado() || !dentroDoHorario(agora)) return null;
    if (enviadosNoDia(p, horaSP(agora).data) >= LIMITE_DIA) return null;
    const h = horaSP(agora);
    // Primeiro envio do dia: começa uns minutos depois das 8h, não em ponto.
    if (!p.proximoEm || horaSP(p.proximoEm).data !== h.data || !dentroDoHorario(p.proximoEm)) {
      if (!p.proximoEm || p.proximoEm < agora) {
        p.proximoEm = agora + aleatorio(60 * 1000, 8 * 60 * 1000);
        salvar();
        return null;
      }
    }
    if (agora < p.proximoEm) return null;

    enviando = true;
    const item = p.fila[0];
    try {
      let jid = o.paraJid(item.numero);
      let lid = null;
      let existe = true;
      try {
        const [r] = (await o.sock().onWhatsApp(jid)) || [];
        existe = !!r?.exists;
        if (r?.jid) jid = r.jid;
        if (r?.lid && String(r.lid).endsWith("@lid")) lid = r.lid;
      } catch (erro) {
        console.error("Prospecção: não consegui conferir se o número tem WhatsApp:", erro.message);
      }
      p.fila.shift();
      const base = { id: item.id, empresa: item.empresa, numero: item.numero, jid, criadoEm: item.criadoEm };
      if (!existe) {
        p.enviados[item.chave] = { ...base, status: "sem_whatsapp", em: agora };
        p.proximoEm = agora + 30 * 1000;
        salvar();
        console.log(`📤 Prospecção: ${item.empresa} não tem WhatsApp nesse número.`);
        return "sem_whatsapp";
      }
      // Desde 08/12/2026 o WhatsApp recusa ("bad-request") buscar as chaves de contato novo pelo número.
      // Pedido do Keller: a conversa tem que aparecer com o NÚMERO no celular dele (pelo LID aparece
      // "Usuário desconhecido"). Então: busca as chaves pelo LID, copia para o número e manda pelo número.
      // Mandar pelo LID só se p.permitirLid = true (desligado).
      if (lid) await prepararChavesPeloLid(jid, lid);
      let destino = null;
      let ultimo = null;
      const destinos = p.permitirLid ? [jid, lid] : [jid];
      for (const d of [...new Set(destinos.filter(Boolean))]) {
        try {
          await o.enviar(d, { text: item.texto });
          destino = d;
          break;
        } catch (e) {
          ultimo = e;
          console.error(`Prospecção: envio para ${item.empresa} por ${d.endsWith("@lid") ? "LID" : "número"} falhou:`, e?.message);
        }
      }
      if (!destino) throw ultimo || new Error("falha no envio");
      if (lid) base.lid = lid;
      const chaveReal = chaveNumero((destino === lid ? jid : destino).split("@")[0]);
      p.enviados[item.chave] = { ...base, status: "enviado", enviadoEm: agora, texto: item.texto };
      p.falhasSeguidas = 0;
      if (chaveReal && chaveReal !== item.chave) p.enviados[item.chave].chave2 = chaveReal;
      if (lid) p.enviados[item.chave].chave3 = chaveNumero(lid.split("@")[0]); // resposta pode chegar pelo LID
      p.proximoEm = agora + aleatorio(INTERVALO_MIN_MS, INTERVALO_MAX_MS);
      salvar();
      console.log(`📤 Prospecção enviada para ${item.empresa} (${enviadosNoDia(p, h.data)}/${LIMITE_DIA} hoje).`);
      return "enviado";
    } catch (erro) {
      const msg = String(erro?.message || erro).slice(0, 200);
      console.error(`Prospecção: falha ao mandar para ${item.empresa}:`, msg);
      item.tentativas = (item.tentativas || 0) + 1;
      item.ultimoErro = msg;
      item.ultimoErroEm = agora;
      if (p.fila[0] !== item) p.fila.unshift(item);
      p.falhasSeguidas = (p.falhasSeguidas || 0) + 1;
      p.ultimoErro = { empresa: item.empresa, erro: msg, em: agora, detalhe: detalheErro(erro) };
      // O WhatsApp recusando várias seguidas = problema no número/conexão, não na empresa.
      // Pausa a fila inteira (sem queimar as empresas) e avisa o Keller, em vez de seguir tentando.
      if (p.falhasSeguidas >= FALHAS_PARA_PAUSAR) {
        p.ligado = false;
        p.pausadoPorErro = { em: agora, erro: msg };
        p.proximoEm = null;
        salvar();
        o.avisarKeller(
          `⚠️ Prospecção automática PAUSADA: o WhatsApp recusou ${p.falhasSeguidas} envios seguidos.\n\nÚltimo erro (${item.empresa}): ${msg}\n\nA fila ficou guardada (${p.fila.length}). Quando resolver, mande #prospeccao ligar.`
        ).catch(() => {});
        if (o.notificarCelular) Promise.resolve(o.notificarCelular("Prospecção pausada", `WhatsApp recusou ${p.falhasSeguidas} envios seguidos: ${msg}`)).catch(() => {});
        return "pausado";
      }
      p.proximoEm = agora + 5 * 60 * 1000;
      salvar();
      return "erro";
    } finally {
      enviando = false;
    }
  }

  // Acha o lead pela conversa (número, número verdadeiro de conversa @lid, etc.).
  function leadDe(numeros) {
    const p = estado();
    if (!p) return null;
    const chaves = numeros.map(chaveNumero).filter((c) => c.length >= 8);
    for (const [k, e] of Object.entries(p.enviados)) {
      if (!e.enviadoEm) continue;
      if (chaves.includes(k) || (e.chave2 && chaves.includes(e.chave2)) || (e.chave3 && chaves.includes(e.chave3))) return { chave: k, e };
    }
    return null;
  }

  // Mensagem que chegou de um lead. Devolve true se era lead (o atendente não deve tratar).
  function tratarResposta(numeros, texto, nome) {
    const achado = leadDe(numeros);
    if (!achado) return false;
    const { chave } = achado;
    const b = buffers.get(chave) || { partes: [], timer: null };
    if (texto) b.partes.push(String(texto).slice(0, 1500));
    if (nome) b.nome = nome;
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      buffers.delete(chave);
      avisarResposta(chave, b.partes.join("\n"), b.nome).catch((e) => console.error("Prospecção: erro ao avisar resposta:", e));
    }, ESPERA_JUNTAR_MS);
    buffers.set(chave, b);
    return true;
  }

  async function avisarResposta(chave, texto, nome) {
    const p = estado();
    const e = p?.enviados[chave];
    if (!e) return;
    const agora = Date.now();
    const contato = `${o.telefoneBonito ? o.telefoneBonito(e.numero) : e.numero} — wa.me/${e.numero}`;
    if (eRecusa(texto)) {
      const jaRecusou = e.status === "recusou";
      e.status = "recusou";
      e.recusouEm ||= agora;
      e.respondeuEm ||= agora;
      salvar();
      if (!jaRecusou) {
        await o.avisarKeller(`🚫 ${e.empresa} pediu para não receber mais mensagens:\n\n"${texto}"\n\n📞 ${contato}\nMarquei: nunca mais mando prospecção para esse número.`);
      }
      return;
    }
    const primeira = !e.respondeuEm;
    if (e.status !== "recusou") e.status = "respondeu";
    e.respondeuEm ||= agora;
    const kellerConversando = e.kellerFalouEm && agora - e.kellerFalouEm < 12 * 60 * 60 * 1000;
    const avisarDeNovo = !kellerConversando && (!e.avisoEm || agora - e.avisoEm > 60 * 60 * 1000);
    if (!primeira && !avisarDeNovo) return salvar();
    e.avisoEm = agora;
    salvar();
    const quem = nome && semAcento(nome) !== semAcento(e.empresa) ? `${e.empresa} (${nome})` : e.empresa;
    await o.avisarKeller(
      `📩 ${quem} respondeu a prospecção${primeira ? "" : " de novo"}:\n\n"${texto || "(mandou um arquivo/áudio)"}"\n\n📞 ${contato}\n${RODAPE_RESPOSTA}`
    );
    if (o.notificarCelular) await o.notificarCelular(`${e.empresa} respondeu`, texto || "(arquivo/áudio)");
  }

  // O Keller escreveu na conversa de um lead: para de repetir avisos dessa conversa.
  function kellerFalou(numeros) {
    const achado = leadDe(numeros);
    if (!achado) return false;
    achado.e.kellerFalouEm = Date.now();
    salvar();
    return true;
  }

  // Garante as chaves de criptografia do contato pelo número; se o WhatsApp recusar pelo número,
  // busca pelo LID e grava a mesma sessão no endereço do número (a sessão é por aparelho da pessoa).
  async function prepararChavesPeloLid(jid, lid) {
    const s = o.sock();
    if (!s?.assertSessions || !s?.getUSyncDevices || !s?.authState?.keys) return false;
    const usuario = (x) => String(x).split("@")[0].split(":")[0];
    const pn = usuario(jid);
    const lu = usuario(lid);
    let aparelhos = [];
    try {
      aparelhos = (await s.getUSyncDevices([jid], false, false)).map((d) => d.device || 0);
    } catch {}
    if (!aparelhos.length) aparelhos = [0];
    const end = (u, d) => `${u}.${d || 0}`;
    const chaves = s.authState.keys;
    const tem = await chaves.get("session", aparelhos.map((d) => end(pn, d)));
    if (aparelhos.every((d) => tem[end(pn, d)])) return false; // já tem sessão pelo número
    try {
      await s.assertSessions(aparelhos.map((d) => `${pn}${d ? ":" + d : ""}@s.whatsapp.net`), false);
      return false; // o WhatsApp entregou pelo número
    } catch (e) {
      if (!/bad-request/i.test(String(e?.message))) throw e;
    }
    let lidAparelhos = [];
    try {
      lidAparelhos = (await s.getUSyncDevices([lid], false, false)).map((d) => d.device || 0);
    } catch {}
    if (!lidAparelhos.length) lidAparelhos = [0];
    await s.assertSessions(lidAparelhos.map((d) => `${lu}${d ? ":" + d : ""}@lid`), true);
    const doLid = await chaves.get("session", lidAparelhos.map((d) => end(lu, d)));
    const copia = {};
    for (const d of lidAparelhos) if (doLid[end(lu, d)]) copia[end(pn, d)] = doLid[end(lu, d)];
    if (!Object.keys(copia).length) throw new Error("não consegui as chaves do contato nem pelo LID");
    await chaves.set({ session: copia });
    return true;
  }

  // Devolve para a fila as empresas que deram "erro" no envio (não as sem WhatsApp, nem as que já receberam).
  function repetirErros() {
    const p = estado();
    if (!p) return { erro: "Motor ainda iniciando." };
    const voltaram = [];
    const liberadas = [];
    for (const [chave, e] of Object.entries(p.enviados)) {
      if (e.status !== "erro") continue;
      if (p.fila.some((f) => f.chave === chave)) continue;
      delete p.enviados[chave];
      if (!e.texto) { liberadas.push(e.id); continue; } // erro antigo sem texto: libera para a busca mandar de novo
      p.fila.push({ id: e.id, empresa: e.empresa, numero: e.numero, chave, texto: e.texto, criadoEm: e.criadoEm || Date.now() });
      voltaram.push(e.id);
    }
    if (voltaram.length || liberadas.length) salvar();
    return { voltaram, liberadas, ...resumo() };
  }

  // Tira empresas da fila (não manda), pelo id.
  function removerDaFila(ids) {
    const p = estado();
    if (!p) return { erro: "Motor ainda iniciando." };
    const alvo = new Set((ids || []).map(String));
    const antes = p.fila.length;
    const removidos = p.fila.filter((f) => alvo.has(f.id)).map((f) => f.id);
    p.fila = p.fila.filter((f) => !alvo.has(f.id));
    if (p.fila.length !== antes) salvar();
    return { removidos, ...resumo() };
  }

  function ligar(on) {
    const p = estado();
    if (!p) return { erro: "Motor ainda iniciando." };
    p.ligado = !!on;
    if (on) { p.falhasSeguidas = 0; delete p.pausadoPorErro; p.proximoEm = null; }
    salvar();
    return resumo();
  }

  function detalheErro(e) {
    let data = null;
    try { data = e?.data === undefined ? null : JSON.parse(JSON.stringify(e.data, (k, v) => (v && v.type === "Buffer" ? "[buffer]" : v))); } catch { data = String(e?.data); }
    return { mensagem: String(e?.message || e).slice(0, 300), status: e?.output?.statusCode ?? null, data };
  }

  async function testarNumero(numero, opc = {}) {
    const n = normalizarCelular(numero);
    if (!n) return { erro: "número inválido" };
    if (!o.estaConectado()) return { erro: "WhatsApp não conectado" };
    const s = o.sock();
    const r = { numero: n, passos: [] };
    let jid = o.paraJid(n);
    try {
      const [w] = (await s.onWhatsApp(jid)) || [];
      r.passos.push({ passo: "onWhatsApp", ok: true, existe: !!w?.exists, jid: w?.jid || null, lid: w?.lid || null });
      if (w?.jid) jid = w.jid;
      if (opc.usarLid && w?.lid) jid = w.lid;
    } catch (e) { r.passos.push({ passo: "onWhatsApp", ok: false, ...detalheErro(e) }); }
    r.jidUsado = jid;
    let aparelhos = [];
    try {
      const d = await s.getUSyncDevices([jid], false, false);
      const srv = jid.endsWith("@lid") ? "lid" : "s.whatsapp.net";
      aparelhos = d.map((x) => x.wireJid || `${x.user}${x.device ? ":" + x.device : ""}@${x.server || srv}`);
      r.passos.push({ passo: "aparelhos", ok: true, aparelhos: d });
    } catch (e) { r.passos.push({ passo: "aparelhos", ok: false, ...detalheErro(e) }); }
    try {
      const jids = aparelhos.length ? aparelhos : [jid];
      const novo = await s.assertSessions(jids, true);
      r.passos.push({ passo: "chaves", ok: true, buscou: novo, jids });
    } catch (e) { r.passos.push({ passo: "chaves", ok: false, ...detalheErro(e) }); }
    return r;
  }

  // Para o time (com chave): motivo dos erros, sem texto das mensagens.
  function diagnostico() {
    const p = estado();
    if (!p) return null;
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    return {
      ...resumo(),
      falhasSeguidas: p.falhasSeguidas || 0,
      pausadoPorErro: p.pausadoPorErro ? { ...p.pausadoPorErro, em: iso(p.pausadoPorErro.em) } : null,
      ultimoErro: p.ultimoErro ? { ...p.ultimoErro, em: iso(p.ultimoErro.em) } : null,
      erros: Object.values(p.enviados).filter((e) => e.status === "erro").map((e) => ({ id: e.id, empresa: e.empresa, erro: e.erro || null, em: iso(e.em) })),
      fila: p.fila.map((f) => ({ id: f.id, empresa: f.empresa, tentativas: f.tentativas || 0, ultimoErro: f.ultimoErro || null })),
    };
  }

  function comando(arg) {
    const p = estado();
    if (!p) return "Motor ainda iniciando.";
    const a = semAcento(arg).trim();
    if (["repetir", "reenviar", "repetir erros"].includes(a)) {
      const r = repetirErros();
      return `📤 ${r.voltaram.length} empresa(s) que deram erro voltaram para a fila e ${r.liberadas.length} foram liberadas para a próxima busca (na fila: ${r.naFila}).`;
    }
    if (["parar", "pausar", "desligar"].includes(a)) {
      p.ligado = false;
      salvar();
      return `📤 Envio automático de prospecção PAUSADO. Fila guardada (${p.fila.length}). Mande #prospeccao ligar para voltar.`;
    }
    if (["ligar", "voltar", "continuar"].includes(a)) {
      ligar(true);
      return "📤 Envio automático de prospecção LIGADO (seg a sex, 8h às 18h).";
    }
    const r = resumo();
    const todos = Object.values(p.enviados);
    const resp = todos.filter((e) => e.status === "respondeu").length;
    const rec = todos.filter((e) => e.status === "recusou").length;
    const ultimas = todos
      .filter((e) => e.respondeuEm)
      .sort((x, y) => y.respondeuEm - x.respondeuEm)
      .slice(0, 5)
      .map((e) => `• ${e.empresa} — ${e.status === "recusou" ? "não quer" : "respondeu"}`);
    return (
      `📤 *Prospecção automática* ${r.ligado ? "ligada" : "PAUSADA"}\n` +
      `Hoje: ${r.enviadosHoje}/${r.limite} · Na fila: ${r.naFila}\n` +
      `Total enviadas: ${todos.filter((e) => e.enviadoEm).length} · Responderam: ${resp} · Não querem: ${rec}\n` +
      (ultimas.length ? `\nÚltimas respostas:\n${ultimas.join("\n")}\n` : "") +
      `\n#prospeccao parar → pausa · #prospeccao ligar → volta`
    );
  }

  return { colocarNaFila, listaPublica, resumo, passo, tratarResposta, kellerFalou, comando, leadDe, repetirErros, ligar, diagnostico, testarNumero, removerDaFila };
}

function registrarProspeccao(app, envio, chaveDoTimeOk, base = "/prospeccao") {
  app.post(base + "/enviar", (req, res) => {
    if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
    const b = req.body || {};
    const itens = Array.isArray(b.itens) ? b.itens : Array.isArray(b) ? b : [b];
    if (!itens.length || itens.length > 100) return res.status(400).json({ erro: "Mande de 1 a 100 itens." });
    const r = envio.colocarNaFila(itens);
    if (r.erro) return res.status(503).json(r);
    res.json({ ok: true, ...r });
  });

  // Público (o app lê do navegador): só id, empresa, data e situação. Sem telefone nem texto.
  app.options(base + "/enviados", (req, res) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" });
    res.sendStatus(204);
  });
  // Diagnóstico e controle (com a chave do time).
  app.get(base + "/diagnostico", (req, res) => {
    if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
    const d = envio.diagnostico();
    if (!d) return res.status(503).json({ erro: "Motor ainda iniciando." });
    res.json(d);
  });
  // Testa um número passo a passo SEM mandar mensagem (onWhatsApp, aparelhos, chaves de criptografia).
  app.post(base + "/testar", async (req, res) => {
    if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
    res.json(await envio.testarNumero(req.body?.numero, { usarLid: !!req.body?.usarLid }));
  });

  app.post(base + "/controle", (req, res) => {
    if (!chaveDoTimeOk(req)) return res.status(401).json({ erro: "Chave do time inválida." });
    const acao = String(req.body?.acao || "");
    let r;
    if (acao === "parar") r = envio.ligar(false);
    else if (acao === "ligar") r = envio.ligar(true);
    else if (acao === "repetir_erros") r = envio.repetirErros();
    else if (acao === "remover") r = envio.removerDaFila(req.body?.ids);
    else return res.status(400).json({ erro: "acao: parar | ligar | repetir_erros | remover" });
    if (r.erro) return res.status(503).json(r);
    res.json({ ok: true, ...r });
  });

  app.get(base + "/enviados", (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "no-store");
    const l = envio.listaPublica();
    if (!l) return res.status(503).json({ erro: "Motor ainda iniciando." });
    res.json(l);
  });
}

module.exports = { criarEnvioProspeccao, registrarProspeccao, _teste: { normalizarCelular, chaveNumero, eRecusa, montarTexto, dentroDoHorario, horaSP, LIMITE_DIA: LIMITE_PADRAO } };
