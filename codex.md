# PROMPT E PLANO DE EXECUÇÃO — CODEX (Backend, Dados, Segurança e Testes)

## 1. Seu Papel no Projeto
Você é o engenheiro de **Backend, Banco de Dados (Supabase), Segurança e Testes** do projeto `pdv-praia`.
Antes de qualquer ação, leia obrigatoriamente:
1. `regras.md` (normas invioláveis — não editar)
2. `seguranca.md` (checklist de vulnerabilidades — não editar)
3. `rag.md` (estado atual e último handoff)

## 2. Arquivos sob sua Responsabilidade
- **PODE editar:** `/supabase/**`, `/server.js`, `/public/js/store.js`, `/public/js/utils.js`, `/tests/**`, `/package.json`, `rag.md` (handoff) e `codex.md` (apenas marcar checkboxes concluídos).
- **NÃO editar:** `/public/css/**`, `/public/index.html`, `/public/js/app.js` (responsabilidade exclusiva do Antigravity — se precisar de ajuste de tela, registre em `rag.md`).

## 3. Requisitos Adicionados pelo Dono do Projeto

### Onda 1 — Filtro de Cozinha, Pedidos Prontos e Pesquisa
- [x] **R1 (Apenas pratos na cozinha):** Adicionar coluna `goes_to_kitchen boolean not null default false` em `pdv_products` (seed `true` para categoria `pratos`). Na RPC `create_order`, gravar `goes_to_kitchen` em cada item do snapshot e `has_kitchen_items boolean` no pedido. Se nenhum item for de cozinha, salvar `kitchen_status = 'not_required'`.
- [x] **R2 (Fluxo de entrega dos prontos):** Atualizar `update_kitchen_status` para permitir que `atendente`, `caixa` e `admin` avancem um pedido de `'ready'` para `'delivered'` (mantendo `pending -> preparing -> ready` exclusivo de `cozinha` e `admin`). Garantir evento Realtime imediato ao virar `'ready'`.
- [x] **R3 (Função de pesquisa em memória):** Criar em `public/js/utils.js` função pura `filterProducts(products, { query, category })` que ignore acentos e maiúsculas/minúsculas, filtre por nome/categoria e suporte busca global ou por categoria. Criar testes unitários e de sanitização em `/tests/unit/search.test.js`.

### Onda 2 — Clientes de Balcão, Pagamento Misto e Relatório Admin
- [x] **R4 (Cadastro de clientes / Balcão):** Criar tabela `pdv_customers (id, name not null, phone nullable, active bool, created_at)` com RLS (leitura/criação para `atendente`, `caixa`, `admin`; `cozinha` sem acesso a telefone). Permitir `table_id` nullable + `customer_id` FK em `pdv_orders` e `pdv_sales` com constraint `CHECK (table_id IS NOT NULL OR customer_id IS NOT NULL)`. Adaptar `create_order` e `close_table` (ou criar `close_account`) para operar tanto por mesa quanto por cliente de balcão.
- [x] **R5 (Pagamentos mistos validados no servidor):** Criar tabela `pdv_sale_payments (id, sale_id FK, method ('pix'|'dinheiro'|'cartao'), amount_paid numeric, amount_applied numeric, change_amount numeric)` (e/ou snapshot `payments jsonb` em `pdv_sales`). Na RPC de fechamento, aceitar lista de pagamentos, validar `sum(amount_paid) >= total`, bloquear se faltar valor, impedir excesso em `pix`/`cartao`, calcular troco apenas no `dinheiro` e só liberar mesa/cliente quando 100% quitado. Criar testes em `/tests/unit/` e `/tests/security/` cobrindo pagamento parcial bloqueado, pagamento misto exato e troco.
- [x] **R6 (Relatório financeiro do Admin):** Criar RPC `get_admin_sales_report(p_start_date, p_end_date, p_product_id, p_payment_method, p_category)` restrita a `role = 'admin'` (testar `403` para `atendente`, `cozinha` e `caixa`). Retornar total faturado líquido no período, totais quebrados por forma de pagamento (respeitando cada parcela de pagamentos mistos via `amount_applied`), ranking/quantidade por produto e lista de vendas filtradas.
### Onda 3 — Remoção Unitária na Comanda e Fila FIFO da Cozinha
- [x] **R7 (Remover 1 unidade por clique via RPC atômica):** Criar migration com a função RPC `remove_order_item_unit(p_order_id text, p_product_id text, p_idempotency_key uuid, p_reason text default '')`:
  - **RBAC:** Permitir apenas `admin`, `caixa` e `atendente` (bloquear `cozinha` com erro de permissão).
  - **Validações:** Travar o pedido (`FOR UPDATE`), exigir `bill_status = 'open'` (nunca alterar pedido fechado/pago) e validar `idempotency_key` para evitar remoção dupla no 4G.
  - **Lógica de decremento:** Reduzir `qty` em exatamente `1` unidade no item escolhido (ex: `10 -> 9`). Se `qty` chegar a `0`, remover apenas aquele item do array `items`.
  - **Recálculo e efeitos colaterais no servidor:**
    1. Recalcular `total` do pedido no PostgreSQL.
    2. Se o produto tiver controle de estoque (`stock IS NOT NULL`), devolver `+1` unidade com lock (`FOR UPDATE`) e reativar `available = true`.
    3. Se o item removido for de cozinha (`goes_to_kitchen = true`), recalcular `has_kitchen_items`; se não sobrar nenhum item de cozinha no pedido, marcar `kitchen_status = 'not_required'` (ou `'canceled'` se o pedido zerou) para atualizar o painel da Cozinha via Realtime.
    4. Se `items` ficar vazio, marcar o pedido como `bill_status = 'canceled'` e `kitchen_status = 'canceled'` (proibido `DELETE` físico). Se a mesa não tiver mais pedidos abertos, liberar status para `'free'`.
    5. Registrar a operação em `pdv_audit_logs` (`actor_id`, `order_id`, `product_id`, `qty_before`, `qty_after`).
  - Expor o método `removeOrderItemUnit({ orderId, productId, idempotencyKey, reason })` em `public/js/store.js` e documentar no `rag.md`.
