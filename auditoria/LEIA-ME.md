# Auditoria do Painel PES 2.0

Um agente que abre o painel de verdade num navegador, lê o que cada página mostra e confere se os números batem: entre páginas, com um recálculo feito do zero a partir dos arquivos do n8n e com o prazo de atualização de cada workflow. Roda sozinho todo dia às 9h10 no GitHub Actions, grava o resultado em `auditoria.js` e mostra tudo em `auditoria.html`. Quando algo falha, abre uma issue no repositório (o GitHub avisa por e-mail); quando volta a bater, fecha a issue sozinho.

Por que regras fixas e não um LLM conferindo os números: comparar números é trabalho de código, que acerta sempre ou falha de forma visível. A IA entra só no fim (opcional) para escrever a leitura das falhas em português, usando os números que o código já conferiu.

## Arquivos

| Arquivo no repositório | O que é |
|---|---|
| `auditoria/auditar.js` | O agente. Todas as regras estão nele, na função `regras()` |
| `auditoria/package.json` | Dependência (Playwright) |
| `auditoria/.gitignore` | Ignora `node_modules` e o `resumo.md` |
| `auditoria/correcoes/atividades-criterio-gibs.diff` | Correção sugerida para o 61% × 64% (abaixo) |
| `.github/workflows/auditoria.yml` | Agendamento diário, publicação e issue de alerta |
| `auditoria.html` (raiz) | O painel da auditoria: `programaeducacional.github.io/dashboard-2.0/auditoria.html` |
| `auditoria.js` (raiz) | Gerado pelo agente. Não edite à mão |

## Instalação (uma vez)

1. Copie os arquivos para o repositório `programaeducacional/dashboard-2.0`, respeitando as pastas acima (a pasta `.github/workflows` começa com ponto).
2. Opcional, para a leitura da IA: em **Settings › Secrets and variables › Actions › New repository secret**, crie `ANTHROPIC_API_KEY` com a mesma chave usada no n8n. Sem ela, tudo funciona, só sem o parágrafo da IA.
3. Em **Settings › Actions › General › Workflow permissions**, marque **Read and write permissions**.
4. Aba **Actions › Auditoria do painel › Run workflow** para a primeira execução. Leva uns 3 minutos.
5. Abra `auditoria.html`. Vale colocar um link para ela no HUB ou no menu do painel.

## O que é verificado (38 verificações hoje)

**Atualização.** Cada arquivo foi gerado nas últimas 26 h pelo seu workflow? `pesquisas_internas.js` (atualiza por resposta) e `indicadores.js` (editado à mão) não têm prazo. Também avisa se Atividades caiu na reserva em vez da API.

**Entre páginas.** O mesmo indicador em páginas diferentes:

- Participação nos gratuitos e nos pagos: Atividades (filtro Modelo) × Indicadores
- NPS dos cursos: Atividades × Indicadores × Qualidade × Público
- Participantes e inscritos dos cursos realizados: Atividades × Qualidade
- Inscrições do ano: Atividades × Público
- Receita do ano: Indicadores × Receita
- Satisfação das áreas técnicas: Indicadores × Qualidade · Interno

**Recálculo.** A conta refeita direto dos arquivos, sem usar nenhuma função do painel, bate com a tela? Atividades (quantidade, inscrições, taxa, NPS), Indicadores (participação nos pagos e gratuitos pela regra do GIBS), Comparação no "Ano até ontem" e o ano anterior em Público × Atividades.

**Integridade.** IDs únicos, presentes ≤ inscritos, status de pagamento coerente, início ≤ fim, status × data, cursos encerrados sem status de pagamento, divulgações ligadas a atividades que existem, receita por curso em `atividades.js` × `receita.js`, erros de JavaScript ao abrir o painel e páginas que o agente não conseguiu ler.

Cada resultado é **ok**, **aviso** (diferença esperada entre fontes, mas vale olhar), **falha** (o painel está mostrando números que se contradizem) ou **erro de leitura** (a página mudou de estrutura e a regra precisa de ajuste).

Tolerâncias, no bloco `CFG` do `auditar.js`: 0,5 p.p. para percentuais, 1 ponto para NPS (a tela arredonda) e 1% para contagens e valores em R$.

