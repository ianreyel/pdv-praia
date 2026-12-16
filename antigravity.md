# PROMPT E PLANO DE EXECUÇÃO — ANTIGRAVITY (Frontend, UX, PWA e Integração Visual)

## 1. Seu Papel no Projeto
Você é o engenheiro de **Frontend, UX/UI e PWA** do projeto `pdv-praia`.
Antes de qualquer ação, leia obrigatoriamente:
1. `regras.md` (normas invioláveis — não editar)
2. `seguranca.md` (especialmente regras de XSS, saída segura no DOM e sessão — não editar)
3. `ux.md` (paleta, tokens CSS, telas e ergonomia)
4. `rag.md` (estado atual e contratos disponibilizados pelo Codex)

## 2. Arquivos sob sua Responsabilidade
- **PODE editar:** `/public/index.html`, `/public/css/**`, `/public/js/app.js`, `/public/manifest.json`, `/public/sw.js`, `/public/icons/**`, `/public/images/**`, `rag.md` (handoff) e `antigravity.md` (apenas marcar checkboxes concluídos).
- **NÃO editar:** `/supabase/**`, `/server.js`, `/public/js/store.js` (se faltar algum dado ou método na API/store, registre como pendência para o Codex em `rag.md`).

## 3. Requisitos Adicionados pelo Dono do Projeto

### Onda 1 — Cozinha Filtrada, Painel de Prontos, Notificações e Busca
- [x] **R1 (Cozinha exibe apenas pratos):** Na tela Cozinha (KDS), renderizar apenas pedidos com `has_kitchen_items = true` e listar somente os itens com `goes_to_kitchen = true` dentro de cada card (ocultar bebidas/drinks da cozinha).
- [x] **R2 (Painel de Pedidos Prontos — Caixa e Atendente):** Criar seção/aba **"Prontos"** visível para `atendente`, `caixa` e `admin` (com badge contador na barra inferior quando houver pratos aguardando retirada). Cada card mostra mesa ou nome do cliente, itens prontos, tempo de espera e botão **"Entregue"** (`ready -> delivered`).
- [x] **R3 (Notificação no celular):** Para `atendente` e `caixa`, adicionar botão **"Ativar alertas"** no topo (pedindo permissão `Notification.requestPermission()`). Quando chegar evento Realtime de pedido passando para `'ready'`, disparar notificação nativa (via Service Worker `sw.js` se disponível, com fallback para `new Notification`), tocar alerta sonoro e vibrar (`navigator.vibrate`).
- [x] **R4 (Barra de pesquisa no Cardápio):** Adicionar campo de pesquisa em tempo real no topo do Cardápio (consumindo `filterProducts` de `utils.js`), funcionando para buscar qualquer item (bebidas, pratos, peixes, drinks) ou dentro da categoria selecionada, com botão limpar (`X`), controles `+`/`-` direto nos resultados e escape rigoroso contra XSS.

### Onda 2 — Aba Clientes (Balcão), Checkout Misto e Aba Relatórios (Admin)
- [x] **R5 (Aba Clientes / Balcão):** Adicionar aba **"Clientes"** para `atendente`, `caixa` e `admin` com:
  - Formulário rápido de cadastro: **Nome** (obrigatório) e **Telefone** (opcional, com máscara leve).
  - Lista/busca de clientes mostrando quem tem comanda aberta no balcão (`Em aberto` / valor parcial) vs `Livre`.
  - Tocar no cliente abre exatamente o mesmo fluxo de Cardápio, Resumo e Fechamento de Conta das mesas, identificando no topo `Balcão: [Nome]`.