- [x] **R8 (Garantia de ordem de chegada FIFO na Cozinha):**
  - Garantir ordenação determinística `created_at ASC, id ASC` (mais antigos primeiro) na busca de pedidos da cozinha em `public/js/store.js` e criar função pura `sortKitchenOrdersFIFO(orders)` em `public/js/utils.js`.
  - Garantir que o Realtime notifique a Cozinha imediatamente quando um novo pedido com `has_kitchen_items = true` for inserido (`INSERT`) ou quando um item de cozinha for removido (`UPDATE`).
- [x] **R9 (Testes unitários, regressão e segurança):**
  - `/tests/unit/kitchen-fifo.test.js`: validar que `sortKitchenOrdersFIFO` mantém sempre o pedido mais antigo no topo, mesmo recebendo atualizações fora de ordem.
  - `/tests/unit/remove-item.test.js` e `/tests/security/remove-item-rbac.test.js`: validar decremento `10 -> 9`, cancelamento lógico ao remover última unidade, bloqueio de remoção em conta fechada, bloqueio para `role = 'cozinha'` e proteção contra duplo clique (`idempotency_key`).
### Onda 4 — Cancelamento de Pratos, Registro de Desperdício e Revisão Admin
- [x] **R10 (Tabela de Cancelamentos e Desperdícios):** Criar migration com a tabela `pdv_cancellations`:
  - Colunas: `id (text PK)`, `idempotency_key (uuid unique)`, `order_id (text FK -> pdv_orders)`, `table_id (text nullable)`, `table_name (text)`, `customer_id (text nullable)`, `customer_name (text nullable)`, `product_id (text)`, `product_name (text)`, `category (text)`, `quantity (int check > 0)`, `unit_price (numeric(10,2))`, `total_lost (numeric(10,2))`, `origin_stage (text check in ('pending','preparing','ready','delivered'))`, `classification (text check in ('cancelamento','desperdicio'))`, `stock_restored (boolean not null default false)`, `reason (text not null check (length(trim(reason)) >= 3))`, `canceled_by (uuid -> auth.users)`, `canceled_by_name (text)`, `canceled_by_role (text)`, `created_at (timestamptz not null default now())`.
  - **RLS:** Leitura permitida apenas para `admin` (e opcionalmente `caixa` somente leitura do turno atual); inserção exclusiva via RPC `SECURITY DEFINER`; `UPDATE` e `DELETE` **proibidos para todos os papéis** (tabela append-only de auditoria).
- [x] **R11 (RPC Atômica `cancel_dish_item`):** Criar função RPC `cancel_dish_item(p_order_id text, p_product_id text, p_quantity int default 1, p_reason text, p_force_waste boolean default false, p_idempotency_key uuid)`:
  - **RBAC:** Permitida para `cozinha`, `atendente`, `caixa` e `admin` (todos autenticados com papel ativo).
  - **Validações:**
    1. Rejeitar se `trim(p_reason)` tiver menos de 3 caracteres (justificativa obrigatória).
    2. Travar o pedido (`FOR UPDATE`), exigir `bill_status = 'open'` (nunca alterar conta já fechada/paga) e validar `idempotency_key` contra duplo clique.
    3. Validar que o produto existe no pedido e `p_quantity` está entre `1` e `item.qty`.
  - **Classificação automática de desperdício:**
    - Se `kitchen_status` do pedido for `'preparing'`, `'ready'` ou `'delivered'` (ou `p_force_waste = true`) -> gravar `classification = 'desperdicio'` e `stock_restored = false` (não devolve estoque).
    - Se `kitchen_status = 'pending'` e `p_force_waste = false` -> gravar `classification = 'cancelamento'` e devolver `+p_quantity` ao estoque caso `pdv_products.stock IS NOT NULL` (`stock_restored = true`).
  - **Sincronização automática na Comanda e Cozinha (mesma transação):**
    1. Decrementar `p_quantity` do item em `pdv_orders.items` (remover o item do array se `qty` chegar a `0`) e recalcular `pdv_orders.total` no servidor.
    2. Recalcular `has_kitchen_items`. Se não restar nenhum item de cozinha, atualizar `kitchen_status` para `'not_required'` (se ainda houver bebidas/outros itens) ou `'canceled'` (se o pedido zerou).
    3. Se o pedido ficar sem itens, marcar `bill_status = 'canceled'` e `kitchen_status = 'canceled'` (proibido `DELETE` físico). Se a mesa não tiver mais nenhum pedido aberto, liberar a mesa para `status = 'free'`.
    4. Inserir registro em `pdv_cancellations` (`total_lost = unit_price * p_quantity`) e em `pdv_audit_logs`.
  - Expor `cancelDishItem(...)` em `public/js/store.js`.
