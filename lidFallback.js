/**
 * Usado pelo Baileys corrigido (scripts/patch-baileys.js): quando o WhatsApp recusa ("bad-request")
 * as chaves de criptografia pelo número, busca as mesmas chaves pelo LID do contato e grava a sessão
 * no endereço do número. Assim o motor continua mandando PELO NÚMERO (a conversa aparece com o número
 * no celular do Keller) e os reenvios ("Aguardando mensagem") também funcionam.
 */
function decodificar(jid) {
  const [u, server] = String(jid).split("@");
  const [user, dev] = u.split(":");
  return { user, device: Number(dev || 0), server };
}

function criarLidFallback({ sock, cache = new Map(), log = console } = {}) {
  async function lidDe(user, me) {
    const meUser = me?.id ? decodificar(me.id).user : null;
    if (user === meUser && me?.lid) return decodificar(me.lid).user;
    if (cache.has(user)) return cache.get(user);
    const s = sock();
    const [r] = (await s.onWhatsApp(`${user}@s.whatsapp.net`)) || [];
    const lid = r?.lid ? decodificar(r.lid).user : null;
    if (lid) cache.set(user, lid);
    return lid;
  }

  async function fallback(jids, { keyQuery, inject, keys, me }) {
    const pares = [];
    for (const j of jids) {
      const d = decodificar(j);
      if (d.server !== "s.whatsapp.net") continue;
      const lid = await lidDe(d.user, me);
      if (lid) pares.push({ d, lid });
    }
    if (!pares.length) throw new Error("bad-request (sem LID para buscar as chaves)");
    await inject(await keyQuery(pares.map((p) => `${p.lid}${p.d.device ? ":" + p.d.device : ""}@lid`)));
    const doLid = await keys.get("session", pares.map((p) => `${p.lid}.${p.d.device}`));
    const copia = {};
    for (const p of pares) {
      const v = doLid[`${p.lid}.${p.d.device}`];
      if (v) copia[`${p.d.user}.${p.d.device}`] = v;
    }
    if (!Object.keys(copia).length) throw new Error("bad-request (o LID também não trouxe as chaves)");
    await keys.set({ session: copia });
    log.log?.(`🔑 Chaves buscadas pelo LID para ${Object.keys(copia).length} aparelho(s).`);
    return true;
  }

  return { fallback, cache };
}

module.exports = { criarLidFallback, decodificar };
