# Motor de WhatsApp — Keller IA

Atendente de IA no WhatsApp do Keller + envio automático pro Painel de Leads.

## O que ele faz

- **Responde sozinho** quem chama, 24h, com os dados de `empresas/keller-ia.json`
  e com tudo o que o Keller já ensinou. Entende áudio (transcreve) e responde no
  idioma do cliente.
- **Chama o Keller quando não sabe**: diz ao cliente que vai verificar (sem nunca
  citar o Keller) e manda a pergunta na conversa do Keller com ele mesmo ("Você"),
  com um código (#ABC).
- **Aprende**: o Keller responde arrastando a pergunta pro lado (ou escrevendo
  `#ABC resposta`, ou direto na conversa do cliente). O motor repassa ao cliente e
  guarda a resposta pra próximas vezes.
- **Conversa com todo mundo**, inclusive família e amigos (sem inventar nada sobre o
  Keller). Se o Keller digitar numa conversa, o atendente fica quieto nela por 2h.
  Grupos nunca são respondidos.
- **Comandos** (na conversa do Keller com ele mesmo): `#ajuda`, `#status`,
  `#aprendido`, `#ensinar pergunta | resposta`, `#esquecer pergunta`,
  `#ignorar número`, `#liberar número`, `#desligar`, `#ligar`.

## Pedidos de alteração em sistemas (time de agentes)

- Clientes cadastrados com `#cliente 14999999999 | Empresa | Sistema` podem pedir
  alterações no sistema pelo WhatsApp. O atendente entende o pedido e registra.
- O agente **Mecânico** (tarefa agendada) lê os pedidos em `GET /time/alteracoes`,
  faz a mudança, publica uma versão de TESTE e manda o link pro cliente
  (`POST /time/alteracoes/:id` com `mensagemCliente`, `linkTeste`, `status`).
- O cliente aprova pelo WhatsApp → o pedido vira `aprovado` → o Mecânico publica
  no app oficial. O app oficial nunca muda sem a aprovação do cliente.
- O que não for simples (função nova, cobrança, dúvida) o Mecânico manda pro Keller
  (`escalarKeller`). A resposta do Keller volta pro pedido, não direto pro cliente.
- Essas rotas exigem o cabeçalho `x-time-key` (a chave fica só na tarefa do time;
  no código fica só o hash dela).
- Comandos: `#cliente`, `#cliente remover número`, `#clientes`, `#pedidos`.
- `GET /time/pendencias` (`x-time-key`): perguntas de clientes esperando o Keller (código, nome,
  contato, telefone, pergunta). O Plantonista usa pra avisar o Keller com nome, telefone e pergunta.
- Quando o WhatsApp esconde o número (conversa `@lid`), o motor guarda o telefone verdadeiro que vem junto
  da mensagem (`senderPn`) ou da agenda de contatos, em `ajustes.telefones`, e mostra nos avisos.

### Modo "Keller aprova" (cliente com `modo: "keller"`)

- Cadastro: `POST /time/clientes` com `{ numero, cliente, sistema, obs, modo: "keller" }`.
- O motor **nunca responde** no chat desse cliente: o Keller conversa normal.
- O motor só lê a conversa (cliente + falas do Keller; áudio é transcrito). Quando ela
  assenta (4 min sem mensagem nova), a IA vê se o cliente pediu mudança nos sistemas.
  Se pediu, vira pedido (`aprovador: "keller"`) e o Keller recebe o aviso
  (pode cancelar com `#cancelar ALT-xxx`).
- O Mecânico faz no TESTE e manda `POST /time/alteracoes/:id` com `status: "em_teste"`,
  `linkTeste` e `mensagemKeller` → chega pro Keller "Pronto para você aprovar (#COD)".
- Keller arrasta e responde **OK** → `aprovado` → o Mecânico publica no oficial e avisa
  com `mensagemKeller` (status `publicado`). Qualquer outra resposta = ajuste (volta pra `novo`).
- Nesses pedidos o motor recusa `mensagemCliente` (o cliente não recebe nada do motor).

### Clientes de documentos (`tipo: "documentos"`)

- Cadastro: `POST /time/clientes` com `{ numero, cliente, sistema, obs, modo: "keller", tipo: "documentos" }`.
- Funciona como o modo "Keller aprova", mas a IA procura pedidos de **preencher/atualizar/enviar documentos**
  (carta, autorização, formulário, declaração), **perguntas escritas** (dados, produtos, C.A., prazos) e pedidos de
  **escrever um texto**, não mudanças em apps. O texto do pedido começa com `Documento:`, `Pergunta:` ou `Texto:`.
- A conversa desses clientes (últimas 20 falas, até 7 dias) fica guardada na memória criptografada, então um reinício
  não perde mensagem; o que ficou sem analisar é analisado 1 min depois de subir. O time lê em
  `GET /time/conversas/:numero` (`x-time-key`).
- Resposta escrita para o cliente: `POST /time/alteracoes/:id` com `status: "em_teste"`, `mensagemKeller` e
  `respostaCliente`. O Keller vê o texto exato no pedido de aprovação; quando ele responde **OK**, o próprio motor manda
  esse texto no WhatsApp do cliente (e põe `publicado`, ou deixa `aprovado` se o histórico tem nota `RASCUNHO:` de e-mail
  ainda a enviar). Sem o OK, nada vai para o cliente.
- Arquivos e fotos que esse cliente manda ficam guardados criptografados em `config/arqTime_<ARQ-id>`
  (até 450 KB) e o código `ARQ-...` entra no texto do pedido. O time lê com `GET /time/arquivos/:id` (`x-time-key`).
- `GET /time/alteracoes` sem `?tipo=documentos` NÃO lista pedidos de documentos (o Mecânico não vê); com `?tipo=documentos` lista só eles.
- Os pedidos levam `tipo: "documentos"` e são do **Secretário de Documentos** (tarefa agendada), não do Mecânico:
  ele preenche, deixa rascunho no Gmail, manda `status: "em_teste"` + `mensagemKeller` → Keller responde OK →
  `aprovado` → ele envia o e-mail e põe `publicado`.

## Caixa Livre — Pix automático (`caixa.js`)

- App: `apps/caixa-livre` do site (autoatendimento de supermercado).
- `POST /caixa/conectar` `{ token, nome }`: confere o Access Token do Mercado Pago do mercado (`/users/me`),
  guarda criptografado em `config/caixa_<loja>` e devolve `{ loja, chave, conta }`. O token nunca volta ao app;
  a chave só fica guardada como hash. Reenviar com `loja`+`chave` troca o token e gera chave nova.
- `POST /caixa/pix` `{ loja, chave, valor (centavos), ref, descricao }`: cria o Pix no Mercado Pago (vence em 30 min) e devolve o copia e cola.
- `POST /caixa/pix/status` e `POST /caixa/pix/cancelar` `{ loja, chave, id }`: só para pagamentos com `external_reference` `caixalivre_<loja>_...`.
- `POST /caixa/desconectar` `{ loja, chave }`: tira só o Mercado Pago (o registro continua, pro comprovante); com `tudo: true` apaga o registro.
- `POST /caixa/registrar` `{ nome[, loja, chave] }`: registra o totem sem Mercado Pago (limite de 5 por IP por dia); com loja+chave válidas só atualiza o nome.
- `POST /caixa/comprovante` `{ loja, chave, telefone, venda }`: manda o comprovante pelo WhatsApp conectado no motor. O texto é montado aqui num modelo fixo
  (sem texto livre). Limites: 3 por número a cada 30 min, 60/hora e 400/dia por loja, 1500/dia no total. Depois do envio o atendente da Keller IA
  fica 24 h sem responder aquela conversa (é cliente do mercado). `GET /caixa/whatsapp` diz se o WhatsApp está ligado.
- `POST /caixa/conferir` (corpo **text/plain** com JSON `{ loja, chave, itens:[{nome,qtd}], fotos:[até 3 JPEG em data URL] }`): câmera de conferência do
  Caixa Livre. Pergunta ao modelo de visão da Groq (`GROQ_MODELO_VISAO`, padrão `qwen/qwen3.8-27b`, mesma `GROQ_API_KEY` do atendente) se aparece
  na sacola algum produto fora da lista. Devolve `{ conferido, fora:[...], confianca, obs }`; só acusa com produto apontado e confiança média/alta.
  As fotos não são guardadas. Limite: 60 por hora e 600 por dia por loja.
- `POST /caixa/relatorio` `{ loja, chave, telefone, relatorio }`: relatório do dia (vendido, compras, Pix/cartão, 10 mais vendidos, avisos) no WhatsApp do dono, modelo fixo, até 6 por dia.
- CORS só para o site do Keller (e localhost:8765). Testes: `tests/caixa.test.js` (Mercado Pago e WhatsApp simulados).

## Plano grátis do Render

- A sessão do WhatsApp e o "caderno" do atendente ficam salvos no Firestore,
  **criptografados** (chave derivada de `SEGREDO_SESSAO` ou, se não existir, da
  `GROQ_API_KEY`). Reinício não pede QR code de novo.
  Se trocar a `GROQ_API_KEY` sem ter `SEGREDO_SESSAO`, vai pedir QR code uma vez.
- O motor se chama a cada 10 minutos (`RENDER_EXTERNAL_URL`) pra não dormir.
- O plano grátis dá 750 horas/mês por conta: dá pra 1 serviço ligado o mês todo.

## Variáveis no Render

- `GROQ_API_KEY` — obrigatória pro atendente (grátis em https://console.groq.com).
- `SEGREDO_SESSAO` — opcional, qualquer frase longa secreta.
- `API_KEY` — opcional, protege `/enviar` e `/auto-enviar`.
- `GROQ_MODELO` — opcional, troca o modelo de IA.

## Arquivos

- `index.js` — conexão, regras do atendente, servidor HTTP.
- `atendente.js` — instruções e chamadas à IA.
- `sessao.js` — login do WhatsApp salvo no Firestore.
- `memoria.js` — ensinamentos, pendências, pausas e números ignorados.
- `cofre.js` — criptografia.
- `firestore.js` — acesso ao banco.
- `prospeccao.js` — mensagem padrão pros leads.
- `contaExtra.js` — segundo WhatsApp só para prospecção de cliente (Duo Studio BK).
- `prospeccaoEnvio.js` — envio automático de prospecção (leads quentes do app de Prospecção).
- `tests/` — testes (`npm test`).

## Ponto Eletrônico (comprovante por WhatsApp)

- `POST /ponto/comprovante` com `{ empresa, marcacao }` — chamado pelo tablet do app
  `kellercamilodeoliveira-del.github.io/apps/ponto` a cada batida.
- O motor lê a batida direto no Firestore (`ponto_empresas/...`), só aceita batida feita
  nos últimos 15 minutos e só uma vez, gera o comprovante em PDF (`ponto.js`) e manda no
  WhatsApp do colaborador (campo `whatsapp` do código) e do gestor (`whatsappGestor` da empresa).

### Avisos de horário (tolerância) — `pontoAlertas.js`

- Horários de cada empresa no mapa `HORARIOS` (tolerância em minutos e o WhatsApp que recebe os avisos). Horários e tolerâncias são relidos a cada 10 min de `apps/ponto/horarios.json` do site, então mudar horário não precisa reiniciar o motor.
  Betolub: seg–sex 08:30 / 12:00 / 13:30 / 18:00, sáb 08:00 / 13:00, tolerância 10 min (saída do fim do dia 6 min), avisos no (14) 99111-2441.
- Na batida: avisa entrada ou volta do almoço depois do horário + tolerância, e saída (almoço ou fim do dia) antes do horário − tolerância.
- Passou a tolerância: avisa quem ainda não bateu a entrada e quem saiu para o almoço e não voltou (1 aviso por dia em cada horário).
- Feriado cadastrado no app = sem aviso. A equipe é aprendida pelas batidas (guardada criptografada no caderno); código apagado sai da lista.

## Vigia de Sistemas — `vigia.js` (DESLIGADO: `VIGIA_LIGADO = false` no index.js)

- Confere a cada 5 min se os sites da lista estão no ar. "No ar" = o servidor respondeu
  (qualquer código abaixo de 500); fora = sem resposta, mais de 20 s ou erro 5xx.
- Caiu (3 falhas seguidas): avisa na conversa do Keller com ele mesmo e no celular (ntfy,
  se o `#aviso` estiver ligado). Voltou: avisa de novo com o tempo que ficou fora.
- Comandos: `#vigia` (situação agora), `#vigiar https://site.com.br Nome`, `#desvigiar nome`.
- Lista e estado ficam no caderno (campo `vigia`, criptografado). Lista inicial em `SITES_PADRAO`.
- Página pra mostrar a clientes: `/vigia/painel` (dados em JSON: `/vigia`).
- O vigia não enxerga o próprio motor: quem cuida dele é o Plantonista do Motor.

## DuaPi.NFe — nota fiscal direto na Sefaz (`nfe.js`)

- App: `kellercamilodeoliveira-del.github.io/apps/nfe` (repositório do site). O motor faz a parte da Sefaz.
- Sem serviço pago: XML, assinatura e envio pela biblioteca `node-sped-nfe` (MIT); DANFE por `node-sped-pdf` (MIT).
  O `nfe.js` ajusta uma linha do `node-sped-pdf` ao iniciar (protocolo no DANFE e fuso de Brasília).
- Empresa criada pelo Keller: `#nfe nova Nome` → código + senha. `#nfe empresas`, `#nfe senha código`.
- Certificado A1: aceito em qualquer formato de .pfx, regravado em 3DES (OpenSSL 3 lê sem "legacy"),
  guardado criptografado em `config/nfe-emp-<id>`. Notas autorizadas (nfeProc) em `config/nfe-xml-<id>-<chave>`.
- Rotas (`Authorization: Bearer <token>` do `/nfe/login`): `/nfe/eu`, `/nfe/dados`, `/nfe/certificado`, `/nfe/sefaz`,
  `/nfe/emitir`, `/nfe/ambiente`, `/nfe/senha`, `/nfe/nota/:chave/xml|pdf`, `/nfe/nota/:chave/cancelar|whatsapp`.
- Começa em homologação; produção só depois de 1 nota de teste autorizada. Versão 1: Simples Nacional e MEI.
- Se o cliente informar WhatsApp, o motor manda o DANFE (PDF) e o XML pra ele.

## Prospecção automática — `prospeccaoEnvio.js` (desde 06/12/2026)

- Quem chama: a tarefa agendada "Prospecção da região – oficinas, transporte e estoque" (seg a sáb 7h41), depois de gravar as empresas novas no app `apps/prospeccao` do site.
- `POST /prospeccao/enviar` (cabeçalho `x-time-key`) com `{ id, empresa, numero, texto }` ou `{ itens: [ ... ] }` (até 100). Responde `aceitos`, `recusados` (com o motivo), `naFila`, `enviadosHoje`, `vagas`, `limite`.
- Regras: só celular do Brasil (DDD + 9 + 8 dígitos); nunca repete o número (compara DDD + últimos 8, com ou sem o 9) nem o id; recusa cliente de sistema (#cliente), número ignorado e o próprio número do Keller; até **50 por dia**; seg a sex, 8h às 18h (Brasília); fila com intervalo aleatório de 6 a 14 min (o primeiro do dia sai 1 a 8 min depois das 8h). Antes de mandar, confere se o número tem WhatsApp (senão fica `sem_whatsapp`). Se o texto não tiver, o motor acrescenta "Se não fizer sentido para vocês, é só me avisar que não mando mais."
- `GET /prospeccao/enviados` (público, CORS liberado, sem telefone nem texto): `enviados` [{ id, empresa, status = enviado | respondeu | recusou | sem_whatsapp | erro, enviadoEm, respondeuEm }], `fila` [{ id, empresa, criadoEm }] e o resumo. O app mostra "Mensagem enviada automaticamente em <data>".
- Resposta de lead: NÃO entra no atendente nem vira pedido do Mecânico. O motor junta as mensagens seguidas (20 s) e avisa o Keller: "📩 <empresa> respondeu a prospecção" com o texto, o telefone e o wa.me (e toca no celular se o #aviso estiver ligado). Avisa de novo no máximo 1 vez por hora, e não avisa mais enquanto o Keller estiver conversando com o lead (12 h desde a última fala dele). Recusa ("não", "parar", "sem interesse"…) = "🚫 <empresa> pediu para não receber mais mensagens" e status `recusou`.
- Comandos: `#prospeccao` (hoje, fila, quem respondeu), `#prospeccao parar`, `#prospeccao ligar`.
- Dados no caderno (campo `prospeccao`, criptografado).

## Conta extra: WhatsApp da Duo Studio BK (desde 10/12/2026) — `contaExtra.js`

- Segundo WhatsApp no mesmo motor, **só para a prospecção da Duo Studio BK** (cliente da Keller IA), número (14) 99659-6289. Sem atendente: só manda a fila e avisa quando um lead responde.
- Conectar: a Duo abre `/contas/duo/conectar?t=<token>` (o token fica com o Keller; no código só o sha256), toca em "Gerar código" e digita no WhatsApp (Aparelhos conectados > Conectar com número de telefone). Também: `POST /contas/duo/parear` com `x-time-key`.
- Situação: `GET /contas/duo/status` (x-time-key ou token).
- Fila: as mesmas rotas da prospecção do Keller com o prefixo `/contas/duo/prospeccao` (`/enviar`, `/enviados` público, `/controle`, `/diagnostico`, `/testar`). Limite **30 por dia**, seg a sex 8h–18h; linha final "Se não fizer sentido para vocês, é só avisar que não mandamos mais."
- Login salvo em `config/waSessao_duo0..7`; fila em `config/conta_duo` (criptografados). Só liga sozinho no início se já tiver login salvo.
- Lead que responde: aviso na conversa da Duo com ela mesma ("Você"), com o nome da empresa e a mensagem inteira. Problemas (fila pausada, aparelho desconectado) vão também para o Keller.
- App: https://kellercamilodeoliveira-del.github.io/apps/prospeccao-duostudio/ lê `/contas/duo/prospeccao/enviados`.

## Prospecção: quando o WhatsApp recusa envios (08/12/2026)

- Se o WhatsApp recusar 3 envios seguidos, o motor PAUSA a fila inteira (as empresas continuam na fila, não viram "erro")
  e avisa o Keller no WhatsApp e no celular com o motivo. Para voltar: `#prospeccao ligar`.
- `#prospeccao repetir` (ou POST /prospeccao/controle {"acao":"repetir_erros"}) devolve para a fila as que deram erro.
- GET /prospeccao/diagnostico (x-time-key): motivo de cada erro, fila com tentativas, pausa e último erro.
- POST /prospeccao/controle (x-time-key) com {"acao": "parar" | "ligar" | "repetir_erros"}.
- Desde 08/12/2026 o WhatsApp recusa ("bad-request") buscar as chaves de criptografia de contato NOVO pelo número
  (5514...@s.whatsapp.net). Pelo LID a conversa aparece como "Usuário desconhecido" no celular do Keller,
  e ele quer ver o número. Então o motor busca as chaves pelo LID, grava a mesma sessão no endereço do número e
  MANDA PELO NÚMERO (igual antes). Mandar pelo LID só com `permitirLid = true` no caderno (desligado). POST /prospeccao/testar {"numero", "usarLid"} (x-time-key) testa um número passo a passo SEM mandar mensagem.
- Correção geral (08/12/2026, tarde): o WhatsApp recusa ("bad-request") as chaves pelo número até para os aparelhos do
  próprio Keller — os reenvios falhavam e o celular dele ficava "Aguardando mensagem". `scripts/patch-baileys.js`
  (postinstall e ao iniciar) faz o `assertSessions` do Baileys chamar `lidFallback.js` nesse erro: busca as chaves pelo
  LID e grava a sessão no número. Tudo (atendente, Ponto, prospecção) continua mandando pelo número.

## Quadro de Tarefas (apps/tarefas)

- `POST /tarefas/aviso` com `{ equipe, tarefa, motivo, token }` (token = login Firebase de quem criou a tarefa).
- O motor lê a tarefa e a equipe no Firestore **com o login da pessoa** (as regras do Firebase decidem) e manda no
  WhatsApp do responsável: título, prazo, primeiro lembrete, quem criou, equipe e o link do quadro.
- O WhatsApp de cada pessoa fica em `os_oficinas/{equipe}.membros[].wa` (o Keller cadastra no painel do app).
- Um aviso por tarefa e responsável; no máximo 300 avisos por equipe por dia.
- `/tarefas/aviso` responde o que aconteceu (`{ enviado, motivo, nome }`: enviado, sem_whatsapp, sem_responsavel, equipe_bloqueada, whatsapp_desconectado…) e o app mostra na tarefa. O app manda o corpo como `text/plain` (sem pré-checagem do navegador).
- Se o WhatsApp não estiver na equipe (`membros[].wa`) e quem chamou for o administrador, o motor busca em `os_usuarios/{uid}.wa`.
- Lembretes com data e hora: `POST /tarefas/sincronizar` com `{ equipe, tarefa, token }` (o app chama sempre que a tarefa muda).
  O motor guarda os lembretes que faltam em `tarefasLembretes` (memória criptografada) e manda no WhatsApp do
  responsável na hora marcada (confere a cada 30 s). Tarefa concluída, apagada ou lembrete marcado = cancelado.
- Elogios: `POST /tarefas/elogio` com `{ equipe, tarefa, elogio, token }`. O motor acha o elogio (joinha, parabéns, mandou bem + texto) na tarefa e manda no WhatsApp de quem fez a tarefa, com o nome de quem elogiou. Não manda se a pessoa elogiou a própria tarefa.
- As mensagens levam o link do quadro e o passo a passo para instalar como aplicativo (Android e iPhone).