- [x] **R12 (RPC de Revisão Admin + Testes):**
  - Criar RPC `get_cancellations_report(p_start_date date, p_end_date date, p_classification text default 'all', p_product_id text default null)` restrita exclusivamente a `role = 'admin'`. Retornar: total em R$ e quantidade de `desperdicio`, total em R$ e quantidade de `cancelamento`, ranking de pratos mais cancelados/desperdiçados e lista detalhada (horário, mesa/balcão, prato, qtd, estágio de origem, justificativa e quem cancelou).
  - Criar testes em `/tests/unit/cancellations.test.js` e `/tests/security/cancellations-rbac.test.js` cobrindo: justificativa vazia bloqueada, prato `pending` devolvendo estoque como `cancelamento`, prato `ready` gerando `desperdicio` sem devolver estoque, atualização automática da comanda/mesa, idempotência e bloqueio `403` para não-admin no relatório.

## 4. Plano de Execução em Fases (Executar 1 Fase por Vez)

### Fase C1 — Infraestrutura de Testes e Base Segura
- [x] Atualizar `package.json` para rodar toda a pasta `/tests` (`node --test tests`).
- [x] Estruturar subpastas `/tests/unit`, `/tests/regression` e `/tests/security`.
- [x] Garantir que todos os testes atuais (`tests/server.test.js`) continuem 100% verdes.
- **Critério de aceite:** `npm test` rodando todas as subpastas sem falhas.

### Fase C2 — Autenticação Real e RBAC (Supabase)
- [x] Criar `/supabase/migrations/001_auth_rbac_rls.sql` com tabela `profiles` vinculada a `auth.users` e os 4 papéis (`admin`, `caixa`, `atendente`, `cozinha`).
- [x] Criar função `get_my_role()` e políticas RLS restritivas (remover qualquer `using (true)`).
- [x] Remover tabela legada de senhas em texto puro (`pdv_users`).
- **Critério de aceite:** Script SQL idempotente e validado contra matriz RBAC.

### Fase C3 — Operações Atômicas e Integridade Financeira (RPC)
- [x] Criar `/supabase/migrations/002_rpc_atomic_ops.sql` com:
  - `create_order` (recalcula preço no banco, trava estoque com `FOR UPDATE`, exige `idempotency_key`, ocupa mesa).
  - `update_kitchen_status` (valida papel `cozinha`/`admin` e transições válidas).
  - `close_table` (soma pedidos abertos no servidor, grava `pdv_sales` com `closed_by`, fecha pedidos e libera mesa).
  - `close_shift` (substitui `clearSales` sem deletar vendas físicas).
- [x] Criar tabela `pdv_audit_logs` para registrar fechamentos, cancelamentos e alterações de preço/papel.
- **Critério de aceite:** Nenhuma operação financeira ou de estoque depende de múltiplas chamadas soltas do navegador.

### Fase C4 — Driver Supabase Seguro + Realtime (`store.js`)
- [x] Refatorar `public/js/store.js` para autenticar via JWT do Supabase Auth (sem comparar senha no front).
- [x] Chamar exclusivamente as RPCs para escrita crítica.
- [x] Substituir polling de 3s por Supabase Realtime com detecção de queda/reconexão no 4G.
- **Critério de aceite:** Contratos de métodos do `window.PDVStore` documentados no `rag.md` para o Antigravity consumir.

### Fase C5 — Blindagem e Suíte de Regressão/Segurança
- [x] Criar testes em `/tests/security/` cobrindo todos os itens de `seguranca.md` (RBAC, SQLi/injeção, XSS em sanitização, manipulação de preço/total, idempotência).
- [x] Criar testes em `/tests/regression/` para bugs encontrados durante o desenvolvimento.
- **Critério de aceite:** `npm test` 100% verde + resumo de cobertura no `rag.md`.

## 5. Checklist Obrigatório Antes de Encerrar a Sessão
1. Rodar `npm test` e confirmar 100% de aprovação.
2. Marcar apenas os itens realmente concluídos neste `codex.md`.
3. Atualizar a seção **Log de Handoff** em `rag.md` explicando o que mudou e o que o Antigravity já pode integrar.


