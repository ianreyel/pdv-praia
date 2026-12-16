# PDV Praia

Sistema de ponto de venda para atendimento em mesas e no balcão. A equipe registra pedidos, acompanha a fila da cozinha, confirma entregas e fecha contas com Pix, cartão, dinheiro ou pagamentos mistos. O administrador acompanha vendas, cancelamentos e desperdícios.

> **Antes do primeiro acesso**, configure [public/config.js](public/config.js) na sua cópia. O arquivo do repositório aponta para um projeto hospedado. Substitua os dois valores pelos do seu ambiente antes de fazer login ou registrar pedidos.

## Escolha como instalar

| Objetivo | Ambiente |
| --- | --- |
| Testar o fluxo completo com quatro perfis e dados de exemplo | [Supabase local com Docker](#supabase-local-com-docker) |
| Usar o sistema com sua equipe em vários aparelhos | [Supabase hospedado](#supabase-hospedado) |
| Conhecer a interface sem instalar Docker | [Demonstração com Node](#demonstração-com-node) |

## Preparar o projeto

Instale [Git](https://git-scm.com/downloads) e [Node.js](https://nodejs.org/) com npm. Recomendamos Node.js 26, versão usada nos testes. A [CLI do Supabase](https://supabase.com/docs/guides/local-development/cli/getting-started) exige Node.js 20 ou superior para executar via `npx`.

```sh
git clone https://github.com/ianreyel/pdv-praia.git
cd pdv-praia
npm install --no-package-lock
npm test
```

Execute os comandos na raiz, ao lado de [package.json](package.json). Os testes de banco rodam em memória com PGlite e dispensam uma conta Supabase. Verifique se o resumo indica zero falhas. Depois, siga **uma** das opções abaixo.

## Supabase local com Docker

### 1. Inicie o banco e os serviços

Abra o [Docker Desktop](https://docs.docker.com/get-started/get-docker/) e aguarde o mecanismo iniciar. O projeto já inclui [supabase/config.toml](supabase/config.toml).

```sh
npx supabase@3 start
npx supabase@3 status
```

Na primeira inicialização, o Supabase baixa as imagens, aplica as [nove migrações](supabase/migrations) e carrega [supabase/seed.sql](supabase/seed.sql). O ambiente de teste inclui quatro mesas, 15 produtos e quatro usuários confirmados.

### 2. Conecte a interface

Em [public/config.js](public/config.js), use a URL da API e a chave **Publishable** exibidas por `status`. A porta padrão da API é 54321. A porta 54322 é do PostgreSQL.

```js
window.APP_CONFIG = {
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_ANON_KEY: 'COLE_A_CHAVE_PUBLICAVEL_LOCAL'
};
```

O campo `SUPABASE_ANON_KEY` aceita a chave publicável. **Nunca coloque senha do banco, chave secreta ou `service_role` em `public/`.** Consulte a [documentação de chaves do Supabase](https://supabase.com/docs/guides/getting-started/api-keys).

```sh
npm start
```

Abra [localhost:3000](http://localhost:3000) no mesmo computador. A interface carrega o SDK do Supabase pelo jsDelivr e precisa de acesso à internet para o primeiro carregamento.

### 3. Teste um pedido

Use o e-mail completo. A senha das quatro contas é `PraiaLocal!26`, exclusiva para o banco local descartável.

| Perfil | E-mail | O que verificar |
| --- | --- | --- |
| Atendente | `atendente@pdvpraia.local` | Abra a Mesa 1 e envie um item da categoria Pratos. |
| Cozinha | `cozinha@pdvpraia.local` | Localize o pedido, inicie o preparo e marque como pronto. |
| Atendente | `atendente@pdvpraia.local` | Confirme a entrega na aba Prontos. |
| Caixa | `caixa@pdvpraia.local` | Quite a conta e confira se a mesa voltou a ficar livre. |
| Admin | `admin@pdvpraia.local` | Confira a venda em Gestão e consulte os relatórios. |

Para alternar perfis, saia da conta ou use janelas de navegador com sessões separadas. Para encerrar, use `Ctrl+C` no terminal do servidor e `npx supabase@3 stop` para parar o Supabase.

> **Recuperar os dados de exemplo** — Com o Docker e o Supabase local ativos, `npx supabase@3 db reset` apaga os dados do banco local e recria as tabelas e contas do seed. Use apenas em uma base descartável.

## Supabase hospedado

### 1. Prepare uma base nova

Crie um projeto próprio no [painel do Supabase](https://supabase.com/dashboard). Use uma base vazia. A primeira migração remove a antiga tabela `pdv_users` e substitui políticas de acesso das tabelas do PDV. Se já houver dados, faça backup e revise as migrações antes de prosseguir.

Substitua `SEU_PROJECT_REF` pelo identificador do projeto e confira o destino na [prévia das migrações](https://supabase.com/docs/reference/cli/supabase-db-push).

```sh
npx supabase@3 login
npx supabase@3 link SEU_PROJECT_REF
npx supabase@3 db push --remote --dry-run
```

Se o projeto e a lista de migrações estiverem corretos, aplique as mudanças.

```sh
npx supabase@3 db push --remote
```

As migrações criam as tabelas, as regras de acesso por perfil, as funções do banco e os avisos em tempo real. O arquivo [schema.sql](supabase/schema.sql) contém apenas dados opcionais de demonstração. Reserve `seed.sql` para o Docker local.

### 2. Crie o primeiro administrador

1. No painel do seu projeto, abra **Authentication → Users** e crie uma conta com e-mail confirmado e senha individual.
2. Copie o UUID dessa conta.
3. No **SQL Editor** do mesmo projeto, substitua o UUID no comando abaixo e execute uma vez.

```sql
insert into public.profiles (id, login, name, role, active)
values ('UUID_DA_CONTA', 'admin', 'Administrador', 'admin', true);
```

Repita para cada integrante com o UUID correspondente, um `login` único, o nome da pessoa e o papel `atendente`, `cozinha`, `caixa` ou `admin`. A tela de acesso usa o e-mail da conta Auth. Cada conta precisa de um perfil ativo com o mesmo UUID.

### 3. Configure e publique

Edite [public/config.js](public/config.js) com os valores públicos do seu projeto.

```js
window.APP_CONFIG = {
  SUPABASE_URL: 'https://SEU_PROJECT_REF.supabase.co',
  SUPABASE_ANON_KEY: 'COLE_A_CHAVE_PUBLICAVEL_DO_PROJETO'
};
```

Execute `npm start`, abra [localhost:3000](http://localhost:3000) e entre como administrador. Em **Gestão**, cadastre as mesas e os produtos. Confira quais itens devem ir para a cozinha.

Para disponibilizar o sistema à equipe, publique **somente a pasta `public/`** em uma hospedagem estática com HTTPS. A interface não exige compilação. No celular, abra a URL publicada e use a opção do navegador para adicionar o app à tela inicial. Faça um pedido de teste em dois aparelhos e confira a atualização da cozinha.

## Demonstração com Node

Para explorar a interface no computador sem Supabase, deixe os dois campos de [public/config.js](public/config.js) vazios.

```js
window.APP_CONFIG = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: ''
};
```

Execute `npm start` em modo de desenvolvimento e abra [localhost:3000](http://localhost:3000). Em uma instalação nova, entre com `admin`, `atendente`, `cozinha` ou `caixa` e senha `123`. O servidor cria `data/db.json` no primeiro uso. Os dados persistem nesse computador.

Use esse modo apenas para demonstração em uma rede privada. Para testar as permissões do banco, pagamentos mistos, cancelamentos e relatórios completos, escolha o Supabase. Com `NODE_ENV=production`, o servidor Node entrega somente os arquivos estáticos.

## Solução de problemas

| Sintoma | O que conferir |
| --- | --- |
| A tela pede login curto em vez de e-mail | Confira se os dois valores de `public/config.js` foram preenchidos. Recarregue a página após salvar. |
| As contas de teste não entram | Confira se a URL e a chave pertencem ao mesmo Supabase local. Use o e-mail completo e verifique se o seed foi carregado. |
| O login hospedado falha | Verifique a confirmação do e-mail e o vínculo entre o UUID de Auth e o perfil ativo em `public.profiles`. |
| A conexão fica em Reconectando | Confira `npx supabase@3 status` no ambiente local e o acesso a HTTP e WebSocket. Em outro aparelho, `127.0.0.1` aponta para o próprio aparelho. |
| A porta 3000 já está em uso | Defina `PORT` antes de iniciar o servidor. No PowerShell, execute `$env:PORT = 3001` e depois `npm start`. |
