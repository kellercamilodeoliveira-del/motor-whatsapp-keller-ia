/**
 * "Caderno" do atendente: o que o Keller ensinou, perguntas esperando resposta,
 * conversas pausadas e números que o atendente nunca responde.
 * Fica no Firestore (config/atendenteMemoria), criptografado, e em memória.
 */
const fsdb = require("./firestore");

const DOC = process.env.MEMORIA_DOC || "config/atendenteMemoria";
const CAMPOS = ["conhecimento", "pendencias", "pausas", "ajustes", "apresentados", "enviadas", "sistemas", "alteracoes", "pontoEquipe", "pontoAvisos", "vigia", "conversas", "prospeccao", "tarefasLembretes"];

async function carregarMemoria(cofre) {
  const dados = {
    conhecimento: [], // [{ p, r, em }]
    pendencias: {}, // codigo -> { jid, nome, pergunta, criadaEm, alertaId }
    pausas: {}, // jid -> ate (ms)
    ajustes: { ativo: true, ignorar: [] }, // ignorar = só dígitos do número
    apresentados: {}, // jid -> quando a assistente se apresentou (ms); só se apresenta 1 vez por pessoa
    enviadas: {}, // id -> conteúdo das últimas mensagens de texto enviadas (pra reenviar se o celular pedir, mesmo após reinício)
    sistemas: {}, // número (só dígitos) -> { cliente, sistema, obs } — clientes que podem pedir alteração (#cliente)
    pontoEquipe: {}, // empresa -> código -> { nome, visto } (equipe aprendida pelas batidas, pros avisos de horário do Ponto)
    pontoAvisos: {}, // "empresa|dia|indice" -> quando o aviso de ausência foi feito
    vigia: {}, // Vigia de Sistemas: { sites: [{ nome, url }], estado: url -> { ok, falhas, caiuEm, ... }, apresentado }
    conversas: {}, // jid -> { linhas[], novas, nome, numero } — conversas dos clientes "Keller aprova" (sobrevivem a reinício)
    prospeccao: {}, // envio automático de prospecção: { ligado, fila[], enviados: chave -> {id, empresa, status, enviadoEm, ...}, proximoEm }
    tarefasLembretes: {}, // Quadro de Tarefas: "equipe|tarefa|lembrete" -> { quando (ms), wa, nome, texto }
    alteracoes: {}, // id -> pedido de alteração { jid, numero, nome, cliente, sistema, pedido, status, linkTeste, historico[], criadoEm, atualizadoEm }
  };

  if (cofre) {
    try {
      const doc = await fsdb.getDoc(DOC);
      for (const campo of CAMPOS) {
        if (doc && doc[campo]) {
          try {
            dados[campo] = cofre.decifrar(doc[campo]);
          } catch {
            console.error(`Não consegui ler "${campo}" da memória (segredo mudou?). Começando vazio.`);
          }
        }
      }
    } catch (erro) {
      console.error("Erro ao carregar memória do atendente:", erro.message);
    }
  }

  const sujos = new Set();
  let timer = null;
  function salvar(campo) {
    sujos.add(campo);
    if (!cofre || timer) return;
    timer = setTimeout(async () => {
      timer = null;
      const campos = {};
      for (const c of sujos) campos[c] = cofre.cifrar(dados[c]);
      sujos.clear();
      try {
        await fsdb.setCampos(DOC, campos);
      } catch (erro) {
        console.error("Erro ao salvar memória do atendente:", erro.message);
        for (const c in campos) salvar(c);
      }
    }, 3000);
  }

  return { dados, salvar };
}

module.exports = { carregarMemoria };
