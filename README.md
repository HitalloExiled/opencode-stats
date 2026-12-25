# opencode-stats

Plugin do [OpenCode](https://opencode.ai) (V2) que mostra, na UI do app
desktop, o desempenho da sessão e o **system prompt** que o modelo recebeu.

Duas abas no painel lateral:

- **Estatísticas** — gauge de tok/s, histórico em gráfico de linha, métricas do
  turno e totais da sessão (tempo médio de resposta, reasoning, tool calls,
  tokens e custo).
- **System prompt** — o prompt fixo, o adicionado (AGENTS.md) e o adicionado
  dinamicamente (notes, memory, plans e entradas `api/*`), com filtros, cópia e
  salvamento em `.md`.

Além disso, uma faixa compacta no cabeçalho da sessão mostra o tok/s atual, a
duração, o reasoning e a quantidade de tool calls do último turno.

Um botão **Parar/Iniciar** (ícone play/stop) na aba Estatísticas **liga e
desliga a observabilidade** de todo o processo: com ela desligada, a captura do
prompt e a amostragem de tok/s param, a faixa do cabeçalho some e as duas abas
mostram um estado desativado com a ação de reativar. O estado fica no
`ctx.storage` do servidor (chave `observability`), então sobrevive a reinícios e
hot reloads.

O plugin é autocontido: só usa `@opencode/plugin` e `effect` (a GUI é Psychoscript
bundlada por esbuild, sem SolidJS/vite), e não grava nada no repositório. O prompt
capturado fica **em memória** no processo do servidor; não há banco novo.

## Instalação

```bash
git clone git@github.com:HitalloExiled/opencode-stats.git
cd opencode-stats
npm install --legacy-peer-deps
npm run gui:build
mkdir -p ~/.config/opencode/plugins
ln -sfn "$PWD" ~/.config/opencode/plugins/stats
```

> `--legacy-peer-deps` porque `@opencode/plugin` declara peers opcionais que o
> npm só resolve com essa flag.

Reinicie o OpenCode (ou aguarde o hot-reload). O repo `opencode-tools` consome
este projeto como **git submodule** em `plugins/stats`; o `setup.sh` faz o
symlink, instala as dependências e compila o bundle da GUI.

## O que aparece

### Aba Estatísticas

- **Gauge de tok/s**: valor atual. Durante a transmissão o valor é estimado;
  ao terminar cada passo, o exato substitui a estimativa. A média da sessão fica
  marcada no arco.
- **Escala adaptativa**: o gauge tem piso de 40 tok/s e degraus redondos (40,
  60, 80, 100, 120, 160, 200...); a escala só cresce durante a sessão, então o
  arco não pula a cada amostra. O eixo Y do gráfico é recalculado para o pico
  da janela exibida (**Turno** ou **15m | 30m | 1h**), com degraus a partir de
  10 tok/s e um pequeno respiro; ao trocar de janela ele também desce.
- **Histórico**: gráfico de linha + área com toggle **Turno | 15m | 30m | 1h**.
  No turno, o eixo cobre o turno inteiro (amostras de 1 Hz durante o streaming
  e um ponto exato por passo concluído); nas janelas de tempo, um ponto exato
  por passo concluído dentro de uma janela deslizante dos últimos 15, 30 ou
  60 min — em sessões longas, evita amassar toda a sessão em uma linha. O eixo
  se adapta às amostras presentes na janela (como no turno), então períodos de
  ociosidade não deixam espaço vazio no desenho. O eixo Y se ajusta à janela
  exibida e a média dessa janela aparece como linha tracejada.
- **Crescimento do contexto**: no card Sessão, acima da barra do contexto,
  gráfico de linha do prompt de cada request (`input + cache.read +
  cache.write`). O **eixo X é o número do request** (1º, 2º, 3º...), não o
  tempo — os pontos ficam igualmente espaçados, sem relação com o intervalo
  real entre requests. Cada compactação **concluída** vira um checkpoint
  vertical entre os dois requests em que ela caiu, com o tamanho do contexto
  antes e depois no tooltip. Compactações em andamento ou com falha não marcam
  reset. O cabeçalho mostra o último valor e o **total acumulado** da sessão
  (soma dos prompts de todos os requests, sem reset na compactação, sempre a
  sessão inteira). O gráfico em si mostra uma **janela deslizante de
  requests** — um seletor no cabeçalho alterna entre os últimos 100, 300
  (padrão) ou 500 requests; checkpoints fora da janela selecionada somem do
  desenho; sessões mais curtas que a janela mostram tudo. Nada é persistido.
- **Turno atual**: duração, output, 1º token, reasoning (tokens, tempo e
  participação no output) e tool calls com status, duração e argumento resumido.
- **Sessão**: turnos, passos, tempo médio por resposta e por turno, tok/s
  médio/máximo, composição de tokens em duas visões — **Contexto** (padrão:
  prompt do último request concluído: input, ferramentas estimadas e cache; uso
  da janela e composição do conteúdo por sistema, reasoning, ferramentas
  (definições + resultados) e conversa, com detalhamento do system prompt) e
  **Processados**
  (todos os passos desde a última compactação: input, ferramentas estimadas,
  output, reasoning e cache) —, custo, taxa de sucesso e ranking de ferramentas,
  além de passos/tokens por modelo.
- **Custo e projeção**: card próprio depois de **Sessão**, no escopo da
  **máquina inteira** (não só da sessão aberta), com um **seletor de provider**
  (um por vez; a lista vem do gasto capturado). O card é **só leitura** e o
  dinheiro vem das **respostas do provider**: o total é o `spend` da chave e o
  limite o `max_budget` — não existe campo manual de limite, "já gasto",
  "última recarga", janela configurável nem chave do gateway, e o custo local
  que a GUI calculava (`session.stats`) saiu do card: a curva é o gasto real da
  chave, então KPI, curva, média e cruzamento falam do mesmo dinheiro. Sem
  nenhuma leitura ainda o card mostra um estado vazio curto e nada para
  configurar.
  A curva é **exatamente a série capturada** (nada somado nem subtraído), então
  a ponta coincide com o total, mesmo com outro cliente na mesma chave. O eixo
  X é tempo: o primeiro checkpoint é **hoje**, depois um a cada **10 dias** e o
  último é a **data do hit** (o cruzamento do limite), em destaque mesmo quando
  cai na projeção; cada um tem um guia vertical tracejado no plot e, em colisão,
  o hit vence hoje. O eixo Y é **% do limite** quando há limite positivo
  (0/50/100/150, com a linha de 100%) ou **USD acumulado** quando não há. A
  **projeção** parte de hoje com inclinação igual à **taxa das últimas 24 h**
  medida entre os próprios pontos: a âncora é a última leitura até a borda da
  janela (`rateWindow`), uma série mais nova usa o próprio início, e o trecho
  tem piso de 1 hora para uma série recém-nascida não projetar zero. Com menos
  de dois pontos não há projeção; com série madura e nenhum gasto na janela, o
  rodapé diz "sem gasto nas últimas 24 h". A linha vai até o **cruzamento do
  limite** (+3 dias, teto de 90) ou, sem
  cruzamento, até hoje + 30 dias. O resumo (`saldo acaba em ~data`, `não acaba
  no horizonte`, `limite já atingido`, `sem limite`) fica no topo, junto do
  custo atual; o rodapé mostra a **média 24 h em %/dia** e a legenda
  Uso/Forecast/Limite. O SVG é redesenhado na largura medida do card (sem
  esticar) e acompanha o redimensionamento da janela. O eixo começa no primeiro
  ponto da série (limitado a 90 dias atrás), então não há janela fixa.
  O **gasto real da chave** vem das **respostas do modelo**: o servidor lê
  `x-litellm-key-spend` (total da chave) e `x-litellm-key-max-budget` no hook
  `http.response` e guarda o **último valor e uma série amostrada** por provider
  (`0.0` de cache miss e o par não-streaming com `x-litellm-response-cost` são
  ignorados). O `http.request` carimba o início de cada request, então uma
  resposta atrasada de uma sessão anterior não sobrescreve a mais nova — nem
  quando traz um número maior, como a leitura tirada antes de o budget
  reiniciar. A série é limitada a 480 pontos por provider: leituras próximas
  caem no mesmo ponto e, ao encher, a resolução cai pela metade; um reset de
  budget (queda acima de 50%) começa série nova. Ela é gravada no `ctx.storage`
  do plugin (chave `spend`) sem reescrever o JSON a cada resposta: a primeira
  leitura grava na hora, depois no máximo uma vez a cada 5 min, sempre que o
  snapshot mudou, e o teardown faz um flush final. O card sobrevive a um
  restart; um crash perde no máximo os últimos ~5 min de pontos. Não há rota de
  management: a chave da insi só permite `llm_api_routes`, e `/key/info`
  responderia 403.

O tok/s usa a mesma fórmula do rodapé do TUI: `(output + reasoning) /
(streamed - created)` por passo, agregado antes de dividir. O tempo de
ferramenta e as pausas de raciocínio ficam fora da conta.

### Aba System prompt

- **Fixo**: prompt base do OpenCode (ou do agente) + `core/codemode`,
  `core/mcp-guidance`, `core/reference-guidance`, `core/skill-guidance`,
  `core/date` e `core/environment`.
- **Adicionado**: `core/instructions` (AGENTS.md e instruções globais/projeto).
- **Dinâmico**: entradas `api/*` de `session.instructions.entry` e blocos
  injetados por plugins (`<notes-context>`, `<memory-context>`,
  `<plans-context>`, `<plans-plugin>` e regras de roteamento).
- Filtro por grupo, busca, visão por fonte ou texto completo, cópia por parte e
  "copiar tudo"/"salvar .md".
- As partes e o texto completo são renderizados como **Markdown** pelo
  componente nativo do host (`ctx.ui.Markdown`), com toggle **Markdown | Bruto**.
  O modo bruto mantém o texto exato e a prévia de 4.000 caracteres; copiar,
  copiar tudo, salvar `.md` e o filtro usam sempre o texto original.
- O cabeçalho mostra agente, modelo, tamanho total, número de partes, horário da
  captura e contador de requests.
- Antes do primeiro request da sessão a aba mostra um estado vazio explicando
  que a captura acontece no próximo request.
- Com a observabilidade desligada, a aba mostra o estado desativado e um botão
  para reativar; nenhuma RPC de prompt é chamada.

### Faixa do cabeçalho

`⚡ 27.4 tok/s · 🕐 18.6s · 🧠 1.2k · 🔧 7 tools`, com um pulso enquanto o
turno está em andamento (inclusive durante ferramentas). O valor exato
substitui a estimativa quando cada passo termina. Clicar abre a aba
Estatísticas. A faixa não aparece em sessões sem passos do assistente nem com a
observabilidade desligada.

## Atalhos e comandos

- `mod+shift+s` — abrir Estatísticas.
- `mod+shift+i` — abrir System prompt.
- Menu do painel da sessão — entradas **Estatísticas** e **System prompt**.
- Paleta de comandos — **Ativar/Desativar observabilidade** (mostra um toast com
  o novo estado).

## Como funciona

O plugin tem duas partes:

- **Servidor** (`index.ts`): registra os hooks `session.context` (passos normais)
  e `session.compaction` (request de sumarização da compactação, que usa um hook
  próprio) e captura o array `system` montado para o request; registra também
  `session.http.request` (carimba o início de cada request para ordenar as
  respostas) e `session.http.response`, que só lê dois cabeçalhos do gateway para
  a captura de spend e agenda a gravação throttled da série. A segunda parte
  normalmente carrega
  `metadata.experimental.instructions`, com uma entrada `{ key, text }` por
  fonte; os plugins `notes`, `memory` e `plans` acrescentam partes extras
  depois. O hook **não** classifica nem faz hash: ele tira um snapshot raso do
  array e enfileira no scheduler; a classificação, a contagem de bytes e o
  SHA-256 rodam no próximo tick (`setImmediate`), fora do caminho do request.
  O scheduler junta por sessão (a captura mais recente vence) e registra
  coalescência, lag e tempo de processamento. A última captura de cada sessão
  fica em memória (hash, agente, modelo, `capturedAt` e contador de requests) e
  é servida pela RPC `systemPrompt`, que aceita `ifNoneMatch` para não reenviar
  o payload quando o hash não mudou. A RPC `gateway({ providerID? })` devolve o
  spend que os cabeçalhos das respostas do provider já carregaram
  (`x-litellm-key-spend`/`x-litellm-key-max-budget`, lidos no
  `http.response`): `{ providers, providerID, info }`, com `info = { spend,
  limit, series }`, ou `{ providers: [] }` sem nenhuma resposta ainda. Não
  existe chave configurável nem rota de management.
- **GUI** (Psychoscript, entrada `src/gui/init.ts`): calcula métricas e histórico a partir de
  `session.server.data` e desenha o gauge/gráfico em SVG, sem biblioteca de
  charts. As métricas usam **dois recortes**:
  - leitura (tok/s, turno atual, reasoning, histórico e totais da sessão): união
    da timeline viva com `session.context`, **sem** descartar o histórico
    anterior à última compactação — uma compactação não pode zerar a leitura;
  - visão **Contexto** (composição e uso da janela): só o histórico ativo
    devolvido por `session.context`, mesclado com a janela viva. Mensagens
    anteriores ao início do histórico ativo ficam de fora, porque não vão no
    próximo request.
  O painel refaz o fetch de `session.context` assim que uma compactação conclui,
  sem esperar o turno terminar. O gráfico de **crescimento do contexto** também
  lê a timeline (um ponto por request) e marca as compactações concluídas como
  checkpoints; como a janela viva guarda só as mensagens recentes, ele é best
  effort para o início da sessão.

Store, scheduler e chave de observabilidade são **globais ao processo**
(`globalThis.__opencodeStatsRuntime__`), não recriados a cada `setup`: um hot
reload mantém uma fila e um interruptor só. O teardown descarta as assinaturas,
mas não limpa o store; apenas desligar a observabilidade limpa.

## Dados e privacidade

- Nenhum banco novo, nenhum arquivo no repositório.
- O que persiste no `ctx.storage` do plugin (o mesmo mecanismo usado pelo
  `plans` para o locale) são só duas chaves: o booleano da observabilidade
  (`observability`) e a série de gasto da chave (`spend`, até 480 pontos por
  provider, com escrita no máximo a cada 5 min e flush no teardown). As capturas
  de prompt continuam só em memória.
- A captura do prompt fica só no processo do servidor, em um store global ao
  processo (sobrevive ao hot reload do plugin), e é perdida ao reiniciar; o
  próximo request recaptura.
- Copiar e salvar são ações explícitas do usuário. "Salvar .md" usa o diálogo do
  app e grava onde o usuário escolher.

## Limitações (v0)

- Não inclui subagentes nos totais.
- Os totais da sessão e o turno/reasoning cobrem a **timeline** da sessão
  (mantendo o histórico anterior à compactação). A visão **Contexto** usa só o
  histórico ativo (mensagens depois da última compactação), que é o que o
  próximo request enviaria.
- O gráfico de crescimento do contexto cobre a timeline disponível na janela
  viva; mensagens que já saíram dela não são recuperáveis.
- A captura vê o `system` no momento em que o hook roda. Como o `stats` é
  carregado depois de `memory`, `notes` e `plans` (ordem alfabética), os blocos
  deles entram; um plugin carregado depois do `stats` pode ficar sem rótulo.
- Sem diff entre capturas e sem persistência das séries entre reinícios.
- tok/s ao vivo é uma estimativa por caracteres ÷ 4; o valor exato substitui a
  estimativa ao concluir o passo. O número não leva marcador de estimativa; o
  pulso/pill de geração é que indica o turno em andamento.
- O segmento **ferramentas** da composição de tokens é uma estimativa pelos
  caracteres do conteúdo retornado pelas tools (÷ 4), descontada do input para
  não contar os mesmos tokens duas vezes. O provider não reporta tokens de
  ferramenta separadamente. Na visão **Contexto**, o total é o prompt do último
  request concluído (`input + cache`), sem output/reasoning. A barra da janela
  é empilhada por conteúdo: system prompt (estimado pelos bytes da captura ÷ 4),
  reasoning (tokens de raciocínio dos passos anteriores, quando o provider os
  reenvia), ferramentas (definições de tools capturadas do request + resultados
  estimados) e o restante (conversa). Quando o modelo é conhecido, a barra mostra
  o uso (prompt ÷ `limit.context`) e só a parte preenchida é dividida nesses
  segmentos; sem o limite, ela mostra apenas a composição. O system prompt é
  detalhado por parte logo abaixo. A barra também marca o **ponto de
  compactação automática** (janela − 15%, mínimo de 16k), espelhando o cálculo
  do servidor. A barra de tipos de token
  (input/tools/output/reasoning/cache) aparece só na visão **Processados**.
- A leitura do interruptor no `ctx.storage` é assíncrona. Um request que chegue
  antes da hidratação pode ser capturado mesmo com o estado persistido em
  `false`; ao ler `false`, o plugin limpa as capturas e a fila.
- Capturas da mesma sessão enfileiradas no mesmo tick são coalescidas (a mais
  recente vence). O painel mostra sempre a última.

## Estrutura

```text
index.ts                 # servidor: hooks de contexto/resposta + RPC
src/server/              # código do servidor — consumido pelo Bun como TypeScript
  contract.ts            # contrato RPC + schemas Effect (tipos servidor ↔ GUI)
  rpc.ts                 # handlers RPC
  runtime.ts             # store/scheduler/observability globais
  capture.ts             # store em memória + dedupe/LRU
  prompt.ts              # classificação do system prompt (puro)
  scheduler.ts           # fila adiada e coalescida da captura
  observability.ts       # interruptor em memória + ctx.storage
  gateway.ts             # gasto da chave no gateway LiteLLM (só servidor)
  spend-store.ts         # persistência throttled da série no ctx.storage
  metrics.ts · history.ts · live-rate.ts · cost.ts · format.ts   # módulos puros
src/gui/                 # fontes TypeScript da GUI — o esbuild as compila (o
                         # loader não as vê: ficam fora da pasta do psychoscript)
  init.ts                # entrada ./gui-experimental → defineWindow
  stats-body.ts          # aba Estatísticas
  prompt-view.ts         # aba System prompt
  charts.ts              # gauge e gráficos (SVG + canvas)
  live-store.ts          # sampler de tok/s ao vivo
  rpc.ts · settings.ts · format.ts
  pure.js                # bundle commitado dos módulos puros (a GUI o requisita)
  types.d.ts             # declarações ambientes do contrato
  tsconfig.json          # config do typecheck:gui
  package.json           # { "type": "commonjs" }
gui/                     # pasta do psychoscript — o loader só vê isto
  plugin.toml            # manifest (contract 1.22, entry dist/init.js)
  dist/init.js           # bundle CJS gerado (gitignored) — o único JS carregado
  locales/br.json        # PT-BR
  locales/en.json        # EN-US (fallback)
test/                    # bun test das funções puras + comportamento da GUI
```

## Desenvolvimento

```bash
npm install --legacy-peer-deps
npm run typecheck          # servidor (index.ts + src/server/**/*.ts)
npm run typecheck:gui      # GUI (src/gui/tsconfig.json)
npm run gui:build          # esbuild → gui/dist/init.js
bun test test
```

O `gui/dist/` é ignorado pelo git; o `setup.sh` do `opencode-tools` compila o
bundle em cada máquina.
