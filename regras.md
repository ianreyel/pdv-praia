# REGRAS INVIOLÁVEIS DO PROJETO (LEITURA OBRIGATÓRIA)

> **ATENÇÃO (Antigravity / Codex):** Este arquivo é SOMENTE LEITURA para agentes.
> Nenhuma tarefa pode ser considerada concluída se violar qualquer regra abaixo.

## 1. Testes Unitários e de Regressão (Obrigatório)
1. **Pasta padrão:** Todos os testes devem ser salvos em `/tests`:
   - `/tests/unit/` -> testes unitários (cálculos, validações, regras de negócio).
   - `/tests/regression/` -> testes de regressão (um teste novo para cada bug corrigido).
   - `/tests/security/` -> testes de permissões/papéis (RBAC) e bloqueios de acesso.
2. **Regra do Bug Corrigido:** Ao corrigir qualquer bug, É OBRIGATÓRIO criar um teste de regressão que reproduza o cenário do bug antes/depois da correção.
3. **Execução Completa (Zero Quebras):** A cada nova funcionalidade ou correção, SEMPRE rodar toda a suíte anterior (`npm test`) para garantir que nada quebrou em outras partes do sistema.
4. **Proibição de Burlar Testes:** NUNCA apagar, comentar, pular (`skip`) ou enfraquecer testes antigos para fazer `npm test` passar. Se um teste antigo quebrou por mudança intencional de regra de negócio, pausar e pedir aprovação explícita do usuário.

## 2. Segurança e Controle de Acesso (RBAC)
1. **Papéis Estritos:** Respeitar os 4 papéis (`admin`, `caixa`, `atendente`, `cozinha`). Validação visual no front-end NUNCA substitui validação no backend/RLS do Supabase.
2. **RLS Restritivo:** PROIBIDO criar políticas permissivas (`using (true)` / `with check (true)`) para tabelas de escrita ou dados sensíveis.
3. **Zero Segredos no Cliente:** NUNCA colocar `SUPABASE_SERVICE_ROLE_KEY`, senhas reais ou tokens privados em `public/`, no front-end ou em commits no GitHub.
4. **Sem Senhas em Texto Puro:** Autenticação deve usar hash seguro / Supabase Auth. PROIBIDO comparar senhas em texto claro no navegador.
5. **Preços e Totais no Servidor:** NUNCA confiar em preço, total ou estoque calculados pelo navegador; sempre recalcular no servidor/RPC do banco.

## 3. Confiabilidade e Integridade Financeira (Operação 4G)
1. **Atomicidade:** Operações críticas (criar pedido com baixa de estoque, fechar mesa/conta) devem ser atômicas (transação/RPC), sem deixar mesa ocupada sem pedido ou venda sem baixa.
2. **Idempotência:** Envios de pedido e fechamentos de conta devem proteger contra duplo clique e oscilação de 4G (`idempotency_key`).
3. **Histórico Imutável:** PROIBIDO executar `DELETE` físico em vendas (`pdv_sales`) ou pedidos já fechados. Cancelamentos exigem status `'canceled'`, autor e motivo registrados em auditoria.

## 4. Fluxo de Trabalho e Limites dos Agentes
1. **Leitura Prévia:** Antes de alterar qualquer código, ler `regras.md`, `rag.md` e `ux.md`.
2. **Escopo Controlado:** Executar apenas a tarefa solicitada sem refatorar arquivos não relacionados.
3. **Proteção de Produção:** NUNCA fazer push direto na branch `main` sem os testes passando (`npm test` 100% verde).
4. **Registro de Handoff:** Ao concluir uma tarefa, atualizar o `rag.md` informando: arquivos alterados, testes criados/executados e o resultado real do `npm test`.