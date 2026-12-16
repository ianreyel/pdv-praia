# UX & UI — Diretrizes de Design e Resiliência (PDV Praia)

## 1. Tokens Visuais (Manter Consistência com `styles.css`)
- **Superfície Principal:** Creme `#fcfbf0` (`--cream`)
- **Primária (Botões / Mesas):** Azul Oceano `#4a77b5` (`--ocean`) | Hover/Active: `#38619b` (`--ocean-dark`)
- **Destaque / Bordas:** Azul Marinho `#1e3a5f` (`--navy`) | Azul Claro: `#a6c0e0` (`--ocean-light`)
- **Status Livre:** Verde `#6ca338` (`--green`)
- **Status Ocupado / Alerta Cozinha:** Laranja `#c14b16` (`--orange`)
- **Erro / Ação Destrutiva:** Vermelho `#b83227` (`--danger`)
- **Shell:** Mobile-first (`max-width: 460px` centralizado no desktop; 100% da largura no mobile). Exceção: a tela `/cozinha` pode expandir para multi-colunas em tablets/monitores (`>= 768px`) para facilitar leitura à distância.
- **Proibido `alert()` / `confirm()` / `prompt()` nativos:** Toda confirmação ou aviso ao usuário deve usar um componente de modal/pop-up próprio da aplicação (botões grandes `Sim` / `Não` ou `Confirmar` / `Cancelar`), seguindo os tokens de `ux.md` e escapando qualquer texto dinâmico contra XSS.

## 2. Navegação e Telas por Papel
A barra inferior (`bottom-nav`) só renderiza abas permitidas ao papel autenticado:
- **`atendente`:** `Mesas` | `Cozinha` (somente leitura)
- **`cozinha`:** `Cozinha` (tela inicial padrão, foco total, alerta sonoro opcional)
- **`caixa`:** `Mesas` | `Cozinha` (leitura) | `Caixa` (fechamento de contas + resumo do turno)
- **`admin`:** `Mesas` | `Cozinha` | `Caixa` | `Gestão` (Produtos & Peixes, Mesas, Equipe/Papéis)

## 3. Fluxos Críticos e Melhorias de Segurança na UI
- **Login (`/login`):**
  - Manter o card central arredondado (`border-radius: 36px`) entre as ondas SVG de topo e rodapé.
  - **Segurança:** Remover os chips de "login rápido" (`data-quick-login`) e dicas de senha padrão da versão de produção (mostrar apenas se `NODE_ENV === 'development'` ou flag explícita de demo).
  - Exibir erro genérico "Usuário ou senha inválidos" sem revelar se o login existe.
- **Envio de Pedido (`summary`) e Fechamento de Conta (`checkout`):**
  - Ao tocar em **Finalizar pedido** ou **Confirmar pagamento**, desabilitar imediatamente o botão, exibir spinner (`Enviando...`) e enviar a mesma `idempotency_key` em caso de nova tentativa — só gerar nova chave após sucesso ou alteração no carrinho.
  - Se houver erro de rede no 4G, **não limpar o carrinho**; mostrar banner com botão **Tentar novamente**.
- **Indicador de Conexão (Confiabilidade 4G):**
  - Badge discreto no topo: `● Online` (Realtime conectado) ou `● Reconectando...` (amarelo/laranja quando o 4G oscilar, bloqueando ações críticas até restabelecer).
- **Cozinha (KDS):**
  - Manter cards destacados com status claros (`Aguardando` -> `Em preparo` -> `Pronto`) e tempo decorrido desde a criação do pedido (`ha 6 min`) com alerta visual se passar de 15 min.
- **Gestão (`admin`) e Caixa:**
  - Trocar botão "Limpar vendas" por **"Encerrar turno / Fechar caixa do dia"** com modal de confirmação explícita e resumo de totais (Pix, Dinheiro, Cartão).
  - Qualquer cancelamento de pedido exige confirmação + motivo obrigatório (salvo em auditoria).

## 4. Regras de Ergonomia (Uso na Praia / Sol Forte)
- Alto contraste em textos e bordas (`1.5px solid var(--navy)`) para leitura sob luz solar direta.
- Áreas de toque mínimas de `48px` de altura em todos os botões primários e controles `+` / `-`.
