# painel-entrega-turbo — guia rápido para Claude Code

Painel que identifica pedidos com promessa de entrega expressa (ML: "entrega
em poucas horas" via lead_time; Shopee: modalidade Entrega Turbo, até 4h)
para Ricapet e Thapets, e exibe em tempo real numa TV no galpão de expedição.

Dono: Ricardo (`ricapetcomercio-eng`). Deploy: Vercel, projeto `ricapet1` (plano Hobby).

## Regras de trabalho (valem para todo agente, sempre)

1. **Analise antes de mexer.** Entenda o problema e monte um plano antes de
   modificar código. Mudança significativa só depois de verificar a
   arquitetura existente (este arquivo + as skills em `.claude/skills/`).
2. **Não invente regra de negócio.** Prazo, status, cálculo, permissão,
   critério de KPI: se não está documentado nem no código, pergunte ao
   Ricardo. Ao achar inconsistência, sinalize em vez de "consertar de
   passagem".
3. **Reaproveite o que existe.** Não substitua componente, tela ou função
   sem verificar se o existente já atende ao padrão do projeto
   (`ricapet-paineis` para tela; `ricapet-expedicao` para pedido/TV).
4. **Subagentes só com benefício real** — tarefas independentes que podem
   rodar em paralelo (ex.: revisão por design, código, acessibilidade e
   desempenho). Tarefa pequena ou sequencial: um agente só.
5. **Navegador se valida no navegador.** Comportamento de tela (clique,
   filtro, modal, celular, erro) se confirma com Playwright — skill
   `ricapet-testes`.
6. **Pronto só com evidência.** Antes de dizer "concluído", rode as
   verificações e mostre o resultado (comando + saída, prints, contagens).
   O que não deu para testar, diga o que é e como conferir.
7. **Nada vai para produção sem confirmação explícita do Ricardo.** Aqui,
   **merge em `main` já é deploy em produção** (a Vercel publica sozinha).
   Isso vale para merge de PR, push direto em `main` e `vercel deploy`/
   `vercel --prod` (que, além disso, nunca deve ser rodado a partir de
   checkout local — ver seção sobre deploy manual abaixo). Abra PR em
   rascunho e espere o ok. **Única exceção autorizada pelo Ricardo
   (07/10/2026, reconfirmada em 10/10/2026):** a rotina de hora em hora do
   coordenador pode mergear PRs da equipe de agentes que passem na revisão
   automática (sem conflito, checks verdes, sem segredo/dado real, sem
   aumento de CPU/chamadas de API, sem lógica pesada em `dashboard-data.js`,
   sem apagar dado, sem erro de sintaxe, sem contradizer este arquivo). Fora
   dessa rotina, nenhum agente mergeia nada. Rotas que gravam em produção (backfill,
   migração, `?tipo=...` de correção) seguem a mesma regra: só o Ricardo
   roda.

### Quanto processo usar (pelo tamanho da mudança)

| Tamanho | Exemplos | Fluxo |
|---|---|---|
| **Pequena** | texto, cor, ajuste de 1 tela, nit, doc | implementa → testa (fumaça `ricapet-testes`) → revisão |
| **Média** | tela nova ou aba nova, filtro/KPI novo, correção de bug com regra conhecida | plano → implementa → Playwright (comportamento) → `code-review` → verificação com evidência |
| **Grande** | mexe em `api/collect.js`, gravação no banco, coleta/throttle, controle de acesso, Ponto (registro legal), várias telas, nova rota | plano (pergunta o que for regra) → subagentes se houver partes independentes → implementa → Playwright + `chamar_api.mjs` → auditoria → `code-review` → verificação → **deploy só com ok explícito** (regra 7) |

Na dúvida entre dois tamanhos, use o maior. Auditoria: o `audit-suite`
instalado foi escrito para outro projeto (Rust/Tauri/React); neste repo
use só as lentes que se aplicam — `audit-as-a11y-eng`, `audit-as-ux-eng`,
`audit-as-design-eng`, `audit-as-perf-eng`, `audit-as-prod-readiness`,
`audit-as-repo-maintainer` e `audit-as-structural-eng`. Não rode o
`full-audit` (inclui lentes de Rust/React que não existem aqui) nem em
mudança pequena/média.

## Restrição de design nº 1: orçamento de CPU do plano Hobby

Isso guia praticamente toda decisão de arquitetura no repo — qualquer
mudança que aumente frequência de chamadas ou processamento pesado precisa
levar isso em conta:

- Limite: 4h de Fluid Active CPU por 30 dias (Vercel Hobby).
- Em set/2026 o projeto estava consumindo ~3h04m/4h (76,7%) — quase no limite.
  `painel-entrega-turbo` sozinho é ~99,7% de todo o uso da conta `ricapet1`.
- Causa: um scheduler externo (cron-job.org, ver abaixo) bate em `/api/collect`,
  e cada tipo de dado dentro dela roda em intervalos próprios (throttle
  interno) para não desperdiçar CPU. Medido em produção (log
  `[collect-timing]`, ver `medirTempo` em `api/collect.js`): Flex ~2s por
  execução, Todos ML ~1s — como o Flex roda muito mais vezes que os outros,
  ele é de longe o maior custo (frequência importa mais que custo por
  chamada aqui).
- Mitigações aplicadas:
  - cron-job.org restrito a **6h-18h, segunda a sábado** (72h/semana ativas
    em vez de 168h/semana) — redução estimada de ~57%.
  - Throttle do Flex alargado de 2 para **5 min** (`INTERVALO_MINIMO_MS` em
    `api/collect.js`) — é o bloco que mais pesa, então o que mais economiza,
    mas em troca a TV fica com até 5 min de atraso (era ~2 min). Trade-off
    aceito deliberadamente pelo dono do projeto.
- Se o consumo real (Vercel → Usage → Fluid Active CPU) continuar alto depois
  dessas duas mudanças, o próximo candidato é alargar "Todos os pedidos"
  (BI/Desempenho) — não é usado em tempo real, sobra folga ali. **Feito em
  dez/2026** (ver abaixo).
- **Dez/2026: a conta estourou o limite do Hobby e a Vercel desligou todos
  os sites (402 DEPLOYMENT_DISABLED)** — o Ricardo passou para o plano Pro.
  Reduções aplicadas logo depois: "Todos os pedidos" ML de 5 para **10 min**,
  reagregação do BI de 1h para **6h**, busca da TV (`tv.html`) de 20s para
  **60s** e do painel (`index.html`) de 30s para **60s** (o dado só muda a
  cada ~5 min, então buscar mais rápido não mostrava nada novo).
- `/api/dashboard-data.js` (consumido pelo frontend) é, por design, CPU quase
  zero — só lê dado já pronto do banco. **NUNCA colocar lógica pesada ali.**

## Restrição de design nº 2: cota de leituras do Turso

- O Turso cobra por **linha percorrida** por consulta, não por consulta. Em
  26/10/2026 a conta chegou a 503,7M linhas lidas em 30 dias, acima dos 500M
  do plano grátis, e o Turso **bloqueou todas as leituras**: TV, painel,
  ponto, bipagem e coleta pararam das ~23h às 10h30 de 27/10. O Ricardo
  passou a conta para o plano **Developer** (US$ 5,99/mês, 2,5B linhas/mês,
  "Overages off": se passar da cota, bloqueia de novo em vez de cobrar).
- Correções aplicadas logo depois (decisão do Ricardo, 27/10/2026):
  - `listarRecentes` (`lib/historicoFlex.js`) e `listarRecentesTurbo`
    (`lib/historicoTurboLive.js`) ganharam o mesmo teto de 15 dias do "ML
    geral"/"Shopee geral". O `OR categoria = 'aguardando'` sem teto impedia o
    índice de data, e cada chamada varria a tabela inteira (`SCAN` → `SEARCH`
    no plano da consulta). Pedido "aguardando" há mais de 15 dias sai da TV e
    da reverificação.
  - Gráficos do Dashboard (`carregarAnalytics` em `public/index.html`, que lê
    o mês inteiro de `historico_todos`) atualizam sozinhos a cada **10 min**,
    não a cada 1 min. Os números ao vivo atualizam a cada 60s (só leem
    `kv_simples`, 1 linha por chave).
- Ao escrever consulta nova: sempre filtrar primeiro por uma coluna com
  índice (`date_created_ts`, chave primária) e nunca deixar um `OR` com
  coluna sem índice no nível de cima do `WHERE`. Ao criar polling no
  navegador, pensar em quantas linhas cada chamada lê × quantas telas ficam
  abertas o dia todo.

## Fluxo de dados

```
cron-job.org (externo, restrito a 6h-18h seg-sáb)
   │  GET /api/collect?secret=CRON_SECRET  (chamada a cada 1 min, mas o
   │  próprio endpoint só faz trabalho de verdade a cada 5 min - ver throttles)
   ▼
api/collect.js  ──► chama API do Mercado Livre + Shopee, processa em lotes
   │                 paralelos, grava resultado pronto no Turso (SQLite cloud)
   ▼
Turso (kv_simples + tabelas de histórico)
   ▲
   │  leitura simples (CPU ~zero)
api/dashboard-data.js
   ▲
   │  fetch a cada 60s (tv.html e index.html)
public/tv.html (TV da expedição)  +  public/index.html (painel operacional)
```

Throttles internos em `api/collect.js` (constantes no topo do arquivo):

| Dado | Intervalo mínimo | Motivo |
|---|---|---|
| Pedidos Flex (ML, tempo real p/ TV) | 5 min (era 2 min) | é o que a TV mostra ao vivo, mas também o maior custo de CPU |
| "Todos os pedidos" ML (BI/dashboard) | 10 min (era 5) | não precisa do ritmo do Flex |
| Shopee | 15 min | cota limitada do proxy Fixie (IP fixo) |
| Devoluções | 30 min | mudam devagar |
| Conferência de entrega (pedidos já bipados, últimos 7 dias) | 1 h | antes ninguém conferia a entrega depois da bipagem (ver Status dos Pedidos). Cada parte tem teto de tempo (Flex 3s, ML 4s, Shopee 2,5s por loja, "quem bipou" 5s) — a 1ª rodada sem teto na Shopee levou ~45s |
| Lucro por venda: custos do mês no Omie (contas pagas, mês atual e anterior) | 1x/dia por mês × conta (confere a cada 10 min) | teto de 8s, 1 combinação por rodada |
| Anúncios ativos ML + Shopee (Lucratividade) | 1 passada/dia, em partes (confere a cada 10 min, teto 8s) | ver "Relatórios: Lucratividade" |
| Estoque no Full pela API (Meu Estoque) | 1 passada/dia, em partes (confere a cada 10 min, teto 8s) | ML: 1 chamada por código no Full; Shopee sem chamada nova |
| Lucro por venda: comissão/frete de pedidos (últimos 35 dias, com mais de 2h) | 15 min | teto de 4s por marketplace; ML 2 chamadas/pedido, Shopee 1 (escrow, via Fixie). Ver "Lucro por venda" |

### Painel TV (`tv.html`) também mostra "geral" — não só pedidos com promessa expressa

Além de Flex/Turbo/Agora (que têm mesmo a promessa expressa que dá nome ao
projeto), a TV tem dois blocos "geral" — **todo pedido ainda aguardando
despacho, qualquer forma de entrega** — cada um com seu próprio botão de
mostrar/ocultar (🛍️ Shopee geral / 📦 ML geral, estado salvo em
`localStorage` por tela) e sua própria fatia no KPI strip:

- **Shopee (geral)**: `entrega_turbo:ultima_coleta_shopee_todos`, gravado
  dentro do throttle da Shopee (15 min) — `listarShopeeAguardando`
  (`lib/historicoTodos.js`) só LÊ o histórico que a própria coleta de
  "Todos os pedidos Shopee" já tinha acabado de gravar no Turso, **zero
  chamada de API nova** (respeita a Restrição de design nº 1 acima).
- **ML (geral)**: mesma ideia, espelhada — `entrega_turbo:
  ultima_coleta_ml_todos`, gravado dentro do throttle de "Todos os
  pedidos" ML (5 min) — `listarMlAguardando` (mesmo arquivo) só lê o que
  `coletarNovosParaHistoricoTodos` já gravou, também zero chamada de API
  nova.

Os dois filtram por "ainda aguardando despacho" (exclui Full/fulfillment,
cancelado, já coletado/entregue) mas usam campos diferentes pra isso — a
Shopee tem um único `status_pedido` que cobre pagamento+despacho
(`READY_TO_SHIP`/`PROCESSED`); o Mercado Livre separa `status_pedido`
(status do pedido) de `status_envio` (status do shipment,
`pending`/`handling`/`ready_to_ship` = ainda no galpão) — `listarMlAguardando`
usa só o segundo, **ainda não validado com pedido real de produção** (ver
comentário no próprio código) se esses 3 valores cobrem todo "aguardando"
sem deixar escapar pedido pago nem mostrar pedido ainda não confirmado.

Cada bloco aparece nos cards da TV com seu próprio selo (🛍️ SHOPEE laranja,
📦 ML teal).

**✅ Pedido Turbo/Flex não aparece mais duplicado em "Shopee geral"/"ML
geral" (out/2026)**: até esta correção, um mesmo pedido Shopee Entrega
Turbo aparecia tanto no card TURBO quanto no "Shopee geral" (e o
equivalente pro ML: um pedido Flex aparecia tanto no card FLEX quanto no
"ML geral") — mesmo pedido físico, duas linhas na tela (e, por
consequência, duas linhas no relatório exportável, ver seção "Botão
escondido" abaixo). Isso tinha sido uma decisão aceita no passado ("não
vale a pena deduplicar"), mas o dono do projeto pediu pra corrigir na
origem depois de reportar confusão tanto na TV quanto no relatório.
Corrigido excluindo Turbo/Flex das consultas "geral": `listarShopeeAguardando`
agora também filtra `forma_entrega NOT LIKE '%turbo%'` (mesmo padrão já
usado pra excluir Full), e `listarMlAguardando` filtra `forma_entrega NOT
LIKE '%flex%'` (`lib/historicoTodos.js`). Shopee Turbo continua coberto em
tempo real por `historicoTurboLive.js`/card TURBO; Flex continua coberto
por `historicoFlex.js`/card FLEX — "geral" agora é mesmo só o volume que
não tem cobertura em nenhum card específico. Efeito imediato após deploy,
sem migração nem backfill (só mudança de `WHERE`).

**✅ Todo card sempre com contagem regressiva, nunca "há Xh" (set/2026)**:
decisão explícita do dono do projeto — quis o MESMO padrão visual pra
qualquer pedido na TV, mesmo os sem prazo real (Shopee/ML geral, quando
`prazo_entrega` vem vazio). Antes desses dois blocos "geral" existirem, um
pedido sem prazo mostrava só "há Xh" (tempo decorrido, sem contagem); isso
foi removido — `montarCards` já calculava um `deadlineMs` sintético de 30
dias pra esses pedidos só pra efeito de ORDENAÇÃO (ficarem sempre por
último), e agora esse mesmo deadline também vira a contagem regressiva
exibida, sem tratamento especial nenhum no card. `formatarContador` ganhou
um prefixo de dias (`"29d 23:59:59"`) só pra isso não virar um número de
horas de 3 dígitos ilegível (`"715:23:10"`) — Flex/Turbo/Agora, sempre
abaixo de 24h, continuam exatamente iguais (sem prefixo). A barra de
prazo (`barra-prazo`) também passou a aparecer pra esses cards (antes
ficava oculta) — com um deadline de 30 dias, fica quase sempre no começo
(pouco preenchida), o que é esperado, não um bug. O único tratamento
especial que continua existindo pra pedido sem prazo real é NÃO entrar no
"dia seguinte" (`diaSeguinte` em `montarCards`, que apagaria visualmente o
card) — com deadline sintético de 30 dias, `ehHojeBrasil(deadlineMs)`
praticamente nunca é verdadeiro, e sem essa exceção o card ficaria opaco
(quase invisível) pelos 30 dias inteiros, o oposto do que "geral" existe
pra fazer (dar visibilidade de volume).

**✅ Prazo sintético reduzido de 30 dias pra 24h (out/2026)**: decisão
explícita do dono do projeto — 30 dias empurrava todo pedido "sem prazo
real" (Shopee/ML geral) sempre pro fim da fila (`pendentes.sort` por
`msRestante`), mesmo sendo um pedido recém-criado genuinamente aguardando
despacho; 24h reflete melhor a urgência real de expedição. `diaSeguinte`
continua protegido do mesmo jeito (a exceção já é por `semPrazo`, não pelo
tamanho do deadline, então não precisou mudar). `formatarContador` continua
com o prefixo de dias por segurança, mas na prática esses cards devem
raramente passar de "23:59:59" agora — só ultrapassam 1 dia se o pedido já
estiver, de fato, atrasado em relação a esse prazo sintético.

**✅ Pedido atrasado é o que mais se destaca na TV, nunca apagado
(out/2026)**: pedido explícito do dono do projeto: "quando tem um pedido
em atraso, ele tem que estar DESTACADO e não apagado. Precisa sobressair
mais que os demais." Antes, atrasado (zona `preto`) e "menos de 2h"
(zona `vermelho`) tinham exatamente o mesmo visual (mesmo fundo, mesmo
pulso), então o atrasado não se diferenciava. Agora, em `public/tv.html`,
**vermelho cheio fica reservado só pra atrasado**: faixa "⚠ ATRASADO"
cheia no topo do card, borda de 5px, fundo vermelho escuro, contador
maior que o dos outros cards e brilho lento (sem animação com
`prefers-reduced-motion`, e o destaque continua por cor e tamanho). A zona
`vermelho` (< 2h) passou a ser coral, sem fundo vermelho nem pulso. O KPI
"Atrasados" vira bloco vermelho cheio quando é > 0. Vale pra qualquer tipo,
inclusive Shopee/ML geral que passam do prazo (real ou sintético). Zonas,
`diaSeguinte` (que nunca se aplica a atrasado, ver correção do PR #215) e
dados não mudaram. Ao mexer no visual da TV, não voltar a usar o mesmo
destaque do atrasado pra outra zona.

**✅ Ordem dos cards: atrasados, depois Turbo, depois o resto (out/2026)**:
pedido explícito do dono do projeto, "sempre priorizar o turbo depois dos
atrasados". `renderizarCards` (`public/tv.html`) ordena em 3 grupos:
(1) todo atrasado (zona `preto`, qualquer tipo), (2) TURBO e AGORA ainda no
prazo, (3) todo o resto (Flex, Shopee geral, ML geral). Dentro de cada
grupo continua o prazo mais próximo primeiro. AGORA entra junto com TURBO
porque a TV já trata os dois como um grupo só (filtro "Turbo" e KPI
"Turbo"). Antes era só `msRestante` crescente, então um Turbo com 2h de
prazo ficava atrás de dezenas de ML geral com prazo menor (próximo 16h).

**✅ "ML geral" nunca atualizava o status depois da 1ª coleta — pedido
entregue continuava aparecendo como "aguardando" (set/2026)**: bug real em
produção — um pedido Flex já ENTREGUE (confirmado no próprio Mercado Livre)
continuava no bloco "ML geral" da TV como "aguardando coleta", com a
contagem sintética de 28+ dias. Causa raiz: `coletarNovosParaHistoricoTodos`
("Todos os pedidos" ML) só anda PRA FRENTE no tempo (busca por
`date_created` desde o último checkpoint) — um pedido é buscado e gravado
em `historico_todos` **uma única vez**; nada revisitava esse mesmo pedido
depois pra atualizar `status_envio` quando ele progride
pending→handling→shipped→delivered. Exatamente o mesmo problema que
`reverificarPendentesShopeeTodos` já resolve pro lado Shopee (ver comentário
no próprio código) — só que nunca existiu o equivalente pro ML.
Corrigido:
- `historico_todos` ganhou a coluna `shipment_id` (não existia — sem ela
  não dá pra rebuscar o shipment de um pedido ML depois, a API do ML exige
  o id do shipment, não o do pedido). Nova entrada em
  `?tipo=adicionar-coluna-tipo`, mesmo padrão das colunas de
  reclamação/devolução já existentes.
- `registrarHistoricoTodos`/`linhaParaPedido` (`lib/historicoTodos.js`)
  passam a gravar/ler esse campo — `montarPedidoGenerico`
  (`lib/mlAllOrders.js`) já devolvia `shipment_id` no objeto, só não estava
  sendo persistido.
- Nova `reverificarPendentesMlTodos` (`api/collect.js`), rodando dentro do
  mesmo throttle de "Todos os pedidos" ML (hoje 10 min) — mesmo espírito de
  `reverificarPendentesFlex`/`reverificarPendentesShopeeTodos`: rebusca o
  shipment (`buscarDetalhesShipment`) de todo pedido que `listarMlAguardando`
  ainda lista como aguardando E que já tem `shipment_id` gravado, com o
  mesmo orçamento de tempo (4s) e mesma concorrência em lotes já usados pro
  recheck do Flex — não é custo novo por ordem de grandeza, só estende um
  padrão de custo já aceito pra mais um bucket.
- **Pedido já gravado ANTES desta correção não tem `shipment_id` e por
  isso fica de fora da reverificação** até algo tocar nele de novo — rodar
  `api/backfill-todos-api.js` (`?conta=ricapet|thapets&dias=N`, já existe,
  ver Estrutura de arquivos) pra uma janela curta (poucos dias, cobrindo o
  que a TV ainda mostra) depois do deploy resolve isso de uma vez: o
  backfill já grava `shipment_id` junto (usa o mesmo `montarPedidoGenerico`)
  e atualiza o status na mesma passada.

**✅ 2ª rodada do mesmo bug: pedido CANCELADO depois de coletado também
ficava preso em "aguardando" (set/2026)**: a correção acima só reconferia o
status do SHIPMENT (`buscarDetalhesShipment`) — não cobria um pedido que é
cancelado DEPOIS de já coletado (ex.: mediação de disputa aberta pelo
comprador que só termina em cancelamento no dia seguinte). Confirmado com
dado real de produção via `?tipo=ml-order-raw` (nova rota de diagnóstico,
`GET /orders/{id}` cru): pedido criado 28/set 20:24, fechado quase na hora
(20:25), mas só CANCELADO 29/set 09:37 via mediação do comprador
(`cancel_detail.group: "buyer"`, `code: "buyer_cancel_express"`) —
`pedido.status` da própria API já vinha `"cancelled"` (o critério de
`coletarNovosParaHistoricoTodos` estava certo, só nunca era reconferido
depois da coleta inicial). `reverificarPendentesMlTodos` agora rebusca o
PEDIDO em si primeiro (nova `buscarPedidoPorId`, `lib/mlAllOrders.js`) —
se já `status === 'cancelled'`, marca `cancelado = true` e nem chega a
reconferir o shipment (não faz sentido pra um pedido cancelado); senão,
segue pro recheck de shipment normal. Custa até 2 chamadas de API por
pedido agora (pedido + shipment, quando ainda não cancelado) em vez de 1 —
mesmo orçamento de tempo (4s), só processa menos pedidos por ciclo se a
fila for grande, não é custo sem limite.

**✅ 3ª rodada: `reverificarPendentesMlTodos` estava APAGANDO o status de
pedidos que já estavam certos, por causa de um `shipment_id` corrompido no
banco (out/2026)**: achado a partir de 5 pedidos ML reportados como
sumidos da TV mesmo sem nenhum dos dois bugs acima — confirmado com dado
real de produção (`?tipo=historico-todos-row`) que os 5 tinham
`status_envio: null` mas `shipment_id` preenchido. Causa raiz, confirmada
em duas etapas via `?tipo=ml-shipment`:
1. `montarPedidoGenerico` (`lib/mlAllOrders.js`) gravava `shipment_id:
   shipmentId` com o **number** cru vindo de `pedido.shipping.id` (um JSON
   number), em vez de string. Gravar um number numa coluna `TEXT` faz o
   SQLite tratar o valor como REAL e aplicar a conversão REAL→TEXT na hora
   de persistir — que sempre inclui `.0` (`48130926168` vira
   `"48130926168.0"`). Mesmíssimo bug que já tinha acontecido antes em
   `historico_flex` (ver `debugCorrigirShipmentId`/`?tipo=corrigir-
   shipment-id` em `api/debug.js`) — só que aquela correção, na época, só
   limpou o banco uma vez e nunca corrigiu a origem (`montarPedidoFlex`
   continuava com o mesmo `shipment_id: shipmentId` sem `String(...)`),
   então o mesmo problema podia voltar a qualquer momento pra pedido novo
   — e voltou, só que numa tabela diferente (`historico_todos`, criada
   depois).
2. `"48130926168.0"` não é um shipment_id válido pra API do ML — testado
   direto (`?tipo=ml-shipment&shipment_id=48130926168.0`): `404 resource
   not found`. `reverificarPendentesMlTodos` lê `shipment_id` **do banco**
   (via `listarMlAguardando`) pra reconferir, então toda vez que tentava
   reconferir um desses pedidos, `buscarDetalhesShipment` falhava (erro
   engolido internamente, devolve tudo `null`) — e o código **não tinha
   proteção nenhuma** pra isso: `status_envio: detalhes.status` sobrescrevia
   incondicionalmente o valor antigo (que podia estar certo, ex.
   `"handling"`) com `null`. Diferente dos outros campos do mesmo objeto
   (`estado`, `cidade`, `coletado_em`, `entregue_em`), que já tinham
   fallback `|| pedido.<campo>` — só `status_envio` não tinha, inconsistência
   que passou despercebida ao escrever a função na 1ª rodada. E
   `status_envio = null` cai fora de `listarMlAguardando` (não bate em
   `pending`/`handling`/`ready_to_ship`) — a mesma consulta que decide quem
   aparece na TV **e** quem é reconferido, então o pedido some e nunca mais
   é revisitado: órfão permanente, criado pela própria reverificação que
   devia estar corrigindo o pedido.
   Corrigido em três pontos:
   - `montarPedidoGenerico` (`lib/mlAllOrders.js`) e `montarPedidoFlex`
     (`lib/mlFlexOrders.js`, mesma falta, corrigida de uma vez por tabela)
     agora gravam `shipment_id: shipmentId != null ? String(shipmentId) :
     null` — nunca mais deve corromper um `shipment_id` novo.
   - `reverificarPendentesMlTodos` (`api/collect.js`) agora usa
     `status_envio: detalhes.status || pedido.status_envio` — uma falha de
     reconferência (seja por `shipment_id` ruim, rate limit, qualquer
     coisa) deixa o pedido como estava, nunca mais apaga um status bom.
   - `debugCorrigirShipmentId` (`?tipo=corrigir-shipment-id`, `api/debug.js`)
     agora limpa `shipment_id` corrompido (`LIKE '%.0'`) nas **duas**
     tabelas (`historico_flex` e `historico_todos`), não só a primeira —
     mesmo SQL (`SUBSTR` removendo os 2 últimos caracteres), idempotente.
   **Rodar 1x depois do deploy** (`POST /api/debug?tipo=corrigir-shipment-
   id&secret=CRON_SECRET`), e depois rodar `api/backfill-todos-api.js`
   pros pedidos específicos que já ficaram com `status_envio = null`
   (esses continuam fora de `listarMlAguardando` até alguém tocar neles de
   novo — o backfill sempre busca o `shipment_id` fresco direto da API, só
   a reverificação automática que lê do banco) — mesmo padrão de
   `?conta=ricapet|thapets&dias=N` já usado nas rodadas anteriores.

**✅ 4ª rodada: `status_envio IN (pending, handling, ready_to_ship)` sozinho
não bastava pra "ainda aguardando despacho" (out/2026)**: depois da 3ª
rodada corrigir o apagamento de `status_envio`, o "ML geral" foi de 8 pra
~33-37 pedidos — esperado (muitos estavam escondidos pelo bug anterior).
Mas o dono do projeto reportou vários pedidos **já despachados de verdade**
(confirmado na própria tela do Mercado Livre — "A caminho") continuando
como "Aguardando coleta". Nova rota de diagnóstico, `?tipo=ml-aguardando-
substatus` (busca o shipment AO VIVO de todo pedido que `listarMlAguardando`
considera pendente agora, sem custo extra de API além do que a reconferência
já faz), confirmou com dado real (pedido #2000018704052230, `logistic_type:
xd_drop_off` — Correios/pontos de envio): o `status` top-level do shipment
fica parado em `"ready_to_ship"` mesmo depois do pacote já ter sido
fisicamente despachado — só o `substatus` revela isso
(`substatus_history`: `invoice_pending` → `waiting_for_carrier_authorization`
→ `ready_to_print` → `dropped_off` → `picked_up` → `in_hub` →
`in_packing_list`, nessa ordem). Isso confirma (não refuta, como a 2ª rodada
fez pro critério de cancelamento) um TODO que já existia no próprio código
há tempos: "ainda não validado... se esses 3 valores cobrem todo 'aguardando'".
- Amostra real de 33 pedidos "aguardando" (`?tipo=ml-aguardando-substatus`):
  `printed` (19), `in_packing_list` (8), `invoice_pending` (2),
  `authorized_by_carrier` (1), `in_hub` (1), `buffered` (1, Flex/
  self_service, ainda realmente pendente) — `printed`/`invoice_pending`/
  `buffered` continuam sendo legitimamente "ainda aguardando" (inclusive
  pra Flex, onde `printed` já é o comportamento aceito hoje em
  `verificarFlex`, `lib/mlFlexOrders.js` — o pacote só sai fisicamente
  depois que o motoboy retira). `in_packing_list`/`in_hub` são os únicos
  substatus confirmados como "já despachado de verdade" nessa amostra.
- `STATUS_SUBSTATUS_JA_DESPACHADO = ['in_packing_list', 'in_hub',
  'authorized_by_carrier']` (`lib/historicoTodos.js`) — lista
  **deliberadamente conservadora**, só com valores confirmados com dado
  real; `listarMlAguardando` exclui quem tem `status_substatus` nessa
  lista. `authorized_by_carrier` (1 ocorrência na amostra original) tinha
  ficado de fora por falta de confirmação (nome ambíguo: podia ser
  "transportadora autorizada a buscar" = ainda aguardando, ou
  "transportadora já autorizou o recebimento" = já saiu) — **confirmado
  horas depois**: pedido #2000018705030292, reportado pelo dono do projeto
  ainda preso em "ML geral" (agora com contador negativo/atrasado, já que
  o prazo sintético caiu pra 24h — ver abaixo), tinha `status_substatus =
  authorized_by_carrier` gravado E a tela do próprio Mercado Livre
  mostrando "A caminho, chegará hoje" — ou seja, já despachado de verdade.
  Adicionado à lista.
- `buscarDetalhesShipment` (`lib/mlAllOrders.js`) já buscava o shipment
  inteiro — `substatus` vem de graça na mesma resposta, **zero chamada de
  API nova** (mesmo espírito de custo zero já documentado nos blocos
  "geral" acima). Nova coluna `historico_todos.status_substatus` (mesma
  migração `?tipo=adicionar-coluna-tipo`), gravada/atualizada no mesmo
  fluxo que já grava `status_envio` (incluindo o mesmo fallback — uma falha
  de reconferência preserva o substatus antigo, não apaga).
- **Rodar depois do deploy**: migração (`?tipo=adicionar-coluna-tipo`) e
  depois backfill (`api/backfill-todos-api.js?conta=ricapet|thapets&dias=N`)
  pra popular `status_substatus` nos pedidos já gravados — sem isso eles
  ficam com a coluna `NULL` (que a query trata como "ainda aguardando",
  lado seguro) até a próxima reconferência/backfill tocar neles.

**✅ 5ª rodada: pedido ML bipado no galpão não saía do "ML geral" (out/2026)**:
pedido explícito do dono do projeto depois da 4ª rodada — "se já foi
bipado, não deverá aparecer". Causa raiz: diferente
do Shopee (onde `api/marcar-coletado.js` já atualizava `historico_todos`
desde antes, ver comentário no próprio arquivo), a bipagem de um pedido ML
(`tipo: "ml"`) só atualizava `historico_flex` — `historico_todos` (usado
pelo "ML geral") nunca ficava sabendo, então o pedido continuava
"aguardando" até a próxima reconferência contra a API do ML confirmar o
despacho do lado dela (minutos depois, ou nunca, se `status_envio` não
progredir — ver 3ª/4ª rodada). Corrigido:
- `marcar-coletado.js` agora também atualiza `historico_todos` (marketplace
  `mercado_livre`, por `shipment_id`) na mesma chamada, mesmo espírito do
  que já existia pro Shopee.
- `listarMlAguardando` (`lib/historicoTodos.js`) ganhou a mesma proteção que
  `listarShopeeAguardando` já tinha: `categoria NOT IN ('coletado',
  'entregue', 'cancelado')`.
- Sem custo de API novo — `marcar-coletado.js` é um webhook local
  (`checkout_bipagem.py`), não bate em nenhuma API de marketplace.

**✅ "ML geral" reativado na TV (out/2026, depois de ter sido desligado
temporariamente)**: depois de 5 rodadas de correção (status_envio apagado,
cancelamento tardio, shipment_id corrompido, status_substatus incompleto
duas vezes seguidas — `in_hub`/`in_packing_list` e depois
`authorized_by_carrier`) ainda aparecia pedido já despachado como
"aguardando" com frequência maior do que aceitável numa tela usada ao vivo
no galpão — decisão explícita do dono do projeto, na época: desligar a
seção até a heurística de status/substatus do shipment estar de fato
confiável (`public/tv.html`: `ML_TODOS_DESATIVADO = true` forçava
`mostrarMlTodos = false` incondicionalmente, ignorando até o toggle salvo
em `localStorage` de cada tela; botão ficava desabilitado, `📦 ML geral:
desativado`, em vez de escondido).

Nessa investigação com os dados desligados, a mesma auditoria contra o
orosconnect (ver 6ª e 7ª rodadas abaixo) encontrou duas causas estruturais
separadas da heurística de substatus — que também faziam pedido ML
pendente de verdade sumir ou nunca mais ser revisitado:
- o corte rígido de 48h em `listarMlAguardando` (6ª rodada);
- `processarEmLotes` descartando pedido silenciosamente quando uma chamada
  de API falhava durante a descoberta incremental (7ª rodada, afeta a
  descoberta de Flex e de "Todos os pedidos" ML).

Nenhuma das duas é a heurística de substatus em si — `STATUS_SUBSTATUS_
JA_DESPACHADO` (`lib/historicoTodos.js`) continua a mesma lista
conservadora da 4ª rodada, sem mudança — mas corrigidas essas duas causas,
o dono do projeto pediu a reativação: `ML_TODOS_DESATIVADO` voltou a
`false` em `public/tv.html`, restaurando o comportamento normal (respeita
o toggle/`localStorage` de cada tela, igual era antes de qualquer rollback).
Não afeta Flex, Turbo, Agora nem Shopee geral — nunca afetou, o problema
sempre foi específico do "ML geral". Dados continuam disponíveis via
`?tipo=historico-todos-row`/`?tipo=ml-aguardando-substatus` pra investigar
qualquer suspeita nova.

**Se pedido já despachado voltar a aparecer como "aguardando" com
frequência alta**: não repetir o desligamento total como primeira resposta
— revisar primeiro se `STATUS_SUBSTATUS_JA_DESPACHADO` precisa de mais
valores, ou se vale trocar a estratégia (lista de permissão em vez de
lista de bloqueio — só mostrar substatus explicitamente confirmados como
"ainda aguardando", em vez de assumir que é esse o padrão).

**✅ 6ª rodada: corte de 48h em `listarShopeeAguardando`/`listarMlAguardando`
escondia pedido genuinamente pendente há mais tempo (out/2026)**: achado
comparando o Painel TV contra um painel externo de terceiros
(orosconnect, usado pelo dono do projeto pra expedição) — 21 pedidos
Shopee apareciam lá como aguardando despacho mas sumiam do Painel TV.
Confirmado com dado real (`?tipo=historico-todos-row`): 2 desses pedidos
(`261003K48JU0JH`, `261003KQX37F1M`) tinham `categoria: null` (genuinamente
ainda não resolvidos) mas foram criados ~54h antes da captura — passaram
do corte rígido `date_created_ts >= desde` (48h, `HORAS_JANELA_SHOPEE_TODOS`)
e desapareceram da tela mesmo continuando pendentes de verdade. Descartada
a hipótese de atraso/backlog do coletor incremental (`?tipo=shopee-todos-
status` confirmou que ele estava em dia, sem janela travada) — o corte de
48h em si é que estava errado. Um 3º pedido da mesma lista
(`260930C2Q8M3XH`) já estava `categoria: "coletado"` desde 30/set no nosso
lado — nesse caso específico é o orosconnect mostrando dado
desatualizado/errado, não um gap nosso (prazo que ele mostra nem bate com
o `prazo_entrega` real gravado aqui).

Causa raiz: diferente de `listarRecentes` (Flex, `lib/historicoFlex.js`),
que já tinha a proteção certa desde sempre (`date_created_ts >= desde OR
categoria = 'aguardando'` — nunca esconde pedido ainda pendente só por ser
velho), `listarShopeeAguardando`/`listarShopeePendentesParaReverificar`/
`listarMlAguardando` nunca tiveram esse OR — o filtro de data era
incondicional. Isso também tirava o pedido do **pool de reconferência**
(`reverificarPendentesShopeeTodos`/`reverificarPendentesMlTodos` usam
essas mesmas funções), não só da exibição — um pedido que passasse dos
48h ficava congelado pra sempre no último estado capturado, nunca mais
revisitado.

Corrigido nas 3 funções: o filtro de data virou `(date_created_ts >= ?
OR categoria IS NULL OR categoria NOT IN ('coletado', 'entregue',
'cancelado'))` — como a condição de categoria já é exigida numa cláusula
AND separada logo acima, isso na prática remove qualquer corte por idade
pra pedido ainda genuinamente pendente, mantendo o filtro de data só como
otimização pros já resolvidos. Efeito imediato após deploy, sem migração
nem backfill (é só mudança de `WHERE`, os dados já estão certos no banco).

**✅ 7ª rodada: `processarEmLotes` descartava pedido silenciosamente quando
uma chamada de API falhava no meio da descoberta incremental (out/2026)**:
mesma investigação comparando com o orosconnect — pedido Flex **#2.874**
(`2000018758478948`) aparecia lá como atrasado (~20h esperando coleta) mas
nunca apareceu no Painel TV. Confirmado com dado AO VIVO
(`?tipo=ml-shipment`): `logistic_type: "self_service"` (Flex de verdade),
`status: "ready_to_ship"`, `substatus: "printed"` — genuinamente ainda
aguardando coleta, nunca entregue/cancelado. Como `listarRecentes`
(`lib/historicoFlex.js`) já tem a proteção "sempre mostra se `categoria =
'aguardando'`, independente da idade" (ver 6ª rodada acima, mesmo padrão),
a única explicação pra esse pedido estar ausente é **nunca ter sido
gravado em `historico_flex`** — um gap na descoberta, não um filtro de
exibição.

Causa raiz, em `processarEmLotes` (`api/collect.js`, helper genérico usado
por descoberta E reconferência de Flex/ML Todos/Turbo): usa
`Promise.allSettled` e só aproveita os itens com `status: 'fulfilled'` —
um item que REJEITA (erro lançado) é descartado **sem registrar nada em
lugar nenhum**, nem em `erros`. Pior: `i += lote.length` (o avanço do
offset do checkpoint incremental) acontece incondicionalmente, sucesso ou
falha — ou seja, uma falha TRANSITÓRIA de API (rate limit, timeout, blip
de rede) num pedido específico, bem no momento em que a descoberta
incremental passa por ele, faz esse pedido ser pulado **pra sempre**
(a janela só anda pra frente, nunca revisita offset já avançado).
`verificarFlex` (`lib/mlFlexOrders.js`) deixa erro subir de propósito (já
documentado no próprio arquivo, correção de uma rodada anterior bem mais
antiga) — mas `coletarNovosFlex` (descoberta de Flex) nunca tinha um
try/catch em volta dessa chamada, então o erro que devia "subir pra ser
tratado" só chegava até `processarEmLotes`, que o engolia de vez.

Corrigido:
- `processarEmLotes` agora devolve também `falhas` (item + motivo de cada
  rejeição) — visibilidade mínima, não resolve sozinho (o offset ainda
  avança; resolver de verdade exigiria mudar a semântica de paginação, risco
  maior do que o benefício agora). `coletarNovosFlex` e
  `coletarNovosParaHistoricoTodos` (os 2 únicos call sites sem try/catch
  próprio — os outros 4 usos de `processarEmLotes`, reconferência de
  Flex/ML Todos/Turbo, já tratavam erro por item internamente, nunca
  deixavam a promise rejeitar) agora registram cada falha em `erros` com
  `fonte: 'flex_novos:<conta>:<id>'`/`'historico_todos_novos:<conta>:<id>'`
  — aparece na resposta de `/api/collect` e em `entrega_turbo:
  ultima_coleta`, dá pra notar quando isso acontecer de novo.
- **Recuperar o pedido já pulado** (e qualquer outro no mesmo caso) precisa
  de backfill manual — `api/backfill-flex-api.js?conta=ricapet|thapets&dias=N`
  (mesmo padrão `&dia=X&offset=Y` dos outros backfills, busca sempre fresco
  direto da API, não depende do checkpoint incremental que pulou o pedido).

**✅ 8ª rodada: remover o corte de 48h por completo (6ª rodada) abriu
espaço pra linha "zumbi" aparecer pra sempre (out/2026)**: assim que "ML
geral" foi reativado (ver bloco de reativação acima), o dono do projeto
reportou a tela cheia de pedidos com contagem regressiva de **dezenas a
centenas de dias** (`-338d`, `-68d`, `-63d`...) — nenhum pedido real da
operação (SLA de horas/poucos dias) fica tanto tempo "aguardando
despacho" de verdade. Causa raiz: o `OR categoria IS NULL OR categoria
NOT IN (...)` que a 6ª rodada adicionou pra não esconder pedido
genuinamente pendente **também** faz o filtro de data nunca se aplicar a
nenhuma linha não resolvida — então um pedido que nunca foi reconferido
com sucesso (API falhando sempre pra ele, pedido de teste antigo nunca
limpo, etc.) fica "aguardando" PRA SEMPRE, com a contagem sintética de 24h
(ver seção de prazo sintético acima) só crescendo mês após mês. Pior: como
a mesma função alimenta o pool de reconferência (`ORDER BY date_created_ts
ASC`, mais antigo primeiro), esse acúmulo também consumia o orçamento de
tempo de cada ciclo tentando revisitar pedido quase certamente já resolvido
de verdade no marketplace, atrasando a reconferência de pedido recente de
verdade.

Corrigido com um teto duro, não a volta do corte de 48h: `IDADE_MAXIMA_
AGUARDANDO_MS` (15 dias — generoso frente ao caso real confirmado na 6ª
rodada, ~54h) em `listarShopeeAguardando`, `listarShopeePendentesParaReverificar`
e `listarMlAguardando` (`lib/historicoTodos.js`) — um `AND date_created_ts
>= limiteMaximo` incondicional, antes do `OR` da 6ª rodada (que continua
valendo dentro desse teto). Pedido com mais de 15 dias sem ser resolvido
some da exibição **e** do pool de reconferência — não é mais perseguido
automaticamente, porque a reconferência incremental já provou não
conseguir dar conta desse volume. Pra corrigir o status real de uma linha
específica que caiu nesse teto, é backfill manual mesmo (`api/backfill-
todos-api.js`/`api/backfill-shopee-todos.js`, janela antiga) — não é
urgente, só afeta dado histórico, não a exibição ao vivo.

**✅ 9ª rodada: causa raiz específica dos 406 zumbis confirmada e corrigida —
pedido sem `shipment_id` nunca é reconferido (out/2026)**: mesmo depois da
8ª rodada (teto de 15 dias), o dono do projeto mandou print do painel
nativo do Mercado Livre/Shopee mostrando um volume real de pedidos
aguardando BEM menor que o nosso — confirmado com diagnóstico real de
produção (`?tipo=aguardando-resumo`, nova rota de leitura pura adicionada
pra essa investigação): ML total = 470, sendo **406 (86%) concentrados
exatamente na faixa 7-15 dias, todos sem `status_substatus`** (nunca
reconferidos nem uma vez — número idêntico nas duas contagens, não
coincidência). O lado Shopee, por outro lado, **já estava certo**: 155
Ricapet ≈ 13 "Envios a Processar" + 147 "Envios Processados" do painel
nativo (que na Shopee, assim como `printed` no ML, ainda significa
etiqueta impressa mas pacote não retirado do galpão — mesmo padrão já
aceito desde a 4ª rodada) — não era bug, só comparação incompleta contra
só uma das duas abas da Shopee.

Causa raiz confirmada com um 2º diagnóstico (`por_faixa_idade_com_
shipment_id`/`_sem_shipment_id`, adicionado à mesma rota): **100% dos 406
zumbis não tinham `shipment_id` gravado** (nenhum pedido recente — 0-24h a
3-7d — tinha esse problema). `reverificarPendentesMlTodos` (`api/
collect.js`) só reconfere quem já tem essa coluna preenchida
(`.filter(p => p.shipment_id)`) — pedido gravado antes dela existir/ser
populada fica excluído do pool de reconferência pra sempre, congelado no
status capturado na descoberta original (mesma limitação já registrada na
1ª rodada do histórico "ML geral", nunca com um remédio além do backfill
manual).

Corrigido com uma rota nova e cirúrgica, não com `api/backfill-todos-
api.js` pra janela inteira (reprocessaria milhares de pedidos já corretos
só pra achar os ~400 quebrados — caro demais pro volume da Ricapet, ~233
pedidos/dia): `?tipo=ml-recuperar-sem-shipment-id&secret=CRON_SECRET`
(`api/debug.js`) busca só os candidatos específicos (aguardando + sem
`shipment_id`), rebusca o pedido (pega `shipping.id` que nunca tinha sido
gravado) e o shipment — mesma sequência de `reverificarPendentesMlTodos` —
e grava status fresco. Orçamento de 8s por chamada; rodado em loop até
`restantes_estimados = 0` (confirmado seguro reprocessar: `reconciliarEstoque`,
`lib/estoqueSaldo.js`, já é idempotente por `id_unico` via tabela
`estoque_baixas`, e reverte baixa se o pedido vier cancelado/devolvido).

**Resultado confirmado em produção**: ML total caiu de **470 para 65**
(todos os 406 zumbis resolvidos, zero erro no processamento) — a
distribuição final ficou só com substatus já classificados como
legitimamente "aguardando" desde a 4ª rodada (`printed`, `invoice_pending`,
`buffered`), nenhum valor desconhecido sobrando. Ainda existia uma diferença
contra o total do painel nativo do ML (~140 nos prints do dono do projeto)
na época — investigada e explicada na 10ª rodada abaixo (não é sintoma do
mesmo bug dos zumbis, esse já estava fechado).

**✅ 10ª rodada: diferença contra o painel nativo do ML explicada —
critério de janela e cancelado, não bug (out/2026)**: o dono do projeto
reportou de novo a TV (237 aguardando, 45 FLEX, 0 TURBO, 167 Shopee geral,
25 ML geral) mostrando números diferentes do painel nativo do Mercado
Livre (print do dia: "Envios de hoje" 72, sendo "PARA ENVIAR: Agência
Mercado Livre" 22 e "PARA ENVIAR: Flex" 48, com a Flex já detalhada em
43 prontas + 1 atrasada + 1 reagendada + 3 canceladas). Confirmado com
dado real de produção (`?tipo=aguardando-resumo`) que **não é bug** — as
duas diferenças (25×22 no geral, 45×48 no Flex) se explicam inteiramente
por critério, não por pedido perdido:

- **Contas separadas**: o `por_conta` do nosso 25 (ML geral) é Ricapet 23 +
  Thapets 2 — o painel nativo do ML é por loja (1 login = 1 conta), então
  a comparação certa é **Ricapet: 23** contra o "Agência Mercado Livre" do
  print (22), não o nosso total combinado (25) contra ele.
- **Janela "hoje" (ML) vs "qualquer dia ainda pendente, até 15 dias"
  (nosso painel)**: `listarMlAguardando` não filtra por data de promessa —
  mostra qualquer pedido ainda aguardando despacho dentro do teto de 15
  dias da 8ª rodada, não só os que vencem hoje. Por isso o nosso número é
  um pouco MAIOR (23 vs 22) — pega também pedido de ontem ainda pendente
  que já saiu da aba "hoje" do ML.
- **Cancelado/reagendado contado pelo ML, excluído por nós**: o ML inclui
  "Canceladas. Não enviar" (3) e "Reagendadas" (1) dentro do total "Flex
  hoje" (48); `montarPedidoFlex` (`lib/mlFlexOrders.js:185`,
  `shipment.status === 'cancelled' → categoria = 'cancelado'`) e o filtro
  `naoConcluido` da TV (`tv.html`) sempre excluíram cancelado do KPI FLEX,
  de propósito. `48 − 3 = 45` bate exatamente com o nosso FLEX (45) —
  nenhum Flex "turbo"/Shopee Turbo misturado no cálculo nesse dia (TURBO
  estava em 0).

Nenhuma mudança de código necessária — só fecha a lacuna de documentação
deixada aberta na 9ª rodada. Se o dono do projeto reportar de novo um
"número bem menor" (não só 1-3 pedidos de diferença), tratar como suspeita
real de bug, não assumir de novo que é só critério — o que fecha essa
suspeita de vez é sempre o `por_conta`/substatus do `?tipo=aguardando-resumo`
comparado contra o painel nativo DA MESMA conta e da MESMA aba (hoje vs.
qualquer dia).

`lib/mpProjecao.js` e `lib/shopeeProjecao.js` alimentam a mesma tela
(`public/projecao-financeira.html`). Diferente de tudo mais nesta tabela,
essa coleta **NÃO roda no cron automático** — é cara demais (Shopee faz 1
chamada extra por pedido em aberto, ver custo abaixo) e o dado não precisa
estar sempre fresco. Em vez de throttle por tempo, é 100% sob demanda: o
botão "Atualizar agora" na tela chama `GET /api/collect?acao=projecao-
financeira-manual&sessao=...`, autenticado pela sessão de admin do login
único (não pelo `CRON_SECRET`) — ver `coletarProjecaoFinanceiraManual` no
topo de `api/collect.js`. Decisão explícita do dono do projeto pra manter o
custo de API o mais baixo possível.
Desde 28/12/2026 (Ricardo: buscar ao abrir "para todas as telas"; escolheu
"1x a cada 2h") a tela também aperta esse botão sozinha ao abrir, se a peça
mais antiga das 6 tiver 2h ou mais (ou faltar alguma) — continua sem cron.

Também importante não confundir os dois ao mexer nesse código:

- **Mercado Pago**: `money_release_date` é informado pela própria API
  (`/v1/payments/search`) — data real, confirmada com dado de produção.
- **Shopee**: a API **não** expõe nenhuma data de repasse pra pedidos ainda
  em aberto — confirmado empiricamente (`get_escrow_list` só devolve
  repasses já liberados; `get_escrow_detail` calcula o valor mas não tem
  nenhum campo de data). `lib/shopeeProjecao.js` portanto **estima** a data
  (pedidos `SHIPPED`/`TO_CONFIRM_RECEIVE`, usando o maior entre a previsão
  de entrega da Shopee — `edt_to` — e a última atualização de status, mais
  `DIAS_CONFIRMACAO_PADRAO` dias assumidos de prazo de confirmação do
  comprador). Por isso o retorno vem com `estimativa: true` e a tela mostra
  um aviso — **nunca remover esse aviso ou tratar o dado da Shopee aqui
  como se fosse tão confiável quanto o do Mercado Pago**.
- Custo: a estimativa da Shopee faz 1 chamada a `get_escrow_detail` por
  pedido em aberto encontrado (trava de segurança: no máximo 300 por
  loja/clique, `MAX_CONSULTAS_ESCROW`). Como só roda quando alguém clica no
  botão (não fica em loop nem em cron), o impacto na cota do proxy Fixie é
  bem menor que se fosse automático — mas se a cota apertar mesmo assim,
  este é um
  candidato claro pra revisar/reduzir primeiro.
- **"Atualizar agora" busca 1 peça por vez (`?fonte=mercado-pago|shopee|
  omie&conta=ricapet|thapets`), nunca as 6 numa chamada só.** Aconteceu de
  verdade em produção: a versão antiga (`coletarProjecaoFinanceiraManual`
  fazia MP×2 + Shopee×2 + Omie×2 sequencial numa função só) travava sem
  terminar — a Shopee Ricapet sozinha já bateu no teto de 300 chamadas
  (`truncado: true`), o que passa fácil do tempo de função da Vercel; o
  botão ficava "Atualizando…" e nunca voltava, sem erro visível nenhum.
  `coletarUmaPecaProjecaoFinanceira` (`api/collect.js`) faz merge (read-
  modify-write) no mesmo objeto salvo em `entrega_turbo:ultima_coleta_
  projecao_financeira`, então as 6 chamadas do frontend (`public/
  projecao-financeira.html`, loop `PECAS_PROJECAO`) podem terminar em
  qualquer ordem sem se sobrescrever. O caminho antigo (sem `?fonte=`, tudo
  numa chamada) continua existindo só por compatibilidade — a tela não usa
  mais.
- ✅ Thapets no Mercado Pago **voltou a funcionar** (confirmado em
  16/set/2026 via `/api/debug?tipo=mp-payments-test&conta=thapets`, dado
  real de produção: 82 pagamentos, 74 aprovados) — `coletarProjecaoFinanceiraManual`
  (`api/collect.js`) chegou a ter um placeholder fixo (`erro: "Conta
  Thapets ainda não autorizada..."`) por causa de uma restrição de escopo
  `payments` que existiu por um tempo sem causa conhecida; removido porque
  o teste ao vivo mostrou que a API já responde normalmente pra essa
  conta. Se voltar a falhar, reconferir primeiro com o mesmo endpoint de
  debug antes de reintroduzir qualquer placeholder — não assumir de novo
  que é bloqueio de escopo sem testar.

### `projecao-financeira.html` é na verdade um Fluxo de Caixa (planilha)

A tela evoluiu de "só entradas futuras" pra um fluxo de caixa dia a dia
inspirado numa planilha real do dono do projeto (dias nas colunas,
categorias nas linhas, saldo acumulado embaixo). Peças do modelo:

- **Entradas**: Shopee/Mercado Pago (ver seção acima) + **Site** (manual,
  nenhuma integração com o site próprio existe neste projeto — cada dia é
  um campo editável direto na tela).
- **Saldo bancário inicial**: campo manual (Ricapet + Thapets, um número
  cada, não por dia) — ponto de partida do saldo acumulado projetado.
  Guardado em `entrega_turbo:fluxo_caixa_saldo_manual`
  (kv). Editado via `/api/debug?tipo=fluxo-caixa-config-set`.
- **Saídas**: Contas a Pagar do Omie (`lib/omieContasPagar.js`), credenciais
  `OMIE_RICAPET_APP_KEY`/`_APP_SECRET` e `OMIE_THAPETS_APP_KEY`/`_APP_SECRET`
  (Omie trata as duas empresas como contas separadas). Soma, por dia de
  vencimento, todo título não-`PAGO` (`A VENCER`/`VENCIDO`) — sem
  discriminar por categoria (Aluguel/Fornecedores/FGTS etc., ainda não
  implementado). O filtro de data da própria API do Omie não é confiável
  pra isso (ver comentário no topo do arquivo), então a busca pagina um
  histórico bem mais largo e filtra `data_vencimento` no nosso lado.
  - **⚠️ "Hoje" tem que ser calculado no fuso de São Paulo, não no relógio
    do servidor**: o corte usado pra decidir se um título "já venceu"
    (`hojeChave` em `coletarContasPagar`) usa `dataFusoLoja` (mesmo helper
    já usado em `lib/registrosPonto.js`/Mercado Pago), nunca
    `new Date().getDate()` cru — o Vercel roda em UTC, então entre ~21h e
    23h59 em Brasília (já é madrugada em UTC) um cálculo ingênuo faz
    `hojeChave` ficar 1 dia à frente do calendário real do Brasil e
    descarta títulos que vencem HOJE de verdade. Bug real que já aconteceu
    em produção (títulos do dia sumindo da tela) — corrigido, mas é o tipo
    de erro fácil de reintroduzir se alguém trocar `dataFusoLoja` por
    `new Date()` direto num ajuste futuro nesse arquivo.
  - **✅ Só título vencido no fim de semana dobra pra "hoje" — set/2026**:
    causa raiz do "sumiço" confirmada com dado real (`omie-contas-pagar-
    dia`) — um título (INYLBRA, R$ 5.387,90) tinha `data_vencimento` de
    **domingo**, mas `status_titulo` já vinha da própria Omie como
    `"VENCE HOJE"` (status real da API, não só rótulo de UI). A Omie
    mostra atrasado-e-não-pago junto com "vence hoje" na Movimentação da
    Conta Corrente; nosso código agrupava estritamente por
    `data_vencimento`, então um título vencido no fim de semana caía num
    dia que já tinha passado do filtro (`diaStr < hojeChave`) e sumia da
    tela por completo. Não era só a INYLBRA: confirmado com o mesmo dado
    real que **todo título `"ATRASADO"` estava assim** (SABESP, CBC FLEX,
    COMPENSADOS, ENEL, ITAÚ, LEBIANCO, CAIXA/FGTS, RECEITA FEDERAL/INSS,
    todos faltando).
    - Primeira tentativa de fix dobrava QUALQUER título vencido no passado
      pra "hoje", sem olhar pra quantos dias fazia — **decisão explícita
      do dono do projeto reverteu isso**: só o vencimento que caiu em
      sábado/domingo (sem expediente bancário pra pagar) é absorvido pelo
      próximo dia útil; título vencido num dia útil de verdade (ex.: uma
      quarta-feira) e ainda não pago **volta a sumir da tela** — o
      controle desse tipo de atraso "de verdade" fica fora desta
      ferramenta, não empurrado indefinidamente pro "hoje".
    - `atrasoEhSoDeFimDeSemana(diaVencimento, diaHoje)`
      (`lib/omieContasPagar.js`): só retorna `true` se `diaVencimento` cai
      num sábado/domingo E não existe nenhum dia útil entre ele e
      `diaHoje` (ex.: sábado→domingo, sábado→segunda, domingo→segunda —
      mas NÃO sexta→segunda, mesmo passando pelo fim de semana no meio,
      porque sexta em si já era dia útil pra pagar). Testado com os casos
      reais do incidente.
    - `titulo.venceu_fim_de_semana` + `titulo.data_vencimento_original`
      marcam a origem só nesses casos; o popup de detalhe
      (`projecao-financeira.html`) mostra um badge neutro "FIM DE SEMANA"
      (não "ATRASADO" — não é um atraso de verdade, é só a ausência de
      expediente bancário) + "venceu DD/MM/AAAA".
    - Título com `status_titulo` "PAGO" continua excluído; título fora do
      horizonte futuro (`diaStr > futuroChave`) continua ignorado.
    - `status_titulo` da Omie tem pelo menos 4 valores reais confirmados
      (não só "PAGO"/"A VENCER" como o comentário original supunha):
      `"PAGO"`, `"A VENCER"`, `"VENCE HOJE"`, `"ATRASADO"` — o filtro
      nunca discriminou por esses três últimos além do critério de data
      acima, então não precisou de ajuste específico por status;
      documentando aqui só pra não assumir de novo que só existem dois
      valores.
    - `omie-contas-pagar-dia` (endpoint de debug, ver acima) continua útil
      pra investigações futuras — resolve nome do fornecedor e aceita
      `&janela=N` pra checar títulos com `data_vencimento` alguns dias
      antes/depois do dia pedido.
  - **Clique no valor abre um popup com o detalhe** ("Contas a pagar
    Ricapet/Thapets (Omie)" em `projecao-financeira.html`): cada dia
    guarda a lista de títulos que compõem o total (`por_dia[].titulos`),
    não só a soma — célula fica com `.clicavel` quando tem título (gate em
    `titulos.length > 0`, não em `qtd`, pra dado coletado num formato mais
    antigo — sem `titulos` — não virar clicável mostrando popup vazio), o
    clique lê de `omiePorDiaAtual` (montado a cada `carregar()`) e abre o
    modal `#modal-omie` com fornecedor/documento/valor de cada título.
  - **Nome do fornecedor**: a API de Contas a Pagar só devolve o código
    (`codigo_cliente_fornecedor`), não o nome — `resolverNomesFornecedores`
    (`lib/omieContasPagar.js`) resolve via API de Clientes/Fornecedores do
    Omie (`ConsultarCliente`, `geral/clientes/`), **1 chamada por
    fornecedor ÚNICO no período** (não por título), trava de segurança
    `MAX_FORNECEDORES_RESOLVIDOS` (150, conta só chamadas reais à API).
    Testável isoladamente via
    `/api/debug?tipo=omie-cliente-test&conta=ricapet&codigo=...`. Falha
    silenciosa por fornecedor (não derruba a coleta): sem nome resolvido,
    a tela cai pro fallback `Fornecedor #<código>`. Ainda sob demanda (só
    no clique de "Atualizar agora", nunca em cron).
    - **Cache entre coletas (out/2026)**: nomes já resolvidos ficam
      persistidos no Turso via `lib/kv.js`, um objeto por conta Omie —
      `entrega_turbo:omie_fornecedores_nomes:<ricapet|thapets>`, formato
      `{ "<codigo>": { nome, em: <ms> } }`. 1 `kvGet` no início e no
      máximo 1 `kvSet` no fim de `resolverNomesFornecedores` (só grava se
      algum nome novo foi resolvido; nunca 1 chamada de kv por
      fornecedor). Só código ausente do cache (ou com entrada vencida —
      TTL de 30 dias, `TTL_NOME_FORNECEDOR_MS`, pra pegar fornecedor
      renomeado) vai pra API do Omie; na prática, depois do 1º clique só
      fornecedor novo gera chamada. Falha de resolução **não** é gravada
      no cache (tenta de novo no próximo clique). Falha ao ler/gravar o
      cache é engolida — cai pro comportamento antigo (resolve tudo pela
      API), não derruba a coleta. Pra forçar re-resolução de tudo, apagar
      a chave em `kv_simples`.
- **Ajuste manual do Omie de hoje (dez/2026)**: pedido do dono do projeto —
  a coluna de hoje das linhas "Contas a pagar Ricapet/Thapets (Omie)" é um
  campo editável, porque um título pode já ter sido pago e a Omie ainda não
  ter baixado. O valor digitado (0 vale: "já paguei tudo") substitui o da Omie
  só naquele dia e entra no TOTAL A PAGAR e no SALDO. Campo vazio ou "voltar"
  devolve o valor da Omie. Guardado em `entrega_turbo:fluxo_caixa_omie_ajuste`
  (`{ por_dia: { "AAAA-MM-DD": { ricapet, thapets } } }`), via
  `fluxo-caixa-config-set` (`omieAjusteData`/`omieAjusteConta`/`omieAjusteValor`);
  ajustes com mais de 30 dias são descartados na próxima gravação.
- **Saldo acumulado**: calculado no frontend (não vem pronto do backend) —
  `saldo do dia anterior + total de entradas do dia − total a pagar do
  dia`, começando do saldo bancário manual somado (Ricapet + Thapets).
- Duas novas rotas em `api/debug.js` (`fluxo-caixa-config-get`/`-set`),
  protegidas só pela sessão de admin (`exigirAdmin`), sem nenhum secret de
  app — mesmo padrão de "sessão pura" do `?acao=projecao-financeira-manual`
  em `api/collect.js` (ver `TIPOS_SESSAO_ADMIN`).
- `entrega_turbo:fluxo_caixa_site_manual` guarda o mapa `{ "AAAA-MM-DD":
  valor }` das vendas manuais do site.

## Meu Estoque (`public/meu-estoque.html`, dez/2026)

Tela simples de análise pedida pelo Ricardo: grupo → produto → cor × tamanho,
por mês ou por dia. `?tipo=meu-estoque&mes=AAAA-MM|dia=AAAA-MM-DD`
(`lib/meuEstoque.js`, só leitura, sessão + página `estoque`, só ao abrir).
Botão Empresa / Full / Os dois somados (Ricardo, 22/12/2026).
"Tem hoje" = na empresa + no Full, sempre de agora (não existe saldo de meses
passados). O Full vem da API 1x por dia (`lib/fullApi.js`: ML por
`inventory_id`; Shopee pelo campo `shopee_stock` da passada de anúncios, ainda
não conferido com resposta real) ou, onde ela não trouxer, dos relatórios
enviados na própria tela (kv
`entrega_turbo:estoque_full`, `?tipo=meu-estoque-full-set`); sem os dois, vale
só o `estoque_saldo`. Conta explicada em `lib/meuEstoque.js`.
"Vendeu" = regra do BI (`bi_vendas_dia`; hoje e ontem somados na hora de
`historico_todos`) em peças, com a regra de kit e de linha da baixa. Grupo =
primeira palavra do nome, só para organizar a tela. Aviso de "acabando" e dias
de estoque não existem: dependem de regra do Ricardo (issue #252).

**Ajustar estoque da empresa** (Ricardo, 23/12/2026): na visão Empresa, cada
cor/tamanho da grade tem − / + e o número editável; "Salvar" na barra de baixo
grava tudo de uma vez no `estoque_saldo`. Só empresa, motivo opcional, quem tem
a página `estoque`. `POST ?tipo=meu-estoque-ajuste` (`lib/estoqueAjuste.js`),
histórico em `estoque_ajuste` (criada sozinha, na cópia de segurança; bloco
"Ajustes de estoque" na tela com antes → depois). O Saldo de Estoque soma os
ajustes depois da contagem na coluna "± Ajustes", para não virar "Diferença".
Regra em `ricapet-estoque`, §1.

**Montado na hora** (`lib/montagem.js`, Ricardo, 23/12/2026): produto que na
contagem só existe como "… Sem Carpete" (arranhadores de Madeira, Cara de Gato,
Parede, Rampa e Túnel, casinhas, Brinquedo Interativo, Degrau). Venda que sai da
empresa tira 1 sem carpete e os m² do pedaço no "Rolo de Carpete" da cor (saldo
em m² em `estoque_saldo`; a contagem física converte rolo em m²). Venda do Full
não mexe em nenhum dos dois: lá o produto vai pronto. Sem medida em
`AREA_M2_POR_PECA`, tira só o sem carpete.

## Fornecedores (`public/fornecedores.html`, dez/2026)

Pedido do Ricardo (23/12/2026): buscar **pelo menos 5 fornecedores por insumo
a cada trimestre do calendário** (jan-mar, abr-jun, jul-set, out-dez; o
trimestre zera sozinho). Insumos: rolo de carpete, madeira/MDF, adesivo e
embalagem (`INSUMOS` em `lib/fornecedores.js`). De cada fornecedor: contato,
cotação, nota (1-5), observação e anexo **por link** (Drive etc.; não sobe
arquivo).

- **Busca sem API**: a do Google (Custom Search) não aceita conta nova e
  fecha em 01/01/2027. Decisão do Ricardo: a busca é feita no Claude (site)
  ou no Gemini do Chrome. A tela copia um pedido pronto (`pedidoParaIa`,
  termos editáveis em kv `entrega_turbo:fornecedores_config`), a pessoa cola
  a tabela da resposta e cada linha vira **sugestão** (`importarSugestoes`;
  aceita tabela markdown, tabulação ou ` | `). O painel não chama nenhuma API
  externa nem roda no coletor.
- **Meta conta só confirmado**: sugestão não conta; a equipe confere, completa
  e clica em "Salvar e confirmar". Conta quem foi confirmado dentro do
  trimestre atual (`confirmado_em`, fuso de SP). Cadastro à mão já entra
  confirmado. Mesmo site no mesmo insumo não repete (índice único por
  domínio).
- Tabela `fornecedor` (criada sozinha), incluída na cópia de segurança.
  Rotas `?tipo=fornecedores-dados|-salvar|-importar|-termos-set` em
  `api/debug.js` (sessão + página `fornecedores`, default-deny: liberar em
  Acessos).

## Compras de fornecedores (`public/compras.html`, dez/2026)

Pedido do Ricardo (24/12/2026): todas as compras de fornecedor de cada mês, de
todos os anos, vindas do Omie. Acesso: página `compras` em `PAGINAS_PAINEL`
(default-deny); o Ricardo pediu para ele, o Nivaldo e a Michelle (liberar os
dois em `/acessos.html`, coluna "Compras"). Ricapet + Thapets somadas, com filtro.

- **Fonte (Ricardo, 28/12/2026, "não estão batendo" com a planilha dele):
  Recebimento de NF-e do Omie** (`produtos/recebimentonfe/`,
  `ListarRecebimentos`), o mesmo relatório que ele usa. Mês = **data do
  recebimento** da nota; valor = total da NF; nota cancelada e nota ainda sem
  data de recebimento ficam fora. Até essa data a fonte era Contas a Pagar por
  categoria marcada (data de emissão do título): o botão "Categorias que
  contam" saiu e a 1ª busca nova apaga as linhas antigas. O kv
  `entrega_turbo:compras_config` ficou sem uso.
- **Busca ao abrir a tela e no clique** ("Buscar do Omie"), nunca na coleta
  automática. Ao abrir (Ricardo, 28/12/2026: "assim que entrar na tela ela faz
  a busca") mostra o que está guardado e busca, salvo se as duas contas foram
  buscadas há menos de 30 min (a busca lê as notas de todos os anos):
  `?tipo=compras-buscar` (`lib/comprasOmie.js`), 100 notas por página, em
  partes de 8s por conta; a tela repete até terminar. Ao fim de uma passada
  completa, apaga a nota que sumiu do Omie. Nome do fornecedor vem da própria
  nota (`cRazaoSocial`); sem ele, do cache do Fluxo de Caixa
  (`entrega_turbo:omie_fornecedores_nomes:<conta>`).
- Tabela `compra_omie` (criada sozinha, `categoria = 'NFE'`, coluna
  `fornecedor_nome`, índice por `dia`, na cópia de segurança). "Procurar
  fornecedor" (`?tipo=compras-fornecedor&q=`) mostra o total das notas dele.
  A tela lê o total por mês × conta (`compras-dados`) e, no clique de um mês,
  as notas dele (`compras-mes`).
- Campos do `ListarRecebimentos` (`nIdReceb`, `dRec`, `nValorNFe`,
  `cCancelada`…) seguem a documentação do Omie e **ainda não foram conferidos
  com resposta real**: a leitura aceita variações e o estado da busca (kv
  `entrega_turbo:compras_sync`) guarda `diagnostico` com as chaves que vieram,
  notas canceladas e sem data de recebimento.

## Pagamentos (`public/pagamentos.html`, dez/2026)

Pedido do Ricardo (28/12/2026): ver mês a mês tudo o que foi **pago** no Omie
(fornecedores, prestadores, todos os pagamentos), Ricapet + Thapets, e achar
pagamento em duplicidade no mesmo mês. Página `pagamentos` em `PAGINAS_PAINEL`
(default-deny, liberar em `/acessos.html`), grupo Financeiro do menu.

- **Fonte:** `ListarMovimentos` (`financas/mf/`, a mesma consulta do Lucro por
  venda em `lib/lucroOmie.js`), só saída (`cNatureza` "P"), filtrada pela
  **data do pagamento**; 1 linha por pagamento em `pagamento_omie` (criada
  sozinha, na cópia de segurança). Rateio fica numa linha só, na categoria da
  maior parte, com as partes em `rateio` (a tela de categorias divide).
- **Busca ao abrir a tela e no clique** ("Buscar do Omie"), nunca na coleta
  automática. Ao abrir (Ricardo, 28/12/2026: "busque todas as vezes que entrar
  nela") a tela mostra o que está guardado e busca o mês atual; outro período
  só no botão. `POST ?tipo=pagamentos-buscar` (`lib/pagamentosOmie.js`), 1 mês × 1 conta,
  partes de 8s; a tela repete para cada mês do período. Ao fim do mês, apaga o
  que não veio de novo (estorno). Nomes de fornecedor: mesmo cache do Fluxo de
  Caixa/Compras. Leitura: `?tipo=pagamentos-dados&de=AAAA-MM&ate=AAAA-MM` (até
  24 meses, índice por `dia`).
- **Não pago** (Ricardo, 28/12/2026: "tudo que foi pago, tudo que não foi pago
  e tudo que paguei em duplicidade, mais voltado para análise"): na mesma
  busca, `ListarMovimentos` pelo **vencimento** do mês, só contas a pagar com
  valor em aberto (`nValAberto`, sem PAGO/LIQUIDADO/CANCELADO), gravadas em
  `conta_aberta_omie` (criada sozinha, na cópia de segurança). Atrasado =
  vencido antes de hoje (SP). "Pago com atraso" = pago depois do vencimento.
  Bloco "Análise do período" (só na tela): mês de maior pagamento e comparação
  com a média, concentração nos 5 maiores, maiores aumentos e fornecedores
  novos no último mês, pagos com atraso, vencidos, a vencer nos próximos 7
  dias e duplicidade.
- **"A pagar por fornecedor (Excel)"** (Ricardo, 02/01/2027): botão que baixa
  um `.xlsx` com as contas não pagas do período/filtro somadas por fornecedor
  (Ricapet e Thapets, atrasado e a vencer, do maior total para o menor) e uma
  2ª aba com cada conta. Só na tela (SheetJS 0.18.5 do cdnjs, no clique).
- **Duplicidade (Ricardo, 28/12/2026, "dois níveis")**, calculada na tela:
  mesma conta, mesmo mês, mesmo fornecedor e mesmo valor. **Provável** = 2 ou
  mais com o mesmo nº de documento (e a mesma parcela); **Conferir** =
  documento diferente ou vazio. Mesmo documento em parcelas diferentes cai em
  "Conferir".
- Campos do `ListarMovimentos` (`nCodCliente`, `cNumDocFiscal`, `cNumParcela`,
  `dDtVenc`...) seguem a documentação do Omie e **ainda não foram conferidos
  com resposta real**: o estado da busca (kv `entrega_turbo:pagamentos_sync`)
  guarda `diagnostico` com os campos que vieram.

## Cópia de segurança do banco (`scripts/backup/`, dez/2026)

`backup_painel.py` roda no computador do Ricardo e baixa, página por página,
`?tipo=backup` (`lib/backup.js`, só leitura, só com `CRON_SECRET`) para um
arquivo SQLite em `C:\BACKUP_PAINEL`. Lista de permissão em `lib/backup.js`:
**tabela nova que só exista aqui precisa ser incluída lá**. Tokens de
marketplace ficam de fora. Nunca usar GitHub Actions deste repo para isso: o
repo é público e os arquivos gerados também seriam.

## Bipagem (`public/bipagem.html`): n_id_pedido ≠ order_id, precisa resolver

`bipagem_diaria.n_id_pedido` (mandado pelo `checkout_bipagem.py`/RobotOmie)
**não é** o `order_id` nem o `shipment_id` de nenhum marketplace — é o
`codigo_pedido` **interno da Omie** (confirmado empiricamente, com dado
real de produção). Cruzar direto contra `historico_todos.order_id` (que é
o que "Bipado × Devolvido por operador" e "% devolução" precisam) sempre
dava zero batidas.

Cadeia de tradução confirmada (`lib/bipagemResolver.js`):
```
n_id_pedido (codigo_pedido da Omie)
  → Omie ConsultarPedido → cabecalho.origem_pedido:
      "SHP" (Shopee)        → informacoes_adicionais.numero_pedido_cliente
                               JÁ é o order_id — 1 chamada.
      "MLV" (Mercado Livre) → numero_pedido_cliente é, na verdade, o
                               shipment_id — precisa de mais 1 chamada
                               (GET /shipments/{id} na API do ML) pra
                               pegar o order_id de verdade — 2 chamadas.
  → resultado vai pra bipagem_diaria.order_id_resolvido
```
- Botão "Resolver pendentes" em `bipagem.html` (`?tipo=bipagem-resolver-
  pendentes` em `api/debug.js`, no máximo 50 linhas por clique) **e, desde
  dez/2026 (decisão do Ricardo, pra "quem bipou" aparecer sozinho no Status
  dos Pedidos), automático 1x por hora** no coletor, junto com a conferência
  de entrega: até 50 linhas, mais recentes primeiro, teto de 8s
  (`resolverBipagensPendentes`, `lib/bipagemResolver.js`, usada pelos dois).
- `responderVisaoBipagem` (`api/analytics-todos-data.js`) cruza contra
  `order_id_resolvido`, não mais `n_id_pedido` — pedidos ainda não
  resolvidos ficam de fora do cruzamento (contam em `nao_resolvidos` no
  retorno) até alguém clicar em "Resolver pendentes".
- Colunas `order_id_resolvido`/`marketplace_resolvido`/`resolvido_em`/
  `resolver_erro` em `bipagem_diaria` — migração idempotente já embutida em
  `?tipo=adicionar-coluna-tipo` (`api/debug.js`), não precisa de passo
  manual separado.
- **`resolver_erro`**: quando uma linha falha em resolver (pedido apagado
  na Omie, `numero_pedido_cliente` vazio, etc.), fica marcada aqui em vez
  de ficar só com `order_id_resolvido IS NULL` — sem isso o botão "Resolver
  todos os pendentes" reprocessava pra sempre o mesmo lote de 50 que falha
  por inteiro (ordenado por `bipado_em_ts DESC`, então é sempre o mesmo
  topo), o "restantes" nunca saía do lugar e parecia que o botão não fazia
  nada (aconteceu de verdade em produção — 1.741 pendentes praticamente
  parados após rodar o loop). A busca de pendentes (`bipagem-resolver-
  pendentes`) exclui `resolver_erro IS NOT NULL`; o resumo de erros
  agrupados (`resumo_erros` na resposta) aparece direto na tela de bipagem
  ao final do loop, sem precisar abrir o console do navegador. `nao_resolvidos`
  no dashboard continua contando essas linhas normalmente (ainda não
  entraram no cruzamento) — só param de ser retentadas automaticamente.

- **Correções de 24/12/2026** (log `[bipagem-resolver]`, 1x/hora, mostra o
  resultado da rodada e a situação das bipagens dos últimos 16 dias):
  - `bipagem_diaria.data` vem do robô como **DD/MM/AAAA**, então filtro de
    intervalo por ela pegava dias errados (só 21-31 de cada mês). Filtro por
    período usa `bipado_em_ts` (segundos), com índice `idx_bipagem_diaria_ts`
    (`garantirIndiceBipagemTs`). Afetava "Quem bipou" do Status dos Pedidos e
    a conferência `[ml-geral-bipagem]`.
  - Em pedido ML recente o Omie traz o número do **pedido** (2000…) no lugar
    do envio, e `/shipments` dá 404: o resolvedor confere em `/orders/{id}` e
    usa esse número (1 chamada a mais só no 404).

### Devoluções e reclamações na tela de Bipagem (set/2026)

`bipagem.html` tem uma tabela unificada no rodapé ("Devoluções e
reclamações localizadas no período") com filtro por Origem
(Devolução/Reclamação) e por Motivo — antes só existia devolução, sem
coluna de motivo nem filtro nenhum.

- **Devolução** = produto físico voltando (ML ou Shopee). **Reclamação** =
  claim do Mercado Livre de mediação/disputa que o cliente abriu mas que
  **nunca** envolveu devolução física — antes desse recurso, esses claims
  eram simplesmente descartados (nunca persistidos em lugar nenhum). Shopee
  não tem essa distinção nesta integração: `lib/shopeeReturns.js` só expõe
  devolução (não existe endpoint de "disputa sem devolução" sendo usado
  aqui), então reclamação hoje é exclusiva do Mercado Livre.
- **Zero custo extra de API**: `lib/mlClaims.js` já buscava todos os claims
  do período pra filtrar devolução (`claimEhDevolucao`, heurística baseada
  em `available_actions` tipo `return_review_*` — ver comentário no topo do
  arquivo, inferida empiricamente, não documentada pelo ML). Antes,
  qualquer claim que não batesse essa heurística era jogado fora;
  - **✅ Bug real corrigido — devolução fechada nunca era detectada (set/2026)**:
    confirmado com dado real de produção (`?tipo=ml-claims-resumo`, conta
    Thapets: 5 claims no período, todos `status: "closed"`,
    `available_actions` vazio nos 5) que o critério original
    (`return_review_*` em `available_actions`) só funciona enquanto o claim
    do Mercado Livre está ABERTO — assim que o ML fecha o claim,
    `available_actions` esvazia pra todo mundo, e toda devolução já
    concluída virava "reclamação" na marra, mesmo sendo produto físico que
    voltou de verdade. `claimEhDevolucao` ganhou um 2º critério que
    sobrevive ao fechamento: `claim.type === 'returns'` (constante
    `TIPOS_DEVOLUCAO`) — o próprio ML já categoriza o claim como devolução
    formal desde a criação, campo que não é limpo quando o claim fecha.
    Qualquer um dos dois critérios basta. `type: "returns"` não garante que
    o produto voltou fisicamente (o vendedor pode ter vencido a disputa,
    `return_review_fail`) — é "cliente abriu devolução formal", não
    "confirmado que voltou"; conferir `devolucao_status`/`devolucao_motivo`
    na tela pro desfecho real. `?tipo=ml-claims-resumo` agora também expõe
    `tipos_esperados_devolucao` no diagnóstico, junto do
    `acoes_esperadas_devolucao` que já existia.
  `buscarClaimsClassificadosPeriodo` (mesmo arquivo) reaproveita a MESMA
  busca (2 chamadas por conta: `opened` + `closed`) e só separa em dois
  mapas (`devolucoes`/`reclamacoes`) em vez de descartar um deles — não
  aumenta a frequência nem o número de chamadas do throttle de 30 min
  (`INTERVALO_MINIMO_DEVOLUCOES_MS`, `api/collect.js`).
- **Sem dicionário de motivo**: nem devolução nem reclamação têm hoje uma
  tradução de `reason_id`/`reason` pra texto legível — a coluna "Motivo"
  mostra o código cru que vem da API do marketplace (ML: código numérico
  tipo `reason_id`; Shopee: string tipo `reason`, só pra devolução). Se
  precisar de texto amigável no futuro, esse mapeamento ainda não existe em
  lugar nenhum do repo e precisaria ser construído (idealmente confirmado
  com dado real de produção antes, como o resto das heurísticas deste
  arquivo).
- **Persistência**: novas colunas em `historico_todos` — `reclamado`,
  `reclamacao_claim_id`, `reclamacao_status`, `reclamacao_motivo`,
  `reclamacao_tipo` (espelham as 4 colunas de devolução que já existiam).
  Migração **manual**, não roda sozinha: precisa de
  `POST /api/debug?tipo=adicionar-coluna-tipo&secret=CRON_SECRET` uma vez
  depois do deploy — sem isso `marcarReclamacao`/o cruzamento em
  `responderVisaoBipagem` falham (coluna inexistente).
- **Mutuamente exclusivas no mesmo pedido**: um claim é classificado como
  devolução OU reclamação a cada ciclo, nunca os dois. Se uma reclamação
  "gradua" pra devolução física depois (claim muda de estágio e passa a ter
  ação de devolução), `marcarDevolucao` (`lib/historicoTodos.js`) zera os
  4 campos de reclamação daquele pedido — evita ficar mostrando como
  "reclamação em aberto" um pedido que já virou devolução resolvida.
- `registrarHistoricoTodos` preserva os campos de reclamação entre
  re-sincronizações normais de pedido, do mesmo jeito que já fazia com
  devolução (o fluxo normal de coleta de pedidos não sabe nada sobre
  devolução/reclamação — só quem grava isso é `enriquecerDevolucoes`).

## "Atraso total (7 dias)" da TV: Flex pelo prazo oficial do ML (dez/2026)

Decisão do Ricardo (22/12/2026): o atraso do Flex conta pelo prazo do Mercado
Livre (`/shipments/{id}/sla`), não por "sair no mesmo dia". O SLA só é buscado
enquanto o pedido espera; ao resolver, o prazo guardado era trocado pelo
calculado (21h do dia da venda), e venda da tarde coletada na manhã seguinte
virava atraso falso. Agora pedido resolvido mantém o prazo guardado
(`reverificarStatusPedido` e o `ON CONFLICT` de `registrarHistoricoFlex`). O
calculado só vale quando nunca houve SLA. Pedido Flex sem prazo oficial fica
fora do total e é contado em `atrasoSemana.flex_sem_prazo_oficial`;
`atrasoSemana.por_dia` traz os atrasados por dia da coleta e origem.
Feriado (Ricardo, 25/12/2026): se o limite de manuseio do shipment
(`extrairPrazoDespacho`, o mesmo do ML geral, sem chamada nova) cai num dia
depois do SLA, vale o limite (`verificarFlex`, data sem hora = 21h daquele
dia); log `[flex-prazo]`. Motivo: Flex vendido no Natal vencia 21h na TV e o
app do ML mandava entregar segunda.
Log `[flex-prazo-diag]` (25/12/2026): no Flex o shipment não traz
`estimated_handling_limit`; o dia vem em `shipping_option.estimated_delivery_limit`
(igual ao dia do SLA nos pedidos conferidos), que entrou junto no limite para
pedido sem SLA. O log mostra `sem_sla=` e exemplos. Vale também para Turbo e Agora do ML (mesma `verificarFlex`). Turbo da Shopee
(`prazoTurboShopee`, `lib/shopeeOrders.js`): se o `ship_by_date` da Shopee cai
num dia depois das 4h, vale o da Shopee (Ricardo, 25/12/2026: "corrigir as
outras entregas também").
Pedidos resolvidos antes da correção: `lib/prazoFlexHistorico.js` busca o SLA
de novo dentro da coleta (4s por rodada, 1 chamada por pedido dos últimos 8
dias, no máximo 2 passadas) e se desliga sozinho (kv
`entrega_turbo:flex_prazo_oficial_correcao`).

## Aviso de coleta parada na TV (dez/2026)

Faixa no topo da `tv.html` quando a última coleta do Flex tem 15 min ou mais
(amarela) ou 30 min ou mais (vermelha), só seg-sáb das 6h às 18h de Brasília,
contando a partir das 6h. Não avisa ninguém fora da TV (issue #230).

## "ML geral" da TV segue a data de envio do ML (24/12/2026)

Ricardo, 24/12/2026: a TV mostrava 119 pedidos ML geral "vencendo hoje às
16h" enquanto o app do ML tinha 5 para enviar. Eram pedidos com "Para enviar
no dia 30 de dezembro / 4 de janeiro" (envio padrão, etiqueta adiada pelo ML).
Decisões dele: **esconder até o dia** esses pedidos e **todo pedido seguir a
data da plataforma** (Shopee já usava `ship_by_date` e Flex o SLA do ML).

- `buscarDetalhesShipment` (`lib/mlAllOrders.js`) guarda `prazo_despacho`
  (`estimated_handling_limit` / `buffering` de `shipping_option` ou
  `lead_time`, vale a mais tarde), sem chamada nova. Coluna
  `historico_todos.prazo_despacho`, criada sozinha na 1ª gravação; gravação
  sem a data não apaga a que existe. Campos da documentação do ML, **ainda não
  conferidos com resposta real**.
- TV e Status dos Pedidos: ML geral vence na data **e hora** informadas pelo
  ML (Ricardo, 24/12/2026: "não até as 16h, o prazo daquele pedido"); só
  quando o ML manda o dia sem hora (meia-noite) vale 16h daquele dia
  (`prazoDespachoMl16h`); dia futuro fica apagado como "dia seguinte", dia
  passado é atraso. Sem a data, segue a regra antiga (próximo 16h).
- Todo pedido ML geral aguardando aparece na TV (Ricardo, 24/12/2026, voltou
  atrás do "esconder até o dia": "quero que os pedidos apareçam normalmente").
  Com data do ML num dia futuro: card apagado de "dia seguinte", com
  "📅 Enviar <dia>". Sem data e `status_substatus = 'buffered'`: card sem
  relógio "🏷️ Etiqueta não liberada", no fim da fila (igual à NF-e abaixo).
  `etiquetaAindaNaoLiberada` (`lib/historicoTodos.js`) ficou sem uso.
- Conferência (Ricardo, 24/12/2026: ML geral caiu de 119 para 109 num dia sem
  despacho): log `[ml-geral-saiu]` em cada reconferência lista quem saiu da
  lista e por quê (cancelado ou status/substatus do ML); log
  `[ml-geral-conferencia]` 1x por dia lista pedidos ML dos últimos 15 dias que
  saíram sem bipagem nem cancelamento (`listarMlSaidosSemBipagem`). Só leitura,
  sem chamada nova ao ML.
  Junto, `[ml-geral-bipagem]` cruza esses pedidos com o relatório de bipagem
  (`bipagem_diaria.order_id_resolvido`, últimos 16 dias): mostra se foram
  bipados no galpão e a marcação não chegou ao painel, ou se não há bipagem.
- Na reconferência de 10 min, pedido ainda no galpão (`ready_to_ship`/
  `handling`) busca também o prazo oficial do ML (`/shipments/{id}/sla`,
  `buscarSlaShipment`, o mesmo do Flex) e ele passa a valer como
  `prazo_despacho`. Motivo: `estimated_handling_limit` dava "hoje" para
  pedido que a tela do ML mandava levar "segunda-feira" (feriado de Natal;
  Ricardo, 24/12/2026). 1 chamada a mais por pedido, mesmo teto de 4s. O log
  `[ml-geral-recheck]` mostra `sla_consultados`/`sla_com_data`/`sla_mudou_dia`
  e até 3 exemplos (pedido:substatus:limite=dia:sla=dia).
- Pedido com etiqueta adiada pelo ML ("Para enviar amanhã", envio padrão)
  fica com status `pending` e não buscava o prazo oficial: a TV mostrava
  "hoje 16h" (Ricardo, 27/12/2026: "todos os pedidos puxem a data correta do
  ML"). Agora `pending` também busca o SLA, na entrada e na reconferência;
  para ele vale a data mais tarde entre o SLA e a do envio (`maisTarde`).
  Log `[ml-geral-pendente]` mostra até 5 exemplos com as datas cruas do ML.
- Desde 24/12/2026 (Ricardo: "padronize, cada pedido faz a conferência de
  quando é para entregar") o prazo oficial também é buscado **na entrada** do
  pedido (`coletarNovosParaHistoricoTodos`), não só na reconferência: pedido
  ML no galpão, fora de Flex/Full, já chega com o mesmo prazo que o Flex usa.
- Sem data do ML e `status_substatus = 'invoice_pending'` ("Informe a NF-e
  já emitida"): o ML só dá o dia de envio depois da nota. A TV mostra o card
  sem relógio, "📄 Falta enviar NF-e", no fim da fila, fora de críticos e
  atrasados (Ricardo, 24/12/2026). Quando a data chega, o relógio volta.
- Reconferência do ML geral (`reverificarPendentesMlTodos`): o teto de 4s
  cobre ~30 pedidos por rodada e antes eram sempre os mesmos (os mais
  antigos). Agora vai primeiro quem não tem `prazo_despacho` e depois o resto
  em rodízio (kv `entrega_turbo:ml_todos_recheck_rodizio`). Log
  `[ml-geral-recheck] pendentes=… sem_data=… reconferidos=… com_data_agora=…`
  mostra se a data do ML está chegando.

## Telas que não carregam (dez/2026, causa achada)

Desde 21/12/2026 algumas chamadas de `/api/analytics-todos-data` (rota de
Vendas, Indicadores, Lucratividade, Metas, Status dos Pedidos e Expedição)
estouram a memória ou passam de 300 s; quando uma trava, as outras da mesma
instância caem juntas. O log da Vercel não mostra a query, então cada
chamada agora registra `[analytics] inicio/fim visao=… pagina=… de=… ate=…
<ms> rss=<MB>` (sem a sessão).

Causa principal reproduzida localmente (22/12/2026): `dataFusoLoja`
(`lib/registrosPonto.js`) criava um `Intl.DateTimeFormat` por chamada, e as
metas dos Indicadores (`?visao=relatorios&acao=metas`) a chamavam até 4x por
venda de 2 meses. **Nunca criar `Intl.DateTimeFormat` dentro de laço**: usar
um só, no topo do módulo. Se voltar a acontecer, procurar nos logs qual
chamada tem `inicio` sem `fim`.
`lib/kv.js` repete leitura/gravação até 2 vezes em falha passageira do Turso.

## Saldo de Estoque: conta linha a linha (`public/estoque-saldo.html`, dez/2026)

Pedido do Ricardo: ver por produto "contado em [data] − vendidos + devolvidos =
saldo", e o antes/depois de um recálculo com a regra de kit do PR #279.
`?tipo=estoque-calculo` (`api/debug.js`, sessão + página `estoque`) chama
`lib/estoqueCalculo.js`: lê a contagem do JSONBin (data por célula), o
`estoque_saldo` e só as linhas de `estoque_baixas` aplicadas ou revertidas
depois da contagem mais antiga (índices `aplicado_em`/`revertido_em`, criados
na 1ª chamada). Só leitura; a soma é feita no navegador. Clique na linha abre
a lista de pedidos. Detalhe da regra: skill `ricapet-estoque`, regras §3.

## Fechamento Mensal (`public/fechamento.html`, out/2026)

Painel do fechamento mensal que o Ricardo faz no próprio computador
(sistema em `C:\FECHAMENTO`, fora deste repo, gera uma planilha Excel com
uma aba por mês, ex. "26 - Setembro").

- **Fluxo**: `C:\FECHAMENTO\01 EXECUTAR\99_enviar_painel.bat` →
  `scripts/fechamento/enviar_fechamento.py` (openpyxl, `data_only=True`)
  monta o JSON de UM mês → `POST /api/debug?tipo=fechamento-enviar&secret=
  CRON_SECRET` → `lib/fechamento.js` valida (lista de permissão de campos)
  e grava no Turso. A tela só lê (`?tipo=fechamento-dados`, sessão de admin
  + página `fechamento`, em `TIPOS_SESSAO_ADMIN`). CPU ~zero, sem cron, sem
  API externa. Rotas dentro de `api/debug.js` porque o projeto já está no
  limite de 12 Serverless Functions do Hobby.
- **Rota independente de onde o fechamento roda**: hoje quem envia é o PC
  do Ricardo, mas o dono quer, no futuro, rodar o fechamento num servidor
  web (projeto à parte). Por isso o contrato é só "POST de JSON + secret";
  campo `origem` registra quem enviou. Não acoplar nada da rota/do formato
  a caminho de Windows, .bat ou openpyxl.
- **Planilha padrão**: `C:\FECHAMENTO\05 FECHAMENTOS\AAAA_MM\Fechamento_
  <Mês>_<AA>.xlsx` — o script pega a subpasta `AAAA_MM` mais recente pelo
  nome; `--arquivo` sobrepõe.
- **Chaves no `kv_simples`**: `entrega_turbo:fechamento:AAAA-MM` (mês
  completo) e `entrega_turbo:fechamento_indice` (resumo de todos os meses,
  alimenta o seletor e a evolução de 12 meses sem ler cada mês). Reenviar
  um mês substitui o anterior.
- **Parser guiado por rótulos**, não por posição ("Custos Mensais",
  cabeçalho "porcentagem/Meta/Resultado", nomes de canal, "Cor"/"Modelo"
  + "Unidades", "Data"+"Referente"/"REFERENCIA", "Algo Errado"/"OK").
  Suporta de fev/2022 em diante: com vários "Custos Mensais" na aba, vale o
  bloco com mais campos achados (nas abas antigas há um 2º só como título
  dos lançamentos). Faturamento sem total no resumo vem, nesta ordem, do
  quadro de metas, da célula "Faturamento total" ou da soma das linhas por
  canal, sempre com aviso no painel. 2021 e jan/2022 não têm o resumo e são
  pulados no `--todos`.
  Planilha salva por script (fórmulas sem valor em cache) é recusada com
  aviso claro, em vez de enviar zeros.
- **Dados sensíveis, repo público**: OBS dos lançamentos nunca é enviada;
  CPF/CNPJ é removido dos textos no script E de novo no servidor. Nunca
  commitar planilha real — `scripts/fechamento/exemplo/gerar_exemplo.py`
  gera uma 100% inventada para testes (os `.xlsx` gerados ficam no
  `.gitignore`, assim como `painel_config.ini`).
- **Metas**: o status (dentro/fora) é calculado na tela pelo tipo da linha
  (custo — taxas, CMV, custos fixos — bom é ficar abaixo da meta;
  resultado — contribuição, lucro — bom é ficar acima), não pelo sinal da
  coluna "Resultado" da planilha (guardada como `resultado_planilha`).
- Página `fechamento` faz parte de `PAGINAS_PAINEL` (default-deny, ver
  "Controle de acesso por página") — precisa ser liberada em `/acessos.html`.
- Instalação/uso no computador do Ricardo: `scripts/fechamento/README.md`.

## BI Estratégico (`public/bi.html`, dez/2026)

Dashboard de Curva ABC e desempenho comercial, pedido pelo Ricardo a partir
de uma especificação da metodologia (Curva ABC por faturamento, depois por
margem de contribuição, depois estoque/cobertura — "Calculadora SAI").
**Fase 1 implementada** (faturamento); margem (fase 2), estoque/cobertura
(fase 3) e frete/comissão reais + publicidade (fase 4) ainda não.

- **Fonte:** só `historico_todos` (ML + Shopee, Ricapet + Thapets) — nenhuma
  chamada de API nova. Amazon, Magalu, Shein e Site não têm itens por SKU no
  sistema e ficam fora da análise por produto.
- **Pré-agregado** (`lib/biVendas.js`): `bi_vendas_dia` (dia × marketplace ×
  conta × SKU) e `bi_pedidos_dia` (dia × marketplace × conta). Tabelas criadas
  sozinhas na 1ª chamada (`garantirTabelasBi`). Reagregação APAGA e regrava
  os dias processados — nunca duplica, e mudança de status entra na próxima
  rodada. `api/collect.js` reagrega os **últimos 35 dias a cada 6h** (era 1h até dez/2026)
  (`INTERVALO_MINIMO_BI_MS`, só leitura do Turso, ~20 mil linhas/rodada).
  Histórico mais antigo: botão **"Reprocessar histórico"** na aba Qualidade
  dos dados (só super_admin; `POST ?visao=bi&acao=reprocessar`, 31 dias por
  chamada, a tela faz o loop).
- **Leitura:** `api/analytics-todos-data.js?visao=bi` (sessão de admin +
  página `bi`, default-deny em `PAGINAS_PAINEL`). Lê só as tabelas
  agregadas, filtra canal/conta e devolve período atual + comparação; a
  Curva ABC e os comparativos são calculados no navegador.
- **Regras (aprovadas no planejamento):** dia = data da venda no fuso de SP;
  faturamento bruto = Σ preço × qtd; cancelado = pedido cancelado de forma
  definitiva (flag `cancelado`, categoria `cancelado` ou status
  `cancelled`/`CANCELLED`; `IN_CANCEL` ainda não conta); devolvido = flag
  `devolvido` (pedido inteiro sai); **faturamento válido = bruto − cancelado
  − devolvido** (base da Curva ABC). ABC com cortes exatos sobre o %
  acumulado: A ≤ 80%, B ≤ 95%, C > 95% (validado com o Cenário B da
  especificação). SKU → produto/cor/tamanho é resolvido na leitura pela
  tabela atual (`lib/tabelaProdutos.js`): corrigir a TABELA_AUXILIAR corrige
  o histórico sem reprocessar. Valor recebido e lucro **não** são calculados
  aqui (ficam no Fluxo de Caixa e no Fechamento).
- **Devolução só sai do faturamento com reembolso (Ricardo, 22/12/2026)**:
  `devolucaoReembolsada` (`lib/biVendas.js`) exige `devolvido = 1` **e**
  `historico_todos.devolucao_reembolsado = 1`. Vale no BI, nos Relatórios,
  no Lucro por venda e em Metas (`situacao = 'devolvido'` em
  `montarVendasPeriodo`). Reembolso: ML = claim fechado com
  `resolution.benefited` "complainant" ou `resolution.reason` de reembolso
  (`claimFoiReembolsado`, `lib/mlClaims.js`); Shopee = devolução com status
  `REFUND_PAID`. Devolução ainda aberta, ou que o vendedor ganhou, continua
  na venda. **Campos da documentação dos marketplaces, ainda não conferidos
  com dado real** — `?tipo=ml-claims-resumo` mostra `resolucoes_vistas`.
  A coluna é criada sozinha (`garantirColunaReembolso`) e preenchida pela
  rodada de devoluções (30 min, janela de 60 dias); pedido mais antigo fica
  NULL e não conta como devolvido. Estoque (volta da peça) e "% devolução"
  da Expedição continuam usando só `devolvido` (produto físico).

## Transparência Financeira (`public/transparencia.html`, dez/2026)

Dashboard para o Ricardo apresentar à equipe a situação financeira dos
últimos 3 anos (faturamento, custos, rentabilidade, simuladores de nova
jornada e de aumento salarial, novo galpão e tela de conclusão), com modo
apresentação em tela cheia (setas ← → navegam; sem menu, filtros nem área
administrativa).

- **Fonte única: o Fechamento Mensal** (kv `entrega_turbo:fechamento:AAAA-MM`).
  Cobre todos os canais e já é consolidado (Ricapet + Thapets); por isso a
  tela NÃO soma API de marketplace/Omie (seria contar a mesma venda duas
  vezes). Complemento: pedidos/ticket médio de `bi_pedidos_dia` (só ML+Shopee).
- `lib/transparencia.js` monta um resumo compacto de todos os meses e guarda
  em kv `entrega_turbo:transparencia_base`, com assinatura do índice do
  fechamento: enquanto ninguém reenviar um mês, abrir a tela lê 2 linhas do
  kv; reenviou, reconstrói uma vez. Rotas em `api/debug.js` (sessão de admin
  + página `transparencia`, default-deny): `transparencia-dados` e
  `transparencia-premissas-set` (POST).
- **Todos os cálculos** ficam em `public/assets/transparencia-calc.js` (mesmo
  arquivo usado nos testes). CMV e taxas vêm do quadro de metas da planilha;
  os lançamentos de custo são classificados em grupos (fixa, variável,
  empréstimo, retirada, investimento). Sem classificação confirmada, vale uma
  sugestão automática por palavra-chave, sempre sinalizada na tela.
- **Premissas** (kv `entrega_turbo:transparencia_premissas`): classificação
  dos custos, IPCA, tratamento da retirada dos sócios, dados da equipe
  (folha total, nunca por pessoa), jornada, galpão, projeção e textos da
  conclusão. Nunca alteram o histórico. Simulações aparecem marcadas como
  PROJEÇÃO; sem folha/INSS patronal informados, os simuladores ficam
  indisponíveis em vez de estimar.
- A tela de conclusão mostra, ao lado de cada frase, o número que a sustenta,
  e avisa o Ricardo (fora do modo apresentação) quando o dado não confirma a
  frase (decisão do Ricardo: os números decidem a mensagem).
- Aba **Pedidos × lucro**: compara volume (pedidos ML+Shopee do BI quando
  há 2+ anos completos; senão peças vendidas do Fechamento), faturamento e
  lucro por média mensal. Lucro nesta aba = **Lucro Líquido da própria
  planilha** (`resumo.lucro_liquido`, decisão do Ricardo, 14/12/2026), não
  o resultado recalculado pela classificação dos custos. "Se manteve" = variação dentro
  de ±`produtividade.tolerancia_pct` (padrão 5%, editável). A frase só diz
  "o lucro não aumentou" quando o dado confirma; se não confirma, o admin vê
  aviso. Produtividade por pessoa usa `produtividade.pessoas_por_ano`
  (informado na própria aba).
- As regras da nova jornada (42h a partir de 16/12/2026, 40h em dez/2027)
  são premissas informadas pela empresa, não validadas aqui.

## Lucro por venda (`public/lucro.html`, dez/2026)

Tela no estilo do Seconds: lucro de cada venda ML + Shopee. Regras decididas
pelo Ricardo em 18/12/2026 (detalhe no topo de `lib/lucroVenda.js`):

- lucro bruto = venda − comissão − frete − CMV − imposto; lucro líquido =
  bruto − custo fixo. Venda = Σ preço × qtd (base do BI).
- Comissão e frete **reais** por pedido, em `lucro_pedido` (tabela criada
  sozinha), preenchida pela coleta a cada 15 min (`preencherCustosPedidos`):
  ML `order_items[].sale_fee × qtd` + `/shipments/{id}/costs` (senders[0].cost);
  Shopee `get_escrow_detail` (commission+service+transaction fee; frete =
  −final_shipping_fee). Campos ainda **não conferidos com pedido real**:
  comparar algumas vendas com o Seconds/marketplace antes de confiar.
  Falha fica gravada com `erro` e é tentada de novo depois de 6h. Janela de
  35 dias (`DIAS_JANELA`, era 7; Ricardo, 18/12/2026): vendas do mês todo se
  completam sozinhas, ~60 pedidos por marketplace a cada rodada.
- CMV = custo do SKU (TABELA_AUXILIAR) + "CMV extra" rateado (FIXO GERAL/
  Comissão Costureiras, Insumos e Frete; grupos FRETE e MARKETING).
- Imposto = 10% da venda (`IMPOSTO_PCT`).
- Custo fixo rateado = FIXO COM PESSOAL, FIXO GERAL (menos os 3 acima), IOF,
  PRESTADOR, SISTEMA, TARIFA BANCARIA, PRONAMP, RETIRADAS/APORTES e SOCIOS,
  mais (Ricardo, 18/12/2026) grupos que começam com ADS, AFILIADOS, FULL ou
  MINHA PAGINA, CANCELAMENTO DE TARIFAS, SITE e lançamento sem REFERENCIA,
  de qualquer conta. IMPOSTO e IMPOSTOS ML (prefixo IMPOSTO) ficam fora. Grupo novo cai em "não classificado" (aviso na tela).
- Rateio: custos do mês ÷ faturamento válido ML+Shopee do mesmo mês
  (`bi_vendas_dia`). Fonte dos custos (Ricardo, 18/12/2026): **Omie direto**
  (`lib/lucroOmie.js`) — contas PAGAS no mês pela data do pagamento,
  Ricapet + Thapets, `ListarMovimentos` + `ListarCategorias` (grupo =
  categoria "pai"). Vale sempre que o Omie tiver o mês. O coletor confere a
  cada 10 min e busca 1 vez por dia cada combinação (mês atual e anterior ×
  conta), uma por rodada, teto de 8s; guarda só o total por grupo/categoria
  em kv `entrega_turbo:lucro_custos_omie` (com `diagnostico` dos campos,
  ainda **não conferidos com resposta real**). Mês atual compara o pago até
  hoje com o faturamento até hoje. Sem Omie, usa o último **Fechamento
  Mensal** até o mês, marcado "estimado"; mês incompleto no BI gera aviso.
- Leitura: `api/analytics-todos-data.js?visao=lucro` (sessão + página `lucro`,
  default-deny), no máximo 31 dias; cálculo no navegador.
- **Aba "Meta × atingido" (dez/2026)**: a partir do modelo de planilha do
  Ricardo. Meta = % sobre o faturamento (comissão **+ frete**, CMV do produto,
  imposto, custo variável = CMV extra do Omie) + custo fixo em R$/mês, meta de
  faturamento opcional e faturamentos da simulação — digitados na própria aba
  e salvos em kv `entrega_turbo:lucro_metas` (`lib/lucroMetas.js`, rota
  `?tipo=lucro-metas-set`, sessão + página `lucro`). Valores em R$ nunca ficam
  no código (repo público). Atingido = mesmos números da aba Vendas, só das
  vendas com lucro calculado (ML + Shopee). Custo fixo da meta no período =
  meta do mês × fração de dias × parte das vendas do filtro. Mostra também
  ponto de equilíbrio (custo fixo ÷ (1 − soma dos %)) e a simulação por
  faturamento. Tudo calculado no navegador.

## Metas (`public/metas.html`, dez/2026)

Pedido do Ricardo a partir da planilha "META": quanto ele lucra se o mês
fechar em 500 mil, 600 mil, 700 mil, 800 mil, 900 mil ou 1 milhão, ao lado do
que já foi atingido. Tela própria no menu (depois de Lucratividade), página
`metas` em `PAGINAS_PAINEL` (default-deny, liberar em `/acessos.html`).

- **Mesmos dados e cálculo da aba "Meta × atingido" do Lucro por venda**
  (`?visao=lucro` e `?tipo=lucro-metas-set`, que aceitam a página `lucro` OU
  `metas`). Nenhuma chamada de API nova; tudo calculado no navegador.
- Topo: objetivo do mês (`faturamento_meta_mes`; vazio = 500 mil; atingido, sobe sozinho de 100 mil em 100 mil só na tela, Ricardo 29/12/2026), lucro no
  objetivo, faturado até agora (% do objetivo) e ritmo do mês.
- Tabela no desenho da planilha (dez/2026, "idêntica ao print"): colunas do
  objetivo até 1 milhão, de 100 mil em 100 mil (objetivo destacado). Linhas:
  Lucro líquido %, Faturamento, Comissão + frete, CMV, Imposto, Custo fixo
  (não altera), Custo variável, Total de custos, Lucro líquido R$ e "Lucro a
  mais" (diferença para a coluna anterior). Com 24/22/8/10% e custo fixo de
  130.180 dá exatamente os números da planilha (49.820 … 229.820, +36.000 a
  cada 100 mil).
- Meta × atingido linha a linha, ponto de equilíbrio e avisos ficam em
  "Detalhes" (recolhido), no fim. Metas no kv `entrega_turbo:lucro_metas`
  (o mesmo do Lucro por venda; a tela Metas não mexe em `cenarios`).

## Relatórios: Indicadores Financeiros e Vendas (`public/indicadores.html`, `public/vendas.html`, dez/2026)

Cópia das telas Relatórios > Indicadores Financeiros e Relatórios > Vendas do
Seconds, pedida pelo Ricardo ("clone exatamente"), com o visual do nosso
design system. **Fase 1** (estas duas telas). Fase 2 (feita, exceto T.O. por pedido): data de aprovação do
pagamento, janelas de detalhe da comissão/frete e T.O. (taxa operacional ML).
Fase 3: Lucratividade por anúncio — feita, ver seção seguinte.

- **Fonte:** a mesma do Lucro por venda — `historico_todos` + `lucro_pedido`
  (comissão/frete reais), via `montarVendasPeriodo` em
  `api/analytics-todos-data.js` (`?visao=relatorios&pagina=indicadores|vendas`,
  no máximo 31 dias; `&acao=metas` devolve dia/mês/ano atual × anterior).
  Nenhuma chamada de API nova. Cálculo no navegador
  (`public/assets/relatorios-calc.js`, também usado pelo servidor e testes).
- **Regra (igual ao Seconds, conferida com os números dele):** venda = Σ preço
  × qtd; L. bruto = venda − comissão − frete; lucro = L. bruto − CMV − custo
  fixo − imposto; custo fixo e imposto = % da conta sobre a venda; faixas =
  prejuízo (lucro < 0) / abaixo / acima do lucro ideal % da conta.
  **Diferente do Lucro por venda** (que rateia o custo fixo real do Omie e usa
  10% de imposto): aqui é % fixo por conta, como no Seconds.
- **Parametrização %** (custo fixo, imposto e lucro ideal por conta) e metas
  (faturamento e lucro líquido por conta, diário/mensal/anual): kv
  `entrega_turbo:relatorios_config` (`lib/relatoriosConfig.js`, lista de
  permissão), gravado por `?tipo=relatorios-config-set` (sessão + página
  `indicadores` ou `vendas`). Valores iniciais = configuração por conta do
  Seconds; o Seconds também tem % por anúncio, que **ainda não existe aqui**
  — por isso os totais não batem centavo a centavo com ele.
- **Data (dez/2026, igual ao Seconds):** data de aprovação do pagamento
  (`lucro_pedido.aprovado_ts`; ML = 1º pagamento `approved`, senão
  `date_closed`; Shopee = `pay_time`, 1 chamada `get_order_detail` a cada 50
  pedidos por loja). Sem ela (pedido sem custo coletado ou com mais de 35
  dias), vale a data do pedido. `montarVendasPeriodo(..., { porAprovacao })`
  lê pedidos criados até 5 dias antes do período (filtro por coluna com
  índice) e filtra pela aprovação no código. Lucro por venda continua pela
  data do pedido. Lucro anual das metas não é calculado (só faturamento, de
  `bi_vendas_dia`, por data do pedido).
- **Detalhe da comissão/frete** (clique no valor em Vendas):
  `lucro_pedido.detalhe` (JSON) guardado na mesma busca que já calculava
  comissão/frete, sem chamada nova (ML: tarifa por item e custos do envio;
  Shopee: campos do escrow). Lido 1 linha por clique
  (`?visao=relatorios&acao=detalhe&id=`). Pedido gravado antes disso (sem
  `detalhe`) é refeito aos poucos pela própria coleta de 15 min (mesmo teto
  de 4s e 60 pedidos/rodada; leva uns dias para cobrir os 35 dias). A taxa
  fixa do ML vem somada na tarifa (a API do pedido não separa).
- **Código do anúncio:** `itens[].item_id` (MLB no ML, item_id na Shopee)
  passou a ser gravado em `historico_todos` (`montarPedidoGenerico` e os
  mapeadores de `lib/shopeeOrders.js`, sem chamada nova). Venda coletada antes
  disso fica agrupada pelo SKU/título na aba "Vendas por anúncio".
- **Preço é só leitura:** no Seconds o campo de preço altera o anúncio no ML
  sem confirmação. Aqui nenhuma tela altera anúncio; se um dia for pedido,
  combinar antes com o Ricardo.
- Páginas `indicadores` e `vendas` em `PAGINAS_PAINEL` (default-deny):
  precisam ser liberadas em `/acessos.html`.

## Relatórios: Lucratividade (`public/lucratividade.html`, dez/2026)

Cópia da tela Relatórios > Lucratividade do Seconds (Ricardo, 20/12/2026:
"clonar igual", com todos os anúncios ativos e o preço de hoje). Lucro de 1
unidade de cada anúncio: venda − comissão − T.O. − frete = L. bruto; − CMV −
fixo − imposto = lucro (% da conta, mesma Parametrização % dos Relatórios).
Lucro estimado = lucro de 1 unidade × unidades vendidas nos últimos 30 dias
(mesmo SKU e conta, de `bi_vendas_dia`).

- **Busca dos anúncios** (`lib/anuncios.js`, tabela `anuncio`, criada
  sozinha): **1 passada por dia** por marketplace × conta, em partes — a
  coleta chama `sincronizarAnuncios` a cada 10 min com teto de 8s, uma
  combinação por rodada, retomando de onde parou (estado em kv
  `entrega_turbo:anuncios_sync`). Terminadas as 4 no dia, não chama API.
  Ao terminar uma combinação, apaga o anúncio que não apareceu na passada
  (só se a passada achou algum). 5 falhas seguidas = combinação marcada
  "erro" até o dia seguinte (aviso na tela).
- **ML:** `/users/{id}/items/search?search_type=scan` (100 por chamada),
  `/items/bulk` (20 por chamada), `/sites/MLB/listing_prices` (1 por
  combinação preço × tipo × categoria; comissão = `sale_fee_amount` −
  `fixed_fee`, T.O. = `fixed_fee`) e `/users/{id}/shipping_options/free`
  (1 por anúncio com frete grátis; frete = `list_cost`). Variação com SKU
  próprio vira linha própria.
- **Shopee:** `get_item_list` (100), `get_item_base_info` (50) e
  `get_model_list` (1 por anúncio com variação), pelo Fixie. A API não informa
  comissão/frete por anúncio: a tela usa a **média real** das vendas Shopee da
  loja nos últimos 30 dias (`lucro_pedido` ÷ `total_amount`), marcada "est.".
- Campos das respostas ainda **não conferidos com resposta real**: comparar
  alguns anúncios com o Seconds antes de confiar.
- Leitura: `api/analytics-todos-data.js?visao=lucratividade` (sessão +
  página `lucratividade`, default-deny). Preço é só leitura.
- **Editar lucratividade por anúncio** (janela do Seconds, botão em
  Lucratividade e em Vendas): % custo fixo, % imposto e % lucro ideal
  próprios, valor adicional (R$ por unidade, somado ao CMV; negativo abate) e
  % de desconto na comissão. Campo vazio = vale o da conta. Guardado em kv
  `entrega_turbo:relatorios_ajuste_anuncio` (chave
  `marketplace:conta:item_id`, lista de permissão), rota
  `?tipo=relatorios-anuncio-set`; vale nas três telas (`paramsAnuncio` em
  `relatorios-calc.js`). Significado de "valor adicional" e "desconto na
  comissão" foi interpretado a partir dos nomes no Seconds e **confirmado
  pelo Ricardo em 22/12/2026**.
- **Foto do anúncio** em Vendas vem da tabela `anuncio` (por `item_id`, ou
  pelo SKU para venda antiga sem `item_id`).
- **Avisos com botão para resolver (dez/2026, pedido do Ricardo)**: todo
  aviso das três telas traz o botão na própria mensagem (`RelUI.aviso`):
  - sem comissão/frete → "Buscar agora" (`?tipo=relatorios-buscar-custos`,
    POST, sessão; até 40 vendas por chamada, teto de 8s, a tela faz até 5
    partes por clique; `preencherCustosDe` em `lib/lucroVenda.js`). Desde
    23/12/2026 (Ricardo: "buscar ao abrir a tela") Vendas e Indicadores
    apertam esse botão sozinhos ao abrir, se houver venda que o marketplace
    já informa (Shopee não paga/em cancelamento fica de fora), no máximo 1
    vez a cada 10 min por navegador (`autoBuscarCustos` em `relatorios-ui.js`,
    `localStorage['ricapet_relatorios_autobusca']`);
  - produto sem custo → "Informar custos": janela com 1 campo por SKU, kv
    `entrega_turbo:relatorios_custo_sku` (`?tipo=relatorios-custo-sku-set`).
    vale em todas as telas e, quando o SKU também tem custo na
    TABELA_AUXILIAR, **vale o do painel** (Ricardo, 22/12/2026: "vale a
    planilha enviada"; ordem em `custoDoSku`: painel exato/parecido >
    TABELA exata > TABELA parecida);
    venda/anúncio **sem SKU** no marketplace (Ricardo, 21/12/2026) recebe
    custo pelo código do anúncio (chave `anuncio:<item_id>`) ou, em venda
    antiga sem código, pelo título (`titulo:<título>`), no mesmo kv
    (`chavesCustoSemSku` em `api/analytics-todos-data.js`, igual em
    `relatorios-ui.js`); só vale quando o item não tem SKU; entra em `montarVendasPeriodo` (Relatórios e
    Lucro por venda) e na Lucratividade;
    a janela tem "Baixar planilha (Excel)" (SKU, Produto, Ocorrências, Custo)
    e "Enviar planilha preenchida", que preenche os campos pela coluna
    SKU e, desde 22/12/2026 (Ricardo: "enviar uma única vez em qualquer
    painel"), guarda também os SKUs da planilha que não estão na lista da tela
    (quem grava é o "Salvar custos"; SKU exato primeiro, maiúscula/
    minúscula só quando não há outro parecido — `Coletor65x53_Azul` ≠
    `_azul`; salva em partes de 200, servidor aceita até 500 por chamada e
    SKU com parênteses/acento/+, sem espaço nas pontas); SheetJS 0.18.5 do cdnjs, carregado
    só no clique (`carregarXlsx` em `relatorios-ui.js`, mesma versão do Estoque);
  - vendas canceladas incluídas → "Mostrar só as pagas" (filtro: Pagamento ML
    = Confirmado e Status Shopee = Pagos, que tira não pago, cancelado e em
    cancelamento); desde 22/12/2026 (Ricardo: "as canceladas não
    saem") Indicadores e Vendas já abrem assim e guardam a escolha dos dois
    filtros no navegador (`localStorage['ricapet_relatorios_status']`);
  - o aviso "sem comissão e frete" diz quantas são Shopee não pagas/em
    cancelamento (a Shopee só informa depois do pagamento) e o resultado do
    último "Buscar agora" (o erro do marketplace), para não parecer que o
    botão não fez nada;
  - busca de anúncios incompleta/falhou → "Buscar agora"/"Tentar de novo"
    (`?tipo=relatorios-buscar-anuncios`; até 8 partes de 8s por clique;
    "Tentar de novo" volta a tentar a combinação que parou em erro hoje);
  - avisos só informativos ("Shopee: comissão e frete estimados", "vendas
    antigas sem código do anúncio") → "Entendi", guardado no navegador
    (`localStorage['ricapet_relatorios_avisos_dispensados']`);
  - erro ao carregar → "Tentar de novo".
  Venda antiga sem `item_id` é ligada ao anúncio pelo SKU quando o SKU está
  em um anúncio só daquela conta.
  Venda **sem SKU** cujo anúncio tem SKU hoje (Ricardo, 22/12/2026: "estes
  anúncios já têm SKU") recebe o SKU do anúncio na leitura
  (`skuPeloAnuncio` em `api/analytics-todos-data.js`): pela variação gravada
  no pedido (`itens[].variacao_id`, gravado desde 22/12/2026), pelo anúncio
  com um SKU só, ou pelo nome da variação contido no título (só se sobrar
  um). Pedidos novos também guardam `seller_custom_field` do ML quando
  `seller_sku` vem vazio. Sem certeza, continua "sem SKU".

## Produtos vendidos (`public/produtos-vendidos.html`, dez/2026)

Pedido do Ricardo (28/12/2026): quantidade e valor de produtos vendidos por
dia, por mês ou por período. Só lê `bi_vendas_dia` (`?visao=bi&acao=serie`,
até 2 anos, agrupado por dia ou mês e por produto via TABELA_AUXILIAR) —
nenhuma chamada de marketplace. Mesma regra do BI: quantidade e valor sem
cancelado e sem devolução reembolsada. Permissão própria, página `produtos-vendidos`
(coluna em Acessos; Ricardo pediu para ele e o Nivaldo) — quem tem `bi` também
vê; link no menu, grupo Vendas. O BI só
recalcula sozinho os últimos 35 dias: a tela avisa quando o período começa
antes do histórico guardado e o super_admin tem "Recalcular o período" (o
mesmo `acao=reprocessar` do BI). Gráfico em CSS puro (sem Chart.js).
Na tela Vendas, "Relatório do ano (Excel)" junta os 12 meses de um produto
num `.xlsx` (busca mês a mês na rota da própria tela).

## Status dos Pedidos (`public/status-pedidos.html`, dez/2026)

Substitui o envio de etiquetas no grupo do WhatsApp (pedido do Ricardo): uma
tela de escritório mostrando todo pedido **ML + Shopee** (qualquer forma de
entrega) que chegou no período e em que etapa está. Decisões do Ricardo:
todos os pedidos ML + Shopee; etapas Chegou → Bipado → Entregue (cancelado à
parte); uso no computador do escritório (login + página `status-pedidos` em
`PAGINAS_PAINEL`, default-deny); abre em "hoje" com filtro de data.

- **Fonte:** só `historico_todos` (`buscarPorPeriodo`, filtro por
  `date_created_ts`, com índice), via `api/analytics-todos-data.js?visao=status`
  — nenhuma chamada de API de marketplace, no máximo 31 dias por chamada.
- **Etapa** (`etapaDoPedido`): cancelado (flag, categoria ou status
  `cancelled`) > entregue (categoria `entregue` ou `entregue_em`) > bipado
  (categoria `coletado`, `coletado` ou `coletado_em`) > chegou. "Bipado" junta
  bipagem no galpão (`marcar-coletado.js`) e coleta confirmada pelo
  marketplace — o banco não distingue as duas.
- **Flex junto (dez/2026)**: além de `historico_todos`, a tela lê
  `historico_flex` do mesmo período (`listarPorPeriodo`, filtro por
  `date_created_ts`) e junta pelo `order_id` (`juntarFlex`): usa a
  coleta/entrega do Flex quando o geral ainda não tem (Flex é reconferido a
  cada 5 min e a bipagem sempre marca nele) e inclui pedido que só está no
  Flex. Motivo: pedido Flex não aparecia/ficava sem "Bipado" na tela.
- **Quem bipou** (`buscarQuemBipou`, decisão do Ricardo: usar o que já
  existe, sem mudar o robô): vem de `bipagem_diaria.bipado_por`, ligado ao
  pedido por `order_id_resolvido`. Só aparece depois que o relatório de
  bipagem chegou E o pedido foi resolvido ("Resolver pendentes" na
  Expedição); até lá fica "—". Filtra por `data` (com índice), do 1º dia do
  período até +5 dias, nunca além de hoje. Bipado 2x: vale a 1ª bipagem.
- Busca automática a cada 5 min só com a aba visível e "hoje" no período (a
  coleta de "Todos os pedidos" grava a cada 10-15 min).
- **Quadro (kanban, dez/2026, padrão da tela; "Lista" continua como antes)**:
  pedido do Ricardo, acompanhar o status "igual à TV, só que por kanban".
  Coluna **Aguardando** = exatamente a lista ao vivo do Painel TV (mesmo
  `/api/dashboard-data`, que passou a aceitar `?pagina=status-pedidos`;
  mesma regra de prazo, cor, atrasado e ordem — funções copiadas de
  `tv.html`; se mudar lá, mudar aqui). **Bipado** e **Entregue** juntam os
  coletados de hoje da TV com o período escolhido (`?visao=status`); etapa
  mais avançada vence, cancelado sai do quadro. Lista ao vivo busca a cada
  60s só com a aba visível (só lê `kv_simples`).
- **"Entregue" (dez/2026)**: as reconferências só olhavam pedido aguardando,
  então depois de bipado ninguém conferia a entrega e a coluna ficava vazia.
  `conferirEntregas` (`api/collect.js`, 1x/hora, aprovado pelo Ricardo) confere
  pedidos bipados/coletados dos últimos 7 dias ainda sem entrega: Flex em
  `historico_flex` (grava só se entregou/cancelou, para não desfazer a
  bipagem), ML geral pelo shipment (1 chamada/pedido, grava só se
  `delivered`) e Shopee em lotes de 50 (grava só quem mudou de status). Cada
  parte tem teto de tempo e roda em rodízio. Shopee: entregue = `COMPLETED`.
- O robô que mandava as etiquetas no WhatsApp roda no computador do Ricardo
  (`C:\RobotOmie`), fora deste repo — desligar esse envio é lá.

## Banco de dados

Turso (libSQL/SQLite cloud) é o banco principal — `lib/db.js` + `lib/kv.js`
(get/set/del genérico sobre a tabela `kv_simples`, imitando a API do Redis
antigo). Migração feita depois que o Redis (Upstash) compartilhado com
outros dois projetos (`concorrentes-ml`, `painelvendas-seven`) estourou a
cota de 500k req/mês.

`lib/redis.js` (Upstash) ainda existe só como referência legada, usado
apenas em `api/debug.js`. Não usar para código novo.

## Cargo do funcionário

Coluna `cargo` (texto livre, ex. "Auxiliar de Expedição") na tabela
`funcionarios` — usada só para exibição (Cartão de Ponto, ver abaixo) e
editável na tela Acessos (`public/acessos.html`, campo por linha). Sem
`cargo` preenchido, aparece "—" no cartão. Migra sozinha: faz parte de
`ALTERS_PONTO`/`garantirEsquemaPonto()` em `api/debug.js` — não precisa
rodar nada manualmente, a próxima chamada a qualquer rota de Ponto já
adiciona a coluna se ela não existir.

## Cartão de Ponto (impressão, aba "Por funcionário" do Ponto)

Botão "Cartão de Ponto" em `public/ponto.html` gera uma folha de impressão
no layout do cartão mensal usado pela empresa (cabeçalho, dados do
funcionário/cargo, horário semanal, tabela diária com 4 batidas + saldo
acumulado, legenda de origem da marcação, alterações administrativas e
linha de assinatura) — reaproveita a mesma chamada `ponto-admin-visao` já
usada pelas outras abas, só que com um `de` bem largo, para ter o
histórico completo de marcações do funcionário disponível no cliente
(cálculo de banco de horas acumulado é sempre client-side, feito sob
demanda só quando o botão é clicado — nunca em `dashboard-data.js` nem em
background).

BANCO SALDO (coluna de saldo acumulado de horas) é calculado do zero a
partir de `INICIO_HISTORICO_CARTAO = '2024-01-01'` (constante em
`ponto.html`), somando dia a dia até o fim do período impresso, usando a
MESMA fórmula de saldo diário já usada em `montarFolha()` (trabalhado vs.
previsto pela jornada, zerado dentro da tolerância de `tolerancia_min`,
zerado se negativo e abonado) — só que acumulando em vez de resetar a
cada filtro de período, e só exibindo as linhas a partir do início do
período impresso (dias antes disso entram só para compor o saldo inicial
arrastado). É uma fórmula própria, não uma tentativa de bater número por
número com nenhum sistema de ponto eletrônico de terceiros — o objetivo é
o layout do cartão ser fiel ao modelo, não os valores serem idênticos aos
de outro software (que costuma ter regras de arredondamento por marcação
não documentadas).

TOTAL NOTURNO fica sempre em branco por decisão do dono do produto — não
há cálculo de adicional noturno implementado.

## Controle de acesso por página (tela Acessos, só super_admin)

**Sessão do painel vale o dia inteiro (dez/2026, pedido do Ricardo)**: o
login não expira mais por 4h de inatividade; vale até virar o dia no fuso de
São Paulo (`sessaoDoDiaDeHoje` em `lib/pontoAuth.js`, repetido em
`assets/auth.js` e `login.html`). Desde 24/12/2026 (Ricardo) fica em
`localStorage`: vale em todas as abas do navegador até virar o dia; fechar a
aba não pede mais o PIN. "Sair" desloga todas as abas.

Além da flag `admin` (que sozinha sempre controlou 100% do acesso ao login
do painel — quem não tem `admin = 1` nem consegue entrar, só bate ponto),
existe agora uma camada mais fina: **quais páginas** cada admin pode ver
depois de logado.

**✅ Login não cai mais direto no Dashboard pra quem não tem essa página
liberada (set/2026)**: bug real em produção — a Geisyanne tinha
Ponto/Bipagem/Estoque liberados, mas não Dashboard; `login.html` sempre
redirecionava pra `/` (Dashboard) depois do login, então ela batia na tela
"Acesso restrito" na primeira tela, sem nunca chegar a ver as páginas que
de fato tinha acesso. `login.html` (`irParaDestino`/`destinoPadrao`) agora
usa o `paginas`/`super_admin` que `debugPontoLogin` já devolve no login pra
escolher o destino: super_admin ou quem tem `dashboard` continua caindo em
`/` como antes; quem não tem, cai na primeira página que tiver, na ordem
`status-pedidos` → `vendas` → `lucratividade` → `indicadores` → `metas` →
`projecao-financeira` → `bipagem` → `estoque` → `ponto` → `fechamento` → … (ordem do menu, dez/2026). Sem
nenhuma página liberada, continua caindo no Dashboard (mesmo resultado de
antes — a tela de "Acesso restrito" com a instrução de pedir liberação ao
Ricardo). `?redirect=` explícito só tem prioridade quando aponta pra uma
página que a pessoa realmente tem liberada (`paginaDoCaminho` confere
contra `sessao.paginas`) — página fora do mapa (ex. `acessos.html`, sem
controle por `funcionarios_paginas`) é sempre honrada, sem checagem.

**✅ 2ª rodada do mesmo bug, corrigida no mesmo dia**: a 1ª correção acima
não bastava — `assets/auth.js` (linha ~96-98) gera `redirect=<página
atual>` automaticamente sempre que alguém abre QUALQUER página sem sessão
(inclusive `/`, se a pessoa entra direto pela URL raiz/bookmark, em vez de
por `/login.html`). Reaconteceu de verdade com a Geisyanne: ela abre
direto `ricapetadministrativo.vercel.app` (não `/login.html`), cai sem
sessão, `auth.js` manda `redirect=/`, e o login (sem a checagem de
permissão do redirect) devolvia ela pro Dashboard de novo, ignorando por
completo a escolha automática — o `?redirect=` "vencia" justamente na
situação mais comum (bookmark da raiz), não só em deep links de verdade.
Por isso o `redirect` agora só é seguido cego quando a página de destino
não está no mapa de permissão conhecido.

**Dez/2026: painéis desativados no menu** (pedido do Ricardo): Dashboard, Painel TV, Fechamento Mensal, BI Estratégico e
Transparência Financeira; depois também Lucro por venda (20/12/2026). Regra no fim de `public/assets/tokens-admin.css`
(e repetida no `<style>` de `bipagem-v2.html`, que não linka esse CSS)
esconde os links em todas as páginas; o endereço direto continua abrindo
(a TV do galpão abre `tv.html` direto). `login.html` (`PAGINAS_DESATIVADAS`)
não manda mais ninguém para eles por padrão: super_admin cai em Status dos
Pedidos, e quem abre a raiz `/` sem sessão vai para a 1ª página ativa
liberada. Ordem padrão do menu (e do destino depois do login; Ricardo, 20/12/2026):
Status dos Pedidos, Vendas, Lucratividade, Indicadores Financeiros, Metas,
Fluxo de Caixa, Performance Expedição, Estoque Adesivo, Controle de Ponto,
Acessos (é a ordem dos links no HTML de cada página). A ordem que cada pessoa
arrasta com o lápis fica em
`localStorage['ricapet_ordem_menu_sidebar_v3']` (chave trocada quando a
ordem padrão mudou, para ninguém ficar preso na ordem antiga). **Subgrupos
(Ricardo, 23/12/2026)**: `assets/menu-grupos.js` (incluído logo depois do
`menu-mobile.js` em toda tela com menu) junta os links em Vendas (Status dos
Pedidos, Vendas, Lucratividade, Indicadores, Metas), Financeiro (Fluxo de
Caixa, Compras, Pagamentos), Operação (Performance Expedição, Meu Estoque, Estoque Adesivo, Fornecedores) e
Equipe (Ponto, Acessos). Cada grupo abre e fecha; o da tela atual fica sempre
aberto; fechados em `localStorage['ricapet_menu_grupos_fechados']`. O HTML
continua com a lista solta: o lápis desfaz os grupos enquanto edita e os
refaz ao concluir. Tela nova no menu: pôr a chave dela em `GRUPOS` nesse
arquivo. Para
reativar um painel, apagar a linha dele nas duas regras de CSS e tirar a
chave de `PAGINAS_DESATIVADAS`.

**Análise de Concorrência removida (22/12/2026, Ricardo)**: o link, o
iframe para `ricapet-concorrencia.vercel.app` em `index.html`
(`?painel=concorrencia`), a página `concorrencia` de `PAGINAS_PAINEL`/Acessos
e `api/concorrentes.js` (sobra de outro projeto, usava Redis direto) saíram
do repo. O projeto `analise-concorrencia` continua existindo à parte.

- `funcionarios.super_admin` (0/1) — nível acima do admin comum, ignora
  todo o controle abaixo (acesso total sempre). Só o Ricardo tem essa
  flag, por decisão do dono do projeto. Setado via
  `POST /api/debug?tipo=ponto-definir-super-admin&secret=CRON_SECRET`
  (`{ "nomes": ["Ricardo"] }`), mesmo padrão do `ponto-definir-admins` já
  existente. **Nunca** é setável pela própria tela Acessos — só por esse
  endpoint com CRON_SECRET, pra a tela que concede acesso não virar um
  jeito de alguém se autopromover.
- `funcionarios_paginas` (Turso, `funcionario_id + pagina`) — presença de
  linha = acesso liberado àquela página. Sem linha nenhuma = sem acesso a
  nada. **Default-deny de propósito**: todo admin que já existia antes
  desta feature fica sem acesso a qualquer página até o Ricardo entrar em
  `/acessos.html` e marcar manualmente o que cada um pode ver — decisão
  explícita do dono do projeto, não um bug.
- Páginas controláveis (`PAGINAS_PAINEL` em `lib/pontoAuth.js`, mesmas
  chaves do `data-menu-key` da barra lateral): `ponto`, `dashboard`,
  `bipagem`, `estoque`, `projecao-financeira`, `lucro`, `indicadores`, `vendas`, `lucratividade`, `metas`, `produtos-vendidos`, `fechamento`, `bi`, `transparencia`, `status-pedidos`, `tv`, `fornecedores`, `compras`, `pagamentos`.
- `public/acessos.html`: tela nova, só super_admin, lista todo funcionário
  ativo com a flag admin + quais páginas tem liberadas, editável por
  linha. Desde 23/12/2026 (Ricardo: "mantenha somente estes acessos") a
  tela só mostra as colunas das telas do menu, na ordem do menu: Status dos
  Pedidos, Vendas, Lucratividade, Indicadores, Metas, Fluxo de Caixa, Compras,
  Pagamentos, Performance Expedição (`bipagem`), Estoque (`estoque`, vale para Meu
  Estoque e Estoque Adesivo), Fornecedores e Controle de Ponto. As colunas saem de
  `PAGINAS` no script da tela. Salvar uma linha apaga a liberação antiga dos
  painéis escondidos (Dashboard, Lucro, Fechamento, BI, Transparência, TV);
  `PAGINAS_PAINEL` no servidor não mudou. Backend `acessos-listar`/`acessos-definir` em `api/debug.js`
  (`TIPOS_SESSAO_ADMIN` — sessão pura, sem CRON_SECRET, mesmo padrão do
  `fluxo-caixa-config-get/-set`).
- `obterAdminSessao(token, db, pagina)` (`lib/pontoAuth.js`) ganhou um 3º
  parâmetro opcional: se informado, também confere se aquela página está
  liberada pro funcionário (super_admin sempre passa). Call sites que já
  existiam e não passam esse parâmetro continuam com o comportamento
  antigo (só confere `admin`) — só quem precisava de página própria foi
  atualizado: `api/dashboard-data.js` (`dashboard`, ou
  `projecao-financeira` se `?pagina=projecao-financeira`),
  `api/analytics-todos-data.js` visao=bipagem (`bipagem`),
  `api/collect.js` projeção financeira manual (`projecao-financeira`), e
  `exigirAdmin`/`exigirSuperAdmin` em `api/debug.js` (`ponto` por
  default, `projecao-financeira` nos endpoints de Fluxo de Caixa).
- **Limitação conhecida, aceita de propósito**: `tv` não tem endpoint
  próprio pra travar de verdade — só esconde o link na barra lateral
  (`RicapetAuth.aplicarVisibilidadeMenu()` em `assets/auth.js`). "Painel TV" é kiosk sem login por design (só o `DASHBOARD_TOKEN`
  opcional protege de verdade). As telas de
  estoque exigem login + página `estoque` em todas as rotas desde dez/2026
  (`exigirEstoque` em `api/debug.js`); o `ESTOQUE_PUBLIC_SECRET` deixou de existir.
- **Auto-migração e ordem de execução importam aqui**: `super_admin` e
  `funcionarios_paginas` entram no mesmo mecanismo de auto-migração de
  `garantirEsquemaPonto` (roda na 1ª chamada que precisar, ver comentário
  no topo da função em `api/debug.js`). Pra não quebrar em produção logo
  após o deploy (1ª chamada tocando a coluna/tabela nova, antes da
  migração rodar), `funcionarioEhSuperAdmin`/`funcionarioTemAcessoPagina`
  (`lib/pontoAuth.js`) engolem erro de coluna/tabela ausente e devolvem
  "sem acesso" em vez de derrubar a rota com 500 — e
  `exigirAdmin`/`exigirSuperAdmin`/`debugPontoLogin`/
  `debugPontoDefinirSuperAdmin` chamam `garantirEsquemaPonto` **antes** de
  qualquer SELECT que dependa das colunas novas (não depois, como o
  padrão antigo). Sem isso o próprio login quebraria pra todo mundo até
  alguém disparar a migração manualmente.

**Depois do deploy desta feature, rodar uma vez** (o dono do projeto, com
o CRON_SECRET):
```
POST /api/debug?tipo=ponto-definir-super-admin&secret=CRON_SECRET
{ "nomes": ["Ricardo"] }
```
Sem isso `/acessos.html` fica inacessível pra todo mundo (inclusive o
Ricardo) — e, como o padrão é negar por página, todo admin que não seja
super_admin perde acesso a todas as páginas até o Ricardo entrar em
Acessos e liberar manualmente.

**✅ "Pede a senha duas vezes" no Portal Ricapet — causa raiz confirmada e
corrigida (set/2026)**: o commit que fez `debugPortalTrocarToken` exigir a
MESMA permissão de página da tela Acessos (`e4ca7dc`, depois da Geisyanne
conseguir abrir Expedição/Estoque pelo Portal sem ter a página liberada)
teve um efeito colateral não percebido na hora: como `funcionarios_paginas`
é default-deny (ver acima) e, até então, **nenhum admin além do Ricardo
tinha qualquer página liberada**, a troca de token do Portal (`?pt=`) passou
a falhar (403) pra todo mundo, exceto o Ricardo (super_admin, ignora esse
controle por completo) — quem já tinha digitado o PIN dentro do Portal
Ricapet caía de volta em `/login.html` e precisava digitar o PIN de novo
aqui, sem nenhuma mudança visível que explicasse o motivo. Só afetava quem
NÃO é super_admin — daí a impressão de "só o meu perfil foi ajustado".
Corrigido concedendo `bipagem` + `estoque` (as duas páginas que também
liberam Expedição/Estoque no Portal, ver `debugPortalTrocarToken` acima)
pra todo admin ativo que ainda não tinha nenhuma das duas —
`POST /api/debug?tipo=acessos-conceder-portal-padrao&secret=CRON_SECRET`
(sem corpo), aditivo (`INSERT OR IGNORE`, nunca remove página já concedida).
Rodar 1x depois do deploy desta correção, mesmo padrão do
`ponto-definir-super-admin` acima. Um admin cadastrado **depois** dessa
rodada volta a cair no default-deny normal — se alguém novo reclamar do
mesmo sintoma, é a tela Acessos mesmo que resolve (Ricardo libera
Bipagem/Estoque manualmente), não este endpoint (que é só o destrava
pontual de quem ficou preso no buraco já fechado).

**✅ 2ª rodada: quem nem tem a flag `admin` também "pedia a senha duas
vezes" (set/2026)**: o endpoint acima só ajuda quem JÁ é admin — testado
em produção com o Natan (funcionário de Expedição que bipa pacotes, ver
gráfico "Total bipado por quem bipou" em `bipagem-v2.html`) e o PIN dele
batia certo, mas `admin` era 0 na tabela `funcionarios`. Fluxo real: ele
digita o PIN no Portal Ricapet (1ª vez), a troca de token (`?pt=`) falha
(`debugPortalTrocarToken` exige `admin === 1`, sempre exigiu, não é algo
que a correção acima mudou), `assets/auth.js` mandava pro `/login.html`, e
ele digitava o PIN de novo ali (2ª vez) só pra ver "Seu usuário não tem
acesso a este painel" — o mesmo PIN, recusado duas vezes por dois motivos
diferentes. Decisão explícita do dono do projeto: **a regra de acesso não
muda** (continua exigindo `admin` + página liberada pra usar Portal/painel)
— o que muda é só a UX: como o PIN já foi pedido dentro do Portal segundos
antes, a troca de token falhando **não deve mais cair no formulário de
login de novo**. `assets/auth.js` (bloco do `?pt=`) agora mostra o overlay
"Acesso restrito" (`mostrarAcessoNegado`, com o motivo real vindo do
servidor — sem admin, sem página, token vencido etc.) direto nesta mesma
tela em vez de redirecionar pro `/login.html?redirect=...`. Continua sem
acesso quem não tiver o cadastro liberado — só não é mais convidado a
digitar a senha de novo pra descobrir isso; Ricardo que decide, caso a
caso em `/acessos.html`, quem realmente precisa de `admin`+`bipagem`/
`estoque` pra usar o Portal (ex.: o Natan, se ele de fato precisa bipar
por lá).

**✅ 3ª rodada: a própria tela Acessos deixava salvar "página liberada,
Admin desmarcado" sem nenhum aviso (set/2026)**: voltando em
`/acessos.html` pra marcar o Natan (2ª rodada acima), o Ricardo já tinha
marcado Bipagem/Estoque pra ele — mas **Admin continuava desmarcado**, e o
mesmo padrão apareceu em mais 3 funcionários (Rafael, Matheus, Vitor).
Como `obterAdminSessao`/`debugPortalTrocarToken` conferem `admin` ANTES de
olhar pra página (ver acima), essa combinação nunca funciona — mas nada na
tela avisava disso além de um `title` (tooltip) fácil de não notar no
cabeçalho "Admin". Três correções, não uma:
- `public/acessos.html`: marcar qualquer checkbox de página agora já marca
  "Admin" sozinho na mesma linha (`change` listener por checkbox de
  página) — não dá mais pra configurar essa combinação pela tela.
- `debugAcessosDefinir` (`api/debug.js`): reforço do lado do servidor —
  salvar qualquer página força `admin = true`, mesmo que a chamada venha
  de outro lugar que não seja esta tela.
- `POST /api/debug?tipo=acessos-sincronizar-admin-paginas&secret=CRON_SECRET`
  (sem corpo): conserta quem já ficou salvo nessa combinação quebrada ANTES
  desta correção — marca `admin = 1` pra todo funcionário ativo que já tem
  alguma linha em `funcionarios_paginas` mas `admin = 0`. Idempotente,
  rodar 1x depois do deploy (mesmo padrão dos outros endpoints de ajuste
  acima); resolve o Natan/Rafael/Matheus/Vitor de uma vez sem precisar
  reabrir a tela linha por linha.

## Estrutura de arquivos

```
api/
  collect.js               rota de coleta (cron externo) — o trabalho pesado
  dashboard-data.js        lida pelo frontend, CPU ~zero, só lê Turso
  marcar-coletado.js       webhook chamado por checkout_bipagem.py (local,
                           C:\RobotOmie) quando uma etiqueta é bipada no galpão
  pendencias-ml.js         perguntas/mensagens pendentes no ML — chamado
                           por checkout_bipagem.py a cada ~15min, sem cron próprio
  analytics-todos-data.js  aba "Desempenho" (vendas por produto/SKU) e BI Estratégico (?visao=bi)
  backfill-*.js            reprocessa período retroativo (rodar manualmente
                           quando faltar histórico ou mudar schema)
  shopee-auth-url.js / shopee-callback.js   fluxo OAuth Shopee (rodar manualmente
                           1x por loja para gerar refresh_token)
  debug.js                 inspeção manual (usa o Redis legado)

lib/
  db.js            cliente Turso (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN)
  kv.js            get/set/del genérico sobre Turso
  redis.js         cliente Upstash legado (só debug.js)
  mlAuth.js        access_token/refresh_token do ML, 2 contas (Ricapet/Thapets)
  mlOrders.js / mlFlexOrders.js / mlAllOrders.js / mlClaims.js / mlAds.js / mlRespostaSugerida.js
                   busca e processamento de pedidos/devoluções/anúncios ML
  shopeeAuth.js    autenticação + assinatura Shopee Open API v2 (usa proxy
                   Fixie — variável FIXIE_URL — para IP fixo)
  shopeeOrders.js / shopeeReturns.js   pedidos e devoluções Shopee
  biVendas.js     tabelas pré-agregadas do BI Estratégico (public/bi.html)
  transparencia.js resumo do Fechamento + premissas da Transparência Financeira
  historicoFlex.js / historicoTodos.js / historicoTurboLive.js
                   grava/lê histórico no Turso para as diferentes abas
  estoqueSaldo.js  balanço mensal de estoque (integra JSONBin + Google Sheets)
  tabelaProdutos.js / tabelaProdutos.json
                   mapeamento SKU → produto/cor/tamanho, gerado a partir de
                   C:\FECHAMENTO\03 AUXILIARES\TABELA_AUXILIAR.xlsx (ver scripts/)
                   — inclui `unidades` (coluna UNIDADE: peças por SKU, KIT20 =
                   20), que a baixa automática multiplica. A baixa procura a
                   linha do catalog.json sem diferenciar maiúscula/acento
                   (`resolverLinhaCatalogo` em estoqueSaldo.js) e manda o
                   Arranhador de Braço pro Lado Direito/Esquerdo pela última
                   letra do SKU (D/E); SKU `_Par` tira 1 de cada
                   lado (Ricardo, 22/12/2026).

public/
  tv.html          tela para TV da expedição — alto contraste, contagem
                   regressiva por pedido, sem interação. Fetch a cada 60s
                   (INTERVALO_BUSCA_MS), relógio/contadores a cada 1s.
  index.html       painel operacional (tabela), uso normal no navegador
  backfill-runner.html   UI manual para disparar os backfills
  assets/
    auth.js              sessão de login único (sessionStorage), redireciona
                         pra login.html se não tiver sessão válida
    menu-mobile.js       no celular (<900px), recolhe a sidebar atrás de um
                         botão "☰ Menu · <tela atual>" — antes ela abria
                         inteira no topo e ocupava ~1/3 da tela. Incluído
                         nas 9 páginas com sidebar, logo depois do tema.js.
                         No computador não muda nada; sem JS, a sidebar
                         fica aberta como antes.
    tema.js              alternador de tema claro/escuro — salva escolha em
                         localStorage['ricapet_tema2'], aplica data-theme no
                         <html>. Cada página também tem um <script> INLINE no
                         <head> (antes de qualquer CSS/imagem) que lê a mesma
                         chave e aplica data-theme antes de pintar, pra não
                         piscar — tema.js só cuida do botão depois que a
                         página carregou. Sem escolha salva, segue
                         prefers-color-scheme do sistema (não seta o atributo).
    tokens-admin.css     Design System de todas as páginas do admin (tokens
                         de cor + componentes prontos: card, kpi, btn, badge,
                         table-card, filter-bar, alert, modal, drawer,
                         empty-state, skeleton). Identidade ATUAL: turquesa
                         #00A9C7 + neutros levemente quentes, só a fonte
                         Inter, claro+escuro. Dez/2026, tema "aconchegante"
                         (pedido do Ricardo): fundo com luz ambiente
                         (--bg-ambient), cabeçalho translúcido, menu lateral
                         CLARO no tema claro (escuro no escuro), cantos e
                         sombras mais macios, entrada suave dos blocos só no
                         1º carregamento (tema.js põe ds-pronto no <html>
                         depois de 1,6 s e a animação para). bipagem-v2.html repete o menu e os
                         neutros no próprio <style> — mudar lá também
                         (histórico: roxo "Console" → teal/terracota
                         "portal" → verde → turquesa, tudo em set/2026; só
                         os VALORES mudaram, os nomes de variável antigos
                         continuam como alias — --teal hoje é alias de
                         --warning, não turquesa). Linkar no <head> ANTES do
                         <style> da página. `tv.html` e `backfill-runner.html`
                         ficam de fora de propósito. Manual completo (regras,
                         catálogo de componentes, TV, gráficos, esqueleto de
                         página, verificador): skill `ricapet-paineis` em
                         `.claude/skills/ricapet-paineis/` — usar sempre que
                         criar/alterar/revisar tela.
    logo-ricapet-teal.png  logo em teal sobre fundo TRANSPARENTE (a arte
                         BRANCA em `logo-ricapet.png` só funciona sobre fundo
                         escuro/roxo — invisível numa marca d'água sobre fundo
                         claro). Usada só como marca d'água (ver abaixo);
                         a sidebar continua usando a versão branca, dentro
                         de um selo turquesa (.sidebar-brand-icon), que
                         funciona no menu claro e no escuro.

  **Marca d'água**: todas as páginas do admin (as 9 com sidebar + `estoque-
  atualizar.html`) têm `body::before` — logo grande, `min(72vmin, 760px)`,
  `opacity: 0.06`, `position: fixed` atrás do conteúdo — mesmo padrão já
  usado em `tv.html`. O wrapper de conteúdo de cada página (`.conteudo-
  principal` ou `main`) precisa de `position: relative; z-index: 1` pra
  ficar acima da marca d'água (sidebar/header já são positioned com z-index
  próprio, não precisam). `login.html` fica de fora (card centralizado
  pequeno, sem "fundo" de verdade pra mostrar a marca d'água).
scripts/
  fechamento/                 enviar_fechamento.py + .bat + README — roda no PC do
                             Ricardo e manda o Fechamento Mensal pro painel
  gerar_tabela_produtos.py   regenera lib/tabelaProdutos.json a partir do
                             Excel local — rodar sempre que TABELA_AUXILIAR mudar

vercel.json        {} — vazio de propósito; cron nativo do Vercel não é usado
                    (ver seção de cron abaixo)
```

## Cron: por que NÃO usa o cron nativo do Vercel

O Vercel Cron no Hobby só permite 1x/dia, insuficiente para um SLA de 3-4h.
Solução: cron-job.org (externo, gratuito) chama
`GET /api/collect?secret=CRON_SECRET` por HTTP normal, que não tem essa
restrição. `vercel.json` fica vazio de propósito. Alternativa considerada e
descartada por ora: upgrade para Vercel Pro ($20/mês), que libera cron nativo
por minuto.

## ⚠️ Risco conhecido: deploy manual via Vercel CLI pode divergir do Git

O domínio de produção é `ricapetadministrativo.vercel.app` (migrado de
`painel-entrega-turbo.vercel.app`, que passou a redirecionar e quebrava
`fetch()` no Safari/iOS ao bater ponto). Essa migração foi feita rodando
`vercel` CLI direto (device-code login) a partir de uma pasta local do
projeto — **não** via push no GitHub.

Isso expõe um risco real, já registrado no próprio aviso da Vercel CLI:
*"Deploy sem `.vercel/project.json` linkado cria um projeto novo
silenciosamente em vez de dar erro"*. Na prática, qualquer `vercel deploy`
rodado a partir de um checkout local **desatualizado** (ex.: um clone
antigo, numa branch parada há dias) publica o código antigo daquele
checkout e pode acabar associado ao domínio de produção — sem que o
GitHub `main` mude uma linha. Isso já aconteceu: o domínio chegou a
servir uma versão de `index.html` anterior ao redesign "Console Ricapet"
(pré-#36), enquanto o `main` já estava várias PRs à frente.

**Regra**: não rodar `vercel deploy`/`vercel --prod` manualmente a partir
de um checkout local para mudanças de rotina — deixar o deploy automático
via GitHub (push/merge em `main`) ser a única fonte de verdade. Se um
deploy manual for mesmo necessário (ex. troca de domínio, que não dá pra
fazer só com push), rodar a partir de um clone **recém-sincronizado com
`origin/main`** e, depois, conferir no dashboard da Vercel (Deployments)
se o deployment de produção aponta pro commit correto do `main` — não
assumir que "deploy tocado com sucesso" pela CLI significa que o domínio
está servindo o código mais recente do Git.

## ✅ Functions Storage estourado (10GB/10GB) — resolvido em 14/set/2026

Diagnosticado e corrigido em 14/set/2026 (Vercel → Usage → Functions Storage): o total
da conta `ricapet1` bateu **10,35 GB / 10 GB** (Hobby), com quase tudo
concentrado em dois projetos que na prática são o **mesmo repositório**
(`painel-entrega-turbo`) deployado duas vezes:

| Projeto | Functions Storage |
|---|---|
| `ricapetadministrativo` (produção real) | 7,94 GB |
| `painel-entrega-turbo` (órfão, "No Production Deployment") | 2,25 GB |
| `analise-concorrencia` | 163,87 MB |
| `ricapet-admin-1789171214998-IH31` | 0 B |
| `painel-estoque-adesivo-1789171304197-HfSs` | 0 B |
| `ricapet-portal` | 0 B |

Causa: o projeto `painel-entrega-turbo` nunca foi desconectado do GitHub
depois da migração de domínio pra `ricapetadministrativo` (ver seção
acima) — então **todo push continua gerando deployment nos dois
projetos ao mesmo tempo** (confirmado na lista de Deployments: cada
commit aparece 2x, inclusive merges em `main`, que viram "Production"
nos dois). Com o ritmo de dezenas de PRs/dia que o projeto vem tendo
desde 10/set, o histórico de deployments nunca é limpo automaticamente
no Hobby e foi acumulando até estourar. `ricapet-admin-…-IH31` e
`painel-estoque-adesivo-…-HfSs` são projetos-fantasma criados sem querer
por `vercel deploy` sem `.vercel/project.json` linkado — mesmo risco já
descrito acima, só que já concretizado (estão vazios, mas poluem a lista
de projetos).

**Correção aplicada** (dono do projeto, via Vercel CLI local — Claude Code
não tem credencial de acesso à conta Vercel, só orientou os comandos):
```bash
vercel remove ricapetadministrativo --safe --yes   # limpa histórico, preserva o que está no ar
vercel remove painel-entrega-turbo --safe --yes
vercel project rm painel-entrega-turbo             # projeto duplicado apagado por completo
```
Os dois projetos-fantasma (`ricapet-admin-1789171214998-IH31`,
`painel-estoque-adesivo-1789171304197-HfSs`) já não existiam mais na
hora de tentar apagar — nada a fazer ali.

**Note pra não repetir**: o projeto `painel-entrega-turbo` não existe
mais na Vercel. Só `ricapetadministrativo` (produção,
`ricapetadministrativo.vercel.app`) deploya a partir de agora — não
esperar mais ver 2 deployments por push nem 2 comentários do
`vercel[bot]` em PRs futuras. Se isso reaparecer, é sinal de que um novo
projeto Vercel foi criado e linkado ao repo sem querer (ver seção
acima sobre `vercel deploy` sem link) — vale conferir Settings → Git de
cada projeto na conta antes de repetir a limpeza.

## Variáveis de ambiente (Vercel → Project Settings → Environment Variables)

```
# Turso (banco principal)
TURSO_DATABASE_URL
TURSO_AUTH_TOKEN

# Redis legado (só api/debug.js)
UPSTASH_REDIS_REST_URL
UPSTASH_REDIS_REST_TOKEN

# Mercado Livre — uma conta = um prefixo
ML_RICAPET_CLIENT_ID / ML_RICAPET_CLIENT_SECRET / ML_RICAPET_REFRESH_TOKEN
ML_THAPETS_CLIENT_ID / ML_THAPETS_CLIENT_SECRET / ML_THAPETS_REFRESH_TOKEN

# Shopee — uma loja = um prefixo
SHOPEE_RICAPET_PARTNER_ID / SHOPEE_RICAPET_PARTNER_KEY / SHOPEE_RICAPET_SHOP_ID / SHOPEE_RICAPET_REFRESH_TOKEN
SHOPEE_THAPETS_PARTNER_ID / SHOPEE_THAPETS_PARTNER_KEY / SHOPEE_THAPETS_SHOP_ID / SHOPEE_THAPETS_REFRESH_TOKEN
SHOPEE_AMBIENTE          # "sandbox" (padrão) ou produção
FIXIE_URL                # proxy com IP fixo, exigido pela Shopee em produção

# Cron / segurança de rotas
CRON_SECRET              # protege /api/collect e /api/marcar-coletado
DASHBOARD_TOKEN          # opcional; protege /api/dashboard-data (?token=...)
                         # ⚠️ ARMADILHA: se isso estiver configurado, tv.html
                         # E index.html PRECISAM ser abertos com ?token=... na
                         # própria URL (eles repassam pro fetch sozinhos - ver
                         # `const TOKEN = new URLSearchParams(...)` nos dois
                         # arquivos), senão a tela fica com tudo zerado (401
                         # silencioso). Já aconteceu de verdade: alguém
                         # configurou essa variável sem atualizar o link/script
                         # que abre a TV, e ninguém percebeu até a tela mostrar
                         # 0 pedidos por dias. Marcado "Sensitive" na Vercel -
                         # o valor não é legível de volta nem pela CLI depois
                         # de criado; se precisar trocar, gera um valor novo
                         # (não tem como recuperar o antigo) e atualiza em
                         # TODO lugar que abre a URL com token: RobotOmie/
                         # abrir_painel_tv.ps1 e bookmark de quem usa
                         # index.html (ele repassa o próprio ?token= pro link
                         # da TV). NUNCA escrever o valor em página, doc ou
                         # código: o repo é público. Até dez/2026 ele ficou
                         # fixo no link "Painel TV" de 16 páginas; o link
                         # (escondido no menu) hoje vai sem token.
DASHBOARD_TOKEN_NOVO     # 2ª senha aceita, para trocar sem apagar a TV: ver
                         # docs/troca-senha-tv.md

# Integrações de estoque (lib/estoqueSaldo.js)
JSONBIN_ESTOQUE_API_KEY
JSONBIN_ESTOQUE_BIN_ID
GOOGLE_SHEETS_WEBAPP_URL

# REDIS_URL / CONCORRENTES_WEBHOOK_SECRET eram do api/concorrentes.js,
# removido em 22/12/2026 — podem ser apagadas na Vercel.
```

## Integrações externas / sistemas locais

- `checkout_bipagem.py` (`C:\RobotOmie`, local, não neste repo) chama
  `/api/marcar-coletado` ao bipar etiqueta e `/api/pendencias-ml` a cada
  ~15min para checar perguntas/mensagens pendentes no ML.
- `TABELA_AUXILIAR.xlsx` (`C:\FECHAMENTO\03 AUXILIARES\`, local) alimenta
  `lib/tabelaProdutos.json` via `scripts/gerar_tabela_produtos.py` — rodar e
  dar commit sempre que a planilha mudar.

## Pendências conhecidas (do README original)

- Campo exato do canal "Entrega Turbo" na Shopee em `lib/shopeeOrders.js`
  ainda não validado com um pedido real de produção.
- Autorização OAuth inicial do ML/Shopee: se já existirem refresh_tokens
  salvos em outro projeto (ex.: painelvendas-seven), copiar em vez de
  refazer o fluxo.

## Projetos relacionados (mesma conta Vercel `ricapet1` / GitHub `ricapetcomercio-eng`)

- `painel-estoque-adesivo` — **legado** (decisão do Ricardo, 10/10/2026): a fonte
  oficial do painel de estoque é este repo (`public/estoque*.html`). Não
  alterar nem usar como referência — ver skill `ricapet-estoque`.
- `painelvendas-seven` — dashboard de vendas (compartilhava o Redis antigo)
- `analise-concorrencia` (`ricapet-concorrencia.vercel.app`) — scraper de
  concorrentes (Python/Playwright)
