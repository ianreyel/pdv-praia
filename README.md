# PDV Praia — Sistema Mobile de Pedidos, Cozinha e Caixa

Sistema web mobile (PWA) simples e leve para quiosque de praia, seguindo o layout do rascunho base:
- **Login** (`atendente`, `cozinha`, `caixa` — senha padrão inicial `123`)
- **Painel de comandas** (Mesas 1–4 com status `Livre` / `Ocupado`)
- **Cardápio** por categorias (`Bebidas`, `Peixes`, `Pratos`, `Drinks`)
- **Resumo do pedido** com ajuste rápido de quantidade, observação e valor total
- **Cozinha** em tempo real (cards `Aguardando` e `Em preparo` destacados em azul, com alerta sonoro opcional)
- **Fechamento de conta e Caixa do dia** (`Pix`, `Dinheiro` com calculadora de troco, `Cartão`)
- **Gestão rápida** de produtos, preços, estoque do peixe do dia, mesas e senhas

## 1. Rodar localmente agora

Com o Node.js instalado (v18+):

```bash
npm start
```

Abra no navegador: `http://localhost:3000` (ou use o IP do computador na rede Wi-Fi para testar pelo celular).

Para rodar os testes automatizados:

```bash
npm test
```

## 2. Colocar na nuvem para funcionar no 4G (Grátis e 24h)

Como o Wi-Fi nem sempre chega até as mesas na beira-mar, há duas formas simples de deixar online no 4G:

### Opção A (Recomendada — não hiberna): Vercel/Netlify + Supabase
1. Crie um projeto gratuito no [Supabase](https://supabase.com/).
2. No **SQL Editor** do Supabase, cole e execute o arquivo [`supabase/schema.sql`](supabase/schema.sql).
3. Em **Project Settings → API**, copie a `Project URL` e a chave `anon public`.
4. Preencha esses dois valores em [`public/config.js`](public/config.js).
5. Publique a pasta `public/` gratuitamente na **Netlify**, **Vercel** ou **Cloudflare Pages**.
6. No celular do atendente e no tablet/celular da cozinha, abra o link e toque em **"Adicionar à tela inicial"** para usar como aplicativo!

### Opção B: Servidor Node único (Railway / Render / Fly.io)
1. Deixe `public/config.js` com `SUPABASE_URL` e `SUPABASE_ANON_KEY` vazios.
2. Suba o repositório inteiro e configure o comando de inicialização como `npm start`.
3. O sistema servirá o app e sincronizará em tempo real via Server-Sent Events (`/api/events`).