- [x] **R6 (Checkout com Pagamentos Mistos):** Na tela de fechamento de conta (mesa ou balcão), permitir adicionar múltiplas parcelas de pagamento (ex.: `R$ 10,00 Dinheiro` + `R$ 6,00 Pix`). Exibir em tempo real: **Total da conta**, **Total informado**, **Falta pagar** (em destaque laranja/vermelho) e **Troco** (se houver dinheiro). Manter o botão **"Confirmar e Liberar"** desabilitado enquanto `Falta pagar > 0`.
- [x] **R7 (Aba Relatórios — exclusivo Admin):** Adicionar aba **"Relatórios"** (ou sub-aba em destaque na Gestão) visível somente para `admin`, com filtros por **Dia/Período** (padrão: hoje), **Produto**, **Categoria** e **Forma de pagamento** (`Pix`, `Dinheiro`, `Cartão`). Exibir cards de resumo (Total do filtro + total por meio de pagamento considerando pagamentos mistos), tabela de produtos vendidos (qtd e valor) e lista de vendas do período.
### Onda 3 — Pop-up de Remoção Unitária e Cozinha FIFO com Notificação
- [x] **R8 (Componente de Pop-up customizado — zero `alert`/`confirm`):**
  - Auditar todo `public/js/app.js` e remover qualquer `window.alert`, `window.confirm` ou `window.prompt` existente.
  - Criar componente reutilizável de modal customizado (`showConfirmModal({ title, message, confirmLabel: 'Sim', cancelLabel: 'Não', danger })`) seguindo `ux.md`, com botões grandes (`>= 48px`), fechamento acessível e escape rigoroso contra XSS.
- [x] **R9 (Botão `X` para remover 1 unidade por vez na comanda):**
  - Na tela de detalhes da comanda aberta (mesa ou balcão), exibir botão **`X`** ao lado de cada item lançado.
  - Ao tocar no **`X`**, abrir o pop-up customizado perguntando antes de executar (ex.: *"Remover 1x Coca-Cola? Restarão 9"* — ou *"Remover a última unidade de Coca-Cola?"*).
  - **Botões obrigatórios:** `Não` (fecha sem alterar nada) e `Sim` (desabilita durante o envio, chama `PDVStore.removeOrderItemUnit` com `idempotency_key` e atualiza o total na tela).
  - *(Opcional — confirmar com o usuário)*: usar o mesmo pop-up `Sim` / `Não` antes de confirmar o envio/adição de um novo pedido na comanda, se solicitado.
- [x] **R10 (Painel da Cozinha — Notificação + Fila por Ordem de Chegada):**
  - **Notificação na Cozinha:** Quando chegar um novo pedido de cozinha (`has_kitchen_items = true` e `kitchen_status = 'pending'`) via Realtime, disparar:
    1. Notificação nativa do navegador/PWA (via Service Worker `sw.js` com fallback para `new Notification`) informando mesa/balcão e resumo dos pratos.
    2. Alerta sonoro distinto (Web Audio API) + vibração (`navigator.vibrate`) quando permitido.
    3. Botão fixo no topo da Cozinha **"Ativar notificações e som"** (para liberar permissão do navegador com 1 toque) + indicador visual se os alertas estão ligados.
  - **Ordem de chegada (FIFO):** Usar `sortKitchenOrdersFIFO` de `utils.js` para renderizar os pedidos rigorosamente do **mais antigo para o mais novo** (sem deixar pedidos antigos descerem na fila).
  - Exibir em cada card: posição na fila (`#1`, `#2`...), horário exato de chegada e cronômetro ao vivo (`há 12 min`), com alerta visual progressivo (amarelo após 10 min, laranja/vermelho após 15 min) para destacar pedidos antigos.
### Onda 4 — Interface de Cancelamento com Justificativa e Painel de Desperdícios
- [x] **R11 (Pop-up Customizado de Cancelamento com Justificativa — zero `prompt`/`confirm`):**
  - Criar modal próprio (`showCancelDishModal`) seguindo `ux.md` contendo:
    - Resumo do prato, mesa/balcão e estágio atual (badge indicando claramente se será registrado como **"Cancelamento"** ou **"Desperdício"**).
    - Seletor de quantidade a cancelar (padrão `1`, até a quantidade do item no pedido).
    - Botões rápidos de justificativa (chips clicáveis que preenchem o campo para agilizar no celular): *"Faltou ingrediente"*, *"Cliente desistiu"*, *"Demora no preparo"*, *"Erro no lançamento"*.
    - Campo de texto obrigatório **"Justificativa"** (mínimo 3 caracteres) para digitar ou complementar o motivo.
    - Botões grandes (`>= 48px`): **Voltar** e **Confirmar Cancelamento** (desabilitado enquanto a justificativa estiver vazia e travado com spinner durante o envio usando `idempotency_key`).