## Primeira execução com os dados de hoje (30/11/2026)

3 falhas e 2 avisos:

1. **Participação nos gratuitos, 61,2% × 64,4%.** As duas páginas contam universos diferentes. Atividades, com Modelo = Gratuito, soma só as inscrições gratuitas dos cursos gratuitos (5.933 presentes de 9.693). Indicadores soma as inscrições gratuitas de todos os cursos encerrados até ontem (9.944 de 15.445): 5.752 delas estão em cursos que não são gratuitos e tiveram 69,7% de presença, o que sobe a taxa. O comentário no código de Atividades diz que a taxa "segue o critério do painel de Indicadores", mas o filtro de modelo é aplicado antes, então isso não acontece.
2. **Receita do ano, R$ 1.015.884 × R$ 853.774.** O Indicadores mostra o valor digitado em `indicadores.js` (`receita_manual: true`), e a página Receita mostra o que a API somou para 2026.
3. **`receita.js` parado desde 25/11.** O workflow 6 não publica há 5 dias.
4. Aviso: inscritos dos cursos realizados, 16.639 (Atividades) × 16.825 (Qualidade), 1,1% de diferença entre as duas bases.
5. Aviso: 3 cursos com receita diferente em `atividades.js` e `receita.js`. Deve sumir quando o workflow 6 voltar a rodar.

O resto bate: os dois lados de NPS, participantes, inscrições do ano, Comparação e todos os recálculos.

## Correção sugerida para o 61% × 64%

`correcoes/atividades-criterio-gibs.diff` faz a página Atividades, com o filtro Modelo em Pago ou Gratuito, calcular a taxa como o Indicadores: inscrições com aquele status de pagamento em todos os cursos. Os filtros de Ano, Status, Formato e Área continuam valendo. O texto do KPI passa a dizer "em todos os cursos (critério dos Indicadores)". Com o diff aplicado numa cópia do painel e os dados de hoje, a auditoria deu 64,4% × 64,4% e 95,8% × 95,8%, sem erros de JavaScript.

A decisão é sua: se a intenção do filtro é mostrar só os cursos gratuitos, não aplique o diff e troque o rótulo do KPI para deixar claro que é outra conta. Nesse caso, mude a severidade dessa regra para `sev: 'aviso'` no `auditar.js`.

Para aplicar: `git apply auditoria/correcoes/atividades-criterio-gibs.diff` na raiz do repositório.

## Problema encontrado no workflow 6 (Receita e indicadores)

Na versão exportada no projeto (25/11), o nó "Montar receita" grava no indicador `recebido / 1000`, e `recebido` soma os **dois anos** da consulta (`event_from` = ano anterior). O certo é `receita.por_ano[ANO] / 1000`. Ele também não respeita o `receita_manual: true` descrito no cabeçalho do `indicadores.js` e sobrescreve o valor digitado. A regra "Receita do ano" pega as duas situações.

## Como acrescentar uma regra

Dentro de `regras()`, use `comparar()` quando forem dois números, ou `registrar()` para checagens com ok/falha:

```js
comparar({
  id: 'paginas:minha-regra', grupo: 'Entre páginas', titulo: 'Nome que aparece na auditoria',
  tipo: 'pp',            // 'pp' percentual · 'pts' NPS · 'rel' contagem ou R$
  unidade: '%',          // '%' · 'pts' · 'R$' · qualquer texto para contagens
  a: { pagina: 'Atividades', rotulo: 'o que é', valor: 12.3 },
  b: { pagina: 'Indicadores', rotulo: 'o que é', valor: 12.1 },
  sev: 'falha',          // ou 'aviso'
  causa: 'Explicação que aparece quando não bate'
});
```

Os valores da tela vêm de `L` (lido pelo navegador, em `lerPainel()`), e os recalculados vêm de `R` (em `recalcular()`). Se uma página nova entrar no painel, acrescente a leitura dela em `lerPainel()` com o mesmo padrão (`ir('pagina')` e depois `kpis('#pg-pagina')`).

## Rodar no seu computador

```bash
cd auditoria
npm install
npx playwright install chromium
node auditar.js
```

O resultado aparece no terminal e em `auditoria.js`. Abra `auditoria.html` com um servidor local (`npx serve ..`) para ver a página.
