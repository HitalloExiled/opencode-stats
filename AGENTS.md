# AGENTS.md — opencode-stats

Plugin do OpenCode V2 com duas partes: um **servidor** que captura o system
prompt e uma **GUI** SolidJS que desenha as abas Estatísticas e System prompt.

## Build, typecheck e testes

Na raiz do plugin:

```bash
npm install --legacy-peer-deps
npm run typecheck          # tsc --noEmit (index.ts + src/**/*.ts)
npm run typecheck:gui      # tsc --noEmit -p tsconfig.gui.json
npm run gui:build          # vite build -> dist/gui-experimental.cjs
npm run gui:watch          # rebuild contínuo
bun test test              # testes puros (metrics/live-rate/history/chart/cost/gateway/prompt/capture/scheduler/observability/rpc)
```

No repo pai (`opencode-tools`):

```bash
bun run typecheck
bun test plugins/stats/test
```

O `dist/` não é versionado. O `setup.sh` do repo pai roda `npm install` e
`npm run gui:build` dentro de `plugins/stats`.

## Layout

O contrato visual e de comportamento dos painéis é
[docs/gui-guideline.md](https://github.com/HitalloExiled/opencode-tools/blob/main/docs/gui-guideline.md).
Código de GUI comum a mais de um plugin vive em
`opencode-shared/gui` (submodule `shared/` do repo pai, linkado
em `node_modules` pelo `setup.sh`) — não copie para cá.

Regras: só tokens `--v2-*` (status em `--v2-state-*`, sem hex cru); controles de
`ctx.ui.*`; um container de scroll por painel com o `ScrollNav` do shared
(scroll infinito, botões ao topo/ao fim, Home/End/PageUp/PageDown); toda string
em `src/gui/i18n.ts` (PT-BR + EN-US); estados e chip do shared.


```text
index.ts                 # Plugin.define do servidor
src/
  capture.ts             # store em memória (dedupe por hash, LRU)
  prompt.ts              # classificação pura do system prompt
  rpc.ts                 # RpcHandlers<typeof StatsRpc>
  scheduler.ts           # fila adiada e coalescida da captura
  observability.ts       # interruptor em memória + ctx.storage
  runtime.ts             # store/scheduler/observability globais
  metrics.ts             # métricas puras da transcrição (incl. `messageChars`/`intervalLiveRate`)
  live-rate.ts           # `LiveRateTracker`: tok/s a cadência fixa, segura a última taxa
  history.ts             # ring buffer/escala/paths (puro)
  format.ts              # formatação locale-aware
  gateway.ts             # gasto da chave vindo das respostas do provider (só servidor)
  spend-store.ts         # persistência throttled da série de gasto no ctx.storage
  gui.tsx                # Plugin.define da GUI (./gui-experimental)
  gui/
    contract.ts          # StatsRpc + tipos PromptPart/PromptCapture/ObservabilityStatus/GatewayView
    setup.tsx            # Panel (abas stats/prompt) + Command + MenuItem
    stats.tsx            # aba Estatísticas
    prompt.tsx           # aba System prompt
    observability.ts     # estado compartilhado do interruptor + visibilidade
    gauge.tsx            # gauge SVG semicircular
    chart.tsx            # gráfico de linha/área SVG
    context-chart.tsx    # crescimento do contexto + checkpoints
    cost-chart.tsx       # série real da chave + projeção + limite
    cost-settings.ts     # provider selecionado persistido (global)
    header.tsx           # Slot session.header
    i18n.ts              # PT-BR + EN-US
test/                    # bun:test das funções puras
```

## Servidor

- `index.ts` registra `ctx.session.hook("context", ...)`,
  `ctx.session.hook("compaction", ...)`, `ctx.session.hook("http.request", ...)`,
  `ctx.session.hook("http.response", ...)` e `ctx.rpc.register(StatsRpc, handlers)`;
  o teardown descarta as assinaturas. A compactação **não** dispara o hook
  `context`: ela usa o hook `compaction`, então os dois precisam capturar. Se o
  evento de compactação já trouxer `result` (outro plugin forneceu o resumo),
  não há request e a captura é ignorada. `http.request` só carimba
  `performance.now()` no objeto `Request` (a mesma instância chega aos dois
  hooks, verificado em execução) num `WeakMap`; `http.response` alimenta a
  captura de spend do gateway (`runtime.capture`), lendo dois cabeçalhos e
  passando o carimbo — duas sessões podem responder fora de ordem, e o carimbo
  faz a resposta de um request mais antigo perder mesmo que traga um número
  maior (leitura anterior a um reset do budget). Sem o carimbo, valem só as
  regras de valor.
  Um servidor recém-iniciado só passa a ver a captura depois da primeira
  resposta; uma sessão já aberta continua na geração antiga até recarregar.
- O hook **não pode bloquear o caminho do request**: ele só lê
  `event.system.slice()`, `event.agent` e `event.model` e chama
  `runtime.scheduler.enqueue(...)`. Nada de classificação, contagem de bytes ou
  hash inline: esse trabalho atrasaria o request e distorceria o tok/s medido.
  Nunca deixe uma exceção da captura derrubar o request do modelo: o callback
  tem `try/catch` e loga em `console.error`.
- `src/scheduler.ts` guarda a última captura por sessão e drena no próximo
  `setImmediate`. Coalesce por sessão (a mais recente vence), conta
  `captured/coalesced/batches/dropped/errors`, mede lag e tempo de flush e
  engole falhas de captura via `onError`. `setEnabled(false)` descarta a fila.
- `src/observability.ts` mantém o interruptor **síncrono** lido pelo hook
  (default `true`), hidratado de `ctx.storage.get("observability")` e persistido
  com escrita serializada. Desligar limpa o store e a fila; religar retoma no
  próximo request. Um toggle explícito vence uma hidratação tardia.
- `src/runtime.ts` mantém store, scheduler, observabilidade, captura de spend e
  `spendStore` em `globalThis.__opencodeStatsRuntime__`: um hot reload registra
  uma RPC nova enquanto uma rota antiga ainda pode servir a janela, e o hook
  pode pertencer a qualquer geração. O teardown **não** limpa o runtime; só o
  usuário desliga e dá o flush final da série. Mantenha essa propriedade se
  refatorar o ciclo de vida.
- O runtime tem `RUNTIME_VERSION`: **incremente** ao mudar o formato do store,
  scheduler, observability ou da captura de spend. Sem o bump, o hot reload
  mantém o objeto antigo e a RPC nova chama métodos que ele não tem (ex.:
  `peek`). O runtime anterior é descartado e tem store/fila limpos ao trocar de
  versão.
- **O bump só vale depois de reiniciar o serviço.** O hot reload reavalia o
  entrypoint (`index.ts`), mas o servidor mantém os módulos importados
  (`src/runtime.ts`, `src/gateway.ts`, `src/spend-store.ts`, `src/rpc.ts`) em
  cache: `RUNTIME_VERSION` novo nunca é lido e `statsRuntime()` devolve o objeto
  da geração anterior. Por isso as duas pontas degradam em vez de estourar —
  `gateway` devolve `{ providers: [] }` quando o capture não tem `providers`, e
  o teardown engole um `spendStore.flush` ausente — e o entrypoint loga
  `[stats] runtime from an earlier generation (missing …)` uma vez por processo.
  Ao mexer nesses módulos, reinicie `opencode-cli serve --service`: **reiniciar
  o app desktop não reinicia esse processo** (`main.log` mostra `v2 CLI
  background service ready { probed: true }`).
- A RPC `opencode.stats/systemPrompt` recebe `{ sessionID, ifNoneMatch? }` e
  devolve `{ status: "missing" }`, `{ status: "unchanged", hash, capturedAt,
  requestCount }` ou `{ status: "capture", capture }`. `observability` devolve o
  status do pipeline e `setObservability({ enabled })` alterna e persiste.
- `src/gateway.ts` guarda o gasto real da chave que vem nas **respostas do
  modelo**: `x-litellm-key-spend` e `x-litellm-key-max-budget`, capturados pelo
  hook `http.response` do `index.ts` num store por provider
  (`createSpendCapture`), sem bloquear o request (só `headers.get` e um
  `Map.set`). `x-litellm-key-spend` é o **total da chave** no caminho de
  *streaming* (o que o OpenCode usa), alguns segundos/um request atrás; no
  caminho **não-streaming** o LiteLLM repete o custo da chamada
  (`x-litellm-response-cost`) nesse mesmo cabeçalho, e um cache miss do proxy
  devolve `0.0` — os dois casos são ignorados (o segundo faria um request de
  $0,0002 parecer um reset). **Ordem entre sessões:** o `http.request` carimba o
  início do request e `record` descarta um registro cujo request começou antes
  do aceito, então uma resposta atrasada de uma sessão anterior não sobrescreve
  a atual — nem quando traz um número maior (leitura tirada antes do reset da
  janela de budget); sem carimbo, valem só as regras de valor (maior valor
  vence; queda só acima de 50% é reset).
  **Série amostrada:** além do último valor, cada provider guarda uma série
  (`SPEND_SERIES_MAX` = 480 pontos): leituras dentro de `minGap` caem no mesmo
  ponto (a mais nova vence); ao encher, a série descarta um ponto sim/não, o
  mais novo sempre fica e o `minGap` dobra (piso de 60 s); uma queda acima de
  50% (reset de budget) zera a série. É essa série que o card desenha — nunca
  um custo local estimado.
  **Persistência (`src/spend-store.ts`):** a série vive em memória e é gravada
  no `ctx.storage` do plugin (chave `spend`, ao lado de `observability`) de
  forma **throttled** — a primeira leitura grava na hora, depois no máximo uma
  escrita a cada 5 min, e só se o snapshot mudou. O teardown do plugin chama
  `flush()`, então reload/quit não perdem nada; um crash perde no máximo os
  últimos ~5 min de pontos. `bindStorage` hidrata observability e série juntas;
  uma leitura viva vence o que estava no disco (a hidratação roda em paralelo
  com o hook).
  **Não existe chave configurável nem `/key/info`:** a chave da insi carrega
  `allowed_routes: ["llm_api_routes"]` e toda rota de management responde 403,
  então o caminho de management foi removido (junto com a modal). O RPC é
  `gateway({ providerID? })`, que devolve `{ providers, providerID, info }`:
  `providers` ordenado por gasto (maior primeiro), `providerID` o pedido ou o
  maior gastador, e `info = { spend, limit, series }` (a GUI nunca vê chave nem
  storage). Sem nenhuma captura, `{ providers: [] }` e o card mostra o estado
  vazio.
- `src/prompt.ts` é puro e não importa nada do runtime do servidor; ele expande
  `metadata.experimental.instructions` e classifica as chaves:
  - `core/instructions` → grupo `added`;
  - `api/*` → grupo `dynamic`, com `detail`;
  - demais `core/*` → grupo `fixed`;
  - partes extras → `dynamic`, com detecção de tags de plugins.
- `src/capture.ts` guarda a última captura por sessão em memória, deduplica por
  SHA-256 (incluindo as definições de tools), conta requests e aplica LRU por
  número de sessões e bytes totais. Guarda os bytes do system prompt (`totalBytes`)
  e das definições de tools (`toolBytes`). `peek` lê sem tocar no LRU (usado pelo
  status). Não persiste nada.

A ordem de carregamento importa: `stats` é carregado depois de `memory`,
`notes` e `plans` (ordem alfabética dos diretórios), então vê os blocos que eles
empilham em `system`. Um plugin carregado depois do `stats` pode não ser
classificado; documente isso se for adicionar um fallback.

## GUI

- `src/gui/setup.tsx` registra um `Panel` com duas abas:
  - `stats` — fechável (como a `prompt`), renderiza `StatsView`; reabre pelo
    comando ou pelo menu do painel;
  - `prompt` — abre pelo comando/menu, renderiza `PromptView` quando está em
    `input.open`.
  O `render` é keyed por `props.session.key` para remontar a view na troca de
  sessão (o store de amostras é por chave e sobrevive à troca). O setup também
  registra o comando **Ativar/Desativar observabilidade**
  (título reativo pelo signal); a entrada de menu correspondente foi removida —
  o toggle fica no cabeçalho da aba Estatísticas e na paleta de comandos.
- `src/gui/prompt.tsx` renderiza cada parte com `ctx.ui.Markdown` (componente do
  host, sem dependência no bundle). O toggle **Markdown | Bruto** mantém o
  `<pre>` original para inspeção; copiar/salvar e o filtro operam no texto bruto.
- `usePlugin()` só funciona dentro de contributions. **Não use `useT()` no
  setup**; leia `ctx.locale.locale()` diretamente (o setup não está sob o
  provider).
- `src/gui/contract.ts` é compartilhado entre servidor e GUI; importe apenas
  tipos na GUI quando possível.
- A GUI não pode importar `@opencode/util/session-turn` nem bibliotecas de
  chart: o `gui()` do Vite só externaliza os módulos que o app fornece. A
  fórmula de tok/s e os paths SVG são locais.
- Dados:
  - métricas ao vivo: `session.server.data.session.message.list(id)`;
  - histórico ativo: `client.session.context({ sessionID })`; `mergeMessages`
    cruza por id com a janela viva e mantém só o recorte ativo (visão
    **Contexto**); `mergeTimeline` cruza sem recorte (tok/s, turno, reasoning e
    totais) — uma compactação **não** pode zerar a leitura do painel;
  - status: `data.session.status(id)`;
  - prompt: `client.rpc(StatsRpc).systemPrompt({ sessionID, ifNoneMatch }, ...)`
    com `{ location: { directory: session.directory } }`; trate os três
    `status` (`missing`/`unchanged`/`capture`);
  - interruptor: `observability()` / `setObservability({ enabled })`;
  - custo: **nada de `session.stats`** — o card lê só
    `client.rpc(StatsRpc).gateway({ providerID? })`. O custo local
    (`cost-source.ts`) foi removido: a GUI nunca mistura estimativa local com o
    dinheiro da chave. Nunca leia `opencode.db`.
- `src/gui/cost-chart.tsx` desenha o card **Custo e projeção** (depois de
  **Sessão**): eixo X em tempo, eixo Y em **% do limite** quando há limite
  positivo (0/50/100/150+, linha de 100%) e em USD quando não há, curva da
  **série real da chave** (monotone cubic), projeção com inclinação = taxa das
  **últimas 24 h** medida nos próprios pontos (`rateWindow`/`sampledDailyCost`,
  `src/cost.ts`, puro), faixa futura
  hachurada e data do cruzamento. O eixo X marca **hoje** primeiro, depois um
  checkpoint a cada 10 dias (`COST_TICK_DAYS`, `forecastTicks`) e a **data do
  hit** (o cruzamento do limite) por último, em destaque mesmo caindo na
  projeção; cada checkpoint tem um guia tracejado no plot e `fitCheckpoints`
  (puro) resolve colisão com prioridade hit > hoje > anterior, então a data que
  responde "quando o saldo acaba" nunca some. O
  card é **só leitura** e o dinheiro vem das **respostas do provider**: o total é
  o `spend` da chave e o limite o `max_budget` — não há campo manual de limite,
  "já gasto", "última recarga", janela configurável nem chave do gateway. O
  provider é a única navegação, no cabeçalho, e a lista vem da captura
  ordenada por gasto. O eixo começa no **primeiro ponto da série** (limitado a
  90 dias atrás, `COST_AXIS_MAX_DAYS`); não existe janela fixa.
  O estado persiste em `src/gui/cost-settings.ts`, um store **global**
  (`ctx.storage.store`) com `selected`. O `costSettingsFor` mantém uma cópia
  **autoritativa** em `createSignal` e escreve no store com `set(...)` (valor
  inteiro, não `update` aninhado): o `.value` do store não re-renderizava os
  memos depois de um `update`. A semeadura do store só acontece uma vez, quando
  `ready()` fica verdadeiro, e nunca sobrescreve uma edição feita antes.
  A curva é **exatamente a série capturada**: nada é somado nem subtraído, então
  a ponta coincide com o KPI e não há degrau artificial mesmo com outro cliente
  na mesma chave. A taxa é a **das últimas 24 h** (`rateWindow`,
  `COST_RATE_WINDOW_MS`): a âncora é a última leitura até a borda da janela (uma
  série mais nova usa o próprio início) e a inclinação é `sampledDailyCost` =
  `(último − âncora) / max(1h, trecho)` (`COST_RATE_MIN_DAYS`) — ociosidade
  dentro da janela conta como gasto zero, um trecho de segundos não vira um dia
  inteiro e uma mudança de ritmo aparece em vez de diluir no histórico inteiro.
  Com menos de dois pontos o rodapé diz "aguardando outra leitura"; com série
  madura e nenhum gasto dentro da janela, "sem gasto nas últimas 24 h" e sem
  projeção. O cruzamento do
  limite parte do total da chave (`spend`) e o fim do eixo vem de `axisEnd`:
  cruzamento + 3 dias (teto de 90) ou, sem cruzamento, hoje + 30 dias. O resumo
  (`saldo acaba em ~data`, `não acaba no horizonte`, `limite já atingido`, `sem
  limite`) fica no KPI, junto do custo atual; a média e a legenda
  Uso/Forecast/Limite ficam no rodapé.
  **Sem série ainda:** o card mostra um **estado vazio** curto
  (`stats.costGatewayEmpty`) e nenhum botão; não há o que configurar. Uma
  exceção do RPC vira `null` e cai no mesmo estado vazio.
  O SVG é medido **no próprio `<section class="stats-card">`**, que é sempre
  renderizado — nunca dentro do `<Show when={provider()}>` condicional, senão o
  `ResizeObserver` montado no `onMount` não acha o host (os dados chegam depois)
  e o SVG de 360 px é esticado até a largura do card por
  `preserveAspectRatio="none"`. O fetch só roda com o painel visível e a
  observabilidade ligada; o botão de refresh relê o RPC.
- `src/gui/observability.ts` guarda o status do interruptor em um signal de
  módulo, compartilhado por `StatsView`, `StatsStrip` e `PromptView` (o estado é
  global ao processo). Não mantenha cópia local em cada componente.
- Com a observabilidade desligada, a aba Estatísticas mostra só o estado
  desativado com o botão de reativar, a faixa do cabeçalho some e a aba do
  prompt não chama a RPC. O sampler de ~3 Hz, o fetch de `session.context` e o
  ponto exato do passo só rodam com ela ligada e com o documento visível.
- **Barramento de eventos e plugins remotos**: o `createLiveStore` assina os
  eventos `session.` com fallback em degraus (`server: "*"` → servidor ativo,
  opção omitida → sem barramento). Plugin **remoto** não pode assinar eventos de
  outro servidor: o host lança `Remote plugin cannot subscribe to events from
  another server` na carga e mata todas as contribuições (menu, comandos,
  painel) — foi o que fez o Statistics sumir do menu num app conectado a um
  serviço remoto (relato 2026-12-24). O fallback mantém a GUI viva quando a
  sessão roteada está em outro servidor; a degradação é perder os chars de
  reasoning de sessões em outros servidores (os ticks de leitura continuam
  amostrando).
- O ring buffer de tok/s guarda 1024 amostras (~5,5 min a 333 ms) e **atravessa
  turnos**: um turno novo reseta o tracker e o `finalizedStep`, mas mantém o
  buffer, então as janelas 1m/3m/5m continuam mostrando a curva do turno
  anterior enquanto o novo roda (a capacidade cobre a janela mais larga). O
  sampler é a ~3 Hz enquanto `running` (333 ms). O store de
  `src/gui/live-store.ts` é **um só por app**:
  um ticker de 333 ms percorre o registry de sessões (chave `session.key`),
  alimentado pelo `setup` com `ctx.sessions.list()` e re-registrado pelos
  views. As entradas não são removidas ao trocar de rota, então um turno que
  continua no servidor segue amostrando enquanto outra sessão está aberta — e
  reabrir o painel mantém o gráfico. Cada tick lê `status`/`message.list` da
  própria sessão fora de escopo reativo; sessão ociosa não é lida (o gráfico
  desenha a linha zero). O tick de 66 ms do header só atualiza `now`
  (duração). A taxa ao vivo é a taxa
  de intervalo (tokens do último intervalo ÷ o intervalo) via `LiveRateTracker`
  (`src/live-rate.ts`): a taxa só é medida no tick em que chegaram tokens novos;
  sem streaming ativo — prefill, espera de tool (`running`), intervalo entre
  passos e fim da resposta — a taxa é **zero** e o sampler empurra a amostra 0,
  então o gauge e a linha caem em vez de congelar no último valor. O provider entrega a entrada do tool inteira num único evento,
  quando o corpo da resposta termina (não há deltas de input), então o tracker
  checa a espera **antes** do intervalo e ignora o intervalo depois de
  `time.streamed`: o input não vira um pico de milhares de tok/s no gráfico, e
  o ponto exato do passo continua contando esses tokens quando ele completa. O
  sampler empurra uma amostra ao vivo a cada tick enquanto o
  agente está ativo — inclusive em prefill e em espera de tool — para a janela
  nunca congelar no último valor; o ponto exato entra quando o passo completa. A
  escala do gauge só
  cresce (`niceScale`); o eixo Y do gráfico é dinâmico (`chartScale`), calculado
  a partir do pico e da média das amostras **dentro da janela exibida**
  (1m/3m/5m), então os rótulos precisam ser reativos.
  A janela deslizante combina os pontos exatos de todos os passos com as
  amostras ao vivo dos turnos recentes (ordenado, com o passo logo após o ao
  vivo em caso de empate) e preenche os gaps de ociosidade entre turnos
  (`fillIdleGaps`, `IDLE_GAP_MS` = 2 s em `src/history.ts`): depois de um gap
  longo a linha cai a zero no tempo da amostra anterior e fica plana até a
  seguinte, em vez de uma rampa diagonal entre dois pontos distantes. O domínio
  é a janela fixa `[now - minutos, now]`: períodos
  de ociosidade e pré-atividade aparecem como uma linha zero plana (o grid já
  desenha a linha de y=0) e o eixo Y e a média saem apenas das amostras
  visíveis. O preenchimento da área só aparece quando os dados visíveis
  alcançam as duas bordas da janela (`isWindowFull`, com tolerância de 2 s
  para o tick do sampler) e há pelo menos 3 pontos. O gráfico mantém um clock
  próprio de 33 ms que só roda enquanto houver um ponto visível com valor
  positivo (`hasPoint`): assim que o último ponto > 0 sai da janela a
  renderização para; quando novos dados chegam após uma pausa, um efeito
  resincroniza o `now` ao tempo do último sample para a janela não ficar
  atrasada. O rótulo do eixo X esquerdo mostra o horário local do início da
  janela (`formatClock`). Sessão ociosa: o header e o gauge mostram `0` e o
  gráfico desenha uma linha zero plana (queda no último sample visível + reta
  até a borda direita), com o mesmo valor lido do store compartilhado.
- O gráfico de crescimento do contexto (`src/gui/context-chart.tsx`) usa um
  ponto por request da timeline (`input + cache.read + cache.write`) e desenha
  uma linha vertical em cada compactação `completed` — checkpoint visual, sem
  persistência. `running`/`failed` não marcam reset. O eixo Y em tokens usa
  `tokenScale`; o **eixo X é o índice do request** (`normalizeByIndex`), não
  tempo — os pontos ficam igualmente espaçados, sem relação com o intervalo
  real entre requests. O cabeçalho mostra o último valor e o total acumulado
  da sessão (`accumulatedTokens`, sem reset na compactação, sempre sobre a
  série completa, via prop `accumulated`). `stats.tsx` passa a série e os
  checkpoints **completos** (sem recortar); o próprio `ContextChart` aplica a
  janela deslizante por contagem de requests (`requestWindow`,
  `requestWindowCheckpoints`, `CONTEXT_WINDOW_SIZES` = 100/300/500, default
  `CONTEXT_WINDOW_DEFAULT` = 300) com um signal interno e um seletor no
  cabeçalho (reaproveita a classe `.stats-token-view`); `checkpointIndex`
  posiciona cada checkpoint entre os dois requests da janela em que ele caiu.
  A visão é best effort para mensagens que já saíram da janela viva da
  timeline.
- Layout: use as variáveis `--v2-*` com fallback (como `notes`/`plans`) para
  funcionar nos temas claro e escuro. O bundle carrega o próprio CSS em
  `<style>`.

## i18n e convenções

- **Toda string visível existe em PT-BR e EN-US**, com EN-US como fallback
  (`src/gui/i18n.ts`). Código e identificadores em inglês.
- Rótulos vindos do servidor usam `labelKey` para as fontes conhecidas; o
  `label` neutro é só fallback para chaves desconhecidas.
- Não grave arquivos no repositório em runtime. Copiar/salvar o prompt são
  ações explícitas do usuário (`ctx.system.copy` / `ctx.system.save`).
- Não leia `opencode.db` nem crie um banco novo.

## Quando vale a pena o desktop (+ devtools)

O desktop com devtools é ferramenta de **aceitação e de comportamento
temporal**, não de verificação de lógica (procedimento completo e regra no repo
pai: `README.md` § "Subir o OpenCode desktop para validar UI" e `AGENTS.md` §
"Validating plugin UI in the OpenCode desktop"). Vale a pena quando a mudança
é temporal/ao vivo (streaming, gauge caindo a zero no idle, histórico do
gráfico atravessando turnos) ou toca a integração plugin ↔ shell (registro de
Panel/Command/MenuItem, command palette, side region, slots); para a lógica de
amostragem e cálculo (`history.ts` e testes), `bun test` + typecheck provam
mais rápido e mais barato. Regra de bolso: fix puro pequeno → desktop
opcional; mudou registro, GUI ou temporização visível → desktop obrigatório,
com screenshot como evidência. Lembrete: o painel abre pela command palette
(`Ctrl+K` → "Open Statistics") ou pelo "+" da side region — não pelo menu
"More options" da sessão — e teclas sintéticas via CDP não disparam o keymap
do app.

## Git

Este repositório é um **submodule** em `opencode-tools/plugins/stats`. Nunca
commite em `main`: crie uma branch (`git switch -c <tipo>/<slug>` a partir de
`main` atualizado), commite nela e só faça merge depois do OK do usuário
(`git merge --no-ff`). Branch merged (ou abandonada) é apagada na hora, local e
no `origin` — nada de branch morta.

1. commit na branch aqui; no merge aprovado, `main` avança, a branch é apagada e
   o push vai para o origin;
2. no repo pai, o ponteiro (`git add plugins/stats`) vai numa branch também,
   apontando para o `main` novo daqui, e o merge/push do pai vem por último.

Nunca commite mudanças daqui pelo repo pai.