- [x] **R12 (Pontos de Acionamento — Cozinha, Prontos e Comanda):**
  - **Na Cozinha (KDS):** adicionar botão **"Cancelar prato"** ao lado dos pratos em `Aguardando`, `Em preparo` e `Prontos`. Ao confirmar, o prato sai da fila da cozinha e é descontado imediatamente da comanda da mesa/balcão via Realtime.
  - **No Painel de Prontos (`atendente`, `caixa`, `admin`):** adicionar botão **"Cancelar / Desistiu"** para casos em que o prato já ficou pronto mas o cliente não quer mais (registra como `desperdicio` e remove da comanda).
  - **Na Comanda Aberta (Mesa ou Balcão):** ao cancelar um prato já enviado para a cozinha, abrir o mesmo `showCancelDishModal` exigindo justificativa para manter o histórico completo.
- [x] **R13 (Aba/Seção "Desperdícios e Cancelamentos" no Painel Admin):**
  - Visível exclusivamente para `role = 'admin'` (dentro de Relatórios ou como sub-aba dedicada).
  - Filtros: **Período/Dia** (padrão: hoje), **Tipo** (`Todos`, `Desperdício`, `Cancelamento`) e **Produto**.
  - Cards de resumo no topo: **Total em Desperdício (R$ e qtd)** em destaque laranja/vermelho e **Total em Cancelamentos (R$ e qtd)**.
  - Lista cronológica de revisão exibindo: data/hora, badge `Desperdício` ou `Cancelamento`, prato e quantidade, valor perdido, mesa/balcão, estágio em que foi cancelado (`Aguardando` / `Em preparo` / `Pronto`), **justificativa** (escapada contra XSS) e nome/papel de quem cancelou.

## 4. Plano de Execução em Fases (Executar 1 Fase por Vez)

### Fase A1 — Higiene de Segurança no Front-end (XSS e Login)
- [x] Auditar todo `innerHTML` em `public/js/app.js` e garantir escape rigoroso (`escapeHtml`) em todos os dados dinâmicos (nomes de produtos, observações de pedido, nomes de mesas e usuários).
- [x] Remover chips de login rápido (`data-quick-login`) e dicas de senha padrão em ambiente de produção.
- [x] Garantir mensagens genéricas de erro no login ("Login ou senha inválidos").
- **Critério de aceite:** Inserir `<img src=x onerror=alert(1)>` no campo de observação do pedido não executa script.

### Fase A2 — Navegação e Telas para os 4 Papéis (RBAC Visual)
- [x] Adaptar `renderBottomNav()` e guardas de tela para os 4 papéis: `atendente`, `cozinha`, `caixa` e `admin`.
- [x] Separar claramente tela de **Caixa** (fechamento de conta + resumo do turno) da tela de **Gestão** (`admin`: produtos, estoque, mesas, equipe).
- [x] Garantir que `cozinha` entre direto na tela KDS e não veja controles financeiros.
- **Critério de aceite:** Testar visualmente os 4 perfis no navegador confirmando abas e bloqueios corretos.

### Fase A3 — Resiliência no 4G e Prevenção de Duplo Clique
- [x] Adicionar indicador discreto de status de conexão no topo (`Online` / `Reconectando...`).
- [x] Em **Finalizar pedido** e **Confirmar pagamento**, desabilitar o botão durante o envio, mostrar spinner e manter o carrinho intacto com botão **Tentar novamente** em caso de falha de rede (reutilizando a mesma `idempotency_key`).
- **Critério de aceite:** Simular queda de rede (Offline no DevTools) sem perder itens do carrinho nem duplicar pedido ao reconectar.

### Fase A4 — Polimento Visual do Wireframe e Cozinha (KDS)
- [x] Garantir fidelidade visual à paleta de `ux.md` (ondas, contraste sob sol forte, botões `>= 48px`).
- [x] Na Cozinha, exibir tempo decorrido de cada pedido (ex: `há 8 min`) com alerta visual após 15 min e layout responsivo em colunas para tablet/monitor.
- [x] Substituir botão "Limpar vendas" por fluxo de **Encerrar Turno** com modal de confirmação e resumo por forma de pagamento.
- **Critério de aceite:** Validado em viewport mobile (390px) e tablet/desktop (1024px).

## 5. Checklist Obrigatório Antes de Encerrar a Sessão
1. Verificar no navegador (DevTools Console sem erros e sem warnings críticos).
2. Rodar `npm test` para garantir zero regressões no projeto.
3. Marcar apenas os itens concluídos neste `antigravity.md`.
4. Atualizar a seção **Log de Handoff** em `rag.md`.