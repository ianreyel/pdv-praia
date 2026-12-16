# SEGURANÇA — CHECKLIST E NORMAS DE VERIFICAÇÃO (PDV Praia)

> Referência obrigatória para Codex (backend/SQL/testes) e Antigravity (frontend/DOM).
> Cada vulnerabilidade abaixo deve ter mitigação no código e teste correspondente em `/tests/security/`.

## 1. Injeção (SQL Injection & PostgREST Filter Injection)
- **SQL (Supabase / RPC):** NUNCA concatenar entrada do usuário em queries dinâmicas (`EXECUTE '...' || var`). Usar sempre parâmetros tipados nas funções PL/pgSQL.
- **Filtros REST:** Se usar parâmetros em URL/PostgREST, validar formato/tipo antes e usar SDK oficial (`@supabase/supabase-js`) com métodos parametrizados em vez de montar query strings manuais.

## 2. XSS (Cross-Site Scripting)
- **DOM Seguro:** Todo dado vindo do banco ou digitado pelo usuário (observação do pedido, nome de mesa, nome de produto, nome de usuário) deve ser sanitizado/escapado antes de ir para `innerHTML`, ou inserido via `textContent`.
- **Headers (Vercel):** Configurar `vercel.json` com `Content-Security-Policy` (CSP), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` e `Referrer-Policy: strict-origin-when-cross-origin`.

## 3. Controle de Acesso Quebrado (Broken Access Control / IDOR / RBAC)
- **Autoridade no Banco:** Nunca confiar no `role` salvo em `localStorage`. Toda escrita e leitura sensível é validada pelo JWT + RLS + RPC no Supabase.
- **Escalação de Privilégio:** Um usuário comum (`atendente`, `cozinha`, `caixa`) não pode alterar o próprio `role` na tabela `profiles` (bloquear `UPDATE` na coluna `role` via RLS/trigger para não-admins).

## 4. Autenticação e Gestão de Sessão
- **Senhas:** Armazenamento exclusivo via hash do Supabase Auth (`bcrypt`/`argon2`). Senha mínima forte para contas reais (abolir `123` em produção).
- **Brute Force:** Manter rate limit do Supabase Auth ativo e nunca expor se o usuário existe ou não na mensagem de erro.
- **Logout Real:** Encerrar sessão via `supabase.auth.signOut()` e limpar estado em memória/cache local.

## 5. Integridade de Negócio e Financeira (Business Logic Flaws)
- **Manipulação de Preço/Quantidade:** Rejeitar quantidades `<= 0`, valores negativos ou `NaN`. Preço unitário e total vêm exclusivamente da tabela `pdv_products` no servidor.
- **Race Condition (Concorrência):** Estoque de itens limitados (ex: peixe do dia) deve usar lock transacional (`FOR UPDATE`) para evitar venda duplicada simultânea.
- **Idempotência:** Pedidos e fechamentos exigem `idempotency_key` única para bloquear duplicação por reenvio ou clique duplo.

## 6. Proteção de Segredos e Dados Sensíveis
- **Chaves:** `SUPABASE_SERVICE_ROLE_KEY` jamais pode aparecer em `public/`, no histórico do Git ou em logs.
- **Logs e Erros:** Nunca retornar stack trace, estrutura interna de tabela ou detalhes de SQL para o usuário final.
- **XXE / Uploads (se implementado no futuro):** Caso o sistema passe a importar XML/CSV/imagens, desabilitar entidades externas XML (XXE) e validar tipo MIME e tamanho no servidor.