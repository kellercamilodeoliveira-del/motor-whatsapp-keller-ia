/**
 * Correção no Baileys (08/12/2026): o WhatsApp passou a responder "bad-request" quando o motor
 * pede as chaves de criptografia de um contato PELO NÚMERO (…@s.whatsapp.net) — vale para contato
 * novo e até para os aparelhos do próprio Keller (por isso o celular dele ficava "Aguardando mensagem").
 * Pelo LID (…@lid) o WhatsApp entrega. Esta correção faz o assertSessions do Baileys, quando recebe
 * "bad-request", chamar config.lidFallback (lidFallback.js), que busca pelo LID e grava no número.
 * Roda no postinstall e também ao iniciar o motor (se o Render reinstalar, aplica de novo).
 */
const fs = require("fs");
const path = require("path");

const MARCA = "/* keller-lid-fallback */";
const ANTES = `            const result = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'encrypt',
                    type: 'get',
                    to: S_WHATSAPP_NET
                },
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: jidsRequiringFetch.map(jid => ({
                            tag: 'user',
                            attrs: { jid }
                        }))
                    }
                ]
            });
            await parseAndInjectE2ESessions(result, signalRepository);`;
const DEPOIS = `            ${MARCA}
            const kellerKeyQuery = (lista) => query({
                tag: 'iq',
                attrs: {
                    xmlns: 'encrypt',
                    type: 'get',
                    to: S_WHATSAPP_NET
                },
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: lista.map(jid => ({
                            tag: 'user',
                            attrs: { jid }
                        }))
                    }
                ]
            });
            try {
                const result = await kellerKeyQuery(jidsRequiringFetch);
                await parseAndInjectE2ESessions(result, signalRepository);
            }
            catch (kellerErro) {
                if (!config.lidFallback || !String(kellerErro?.message || '').includes('bad-request')) {
                    throw kellerErro;
                }
                await config.lidFallback(jidsRequiringFetch, {
                    keyQuery: kellerKeyQuery,
                    inject: (r) => parseAndInjectE2ESessions(r, signalRepository),
                    keys: authState.keys,
                    me: authState.creds?.me
                });
            }`;

function arquivo() {
  const base = path.dirname(require.resolve("@whiskeysockets/baileys/package.json"));
  return path.join(base, "lib", "Socket", "messages-send.js");
}

function aplicar() {
  try {
    const f = arquivo();
    const s = fs.readFileSync(f, "utf8");
    if (s.includes(MARCA)) return "ja-aplicado";
    if (!s.includes(ANTES)) return "nao-encontrado";
    fs.writeFileSync(f, s.replace(ANTES, DEPOIS));
    return "aplicado";
  } catch (e) {
    return "erro: " + e.message;
  }
}

if (require.main === module) console.log("patch-baileys:", aplicar());
module.exports = { aplicar };
