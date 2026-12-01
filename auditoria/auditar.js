/* =====================================================================
   Painel PES 2.0 · Agente de auditoria (auditoria/auditar.js)
   ---------------------------------------------------------------------
   Abre o painel de verdade num navegador (Chromium/Playwright), lê o que
   cada página mostra e confere se os números batem entre si e com um
   recálculo independente feito direto dos arquivos publicados pelo n8n.

   Quatro grupos de verificação:
     1. Atualização ..... cada arquivo foi gerado no prazo?
     2. Entre páginas ... o mesmo indicador mostra o mesmo valor em
                          páginas diferentes? (ex.: participação nos
                          gratuitos em Atividades × Indicadores)
     3. Recálculo ....... o que a tela mostra bate com a conta refeita
                          do zero a partir dos arquivos?
     4. Integridade ..... os dados fazem sentido sozinhos? (presentes
                          ≤ inscritos, IDs únicos, divulgações ligadas
                          a atividades que existem etc.)

   Saídas (na raiz do repositório):
     · auditoria.js ............ lido pelo botão AUDITORIA, na página Indicadores
     · auditoria/resumo.md ..... texto da issue aberta quando algo falha

   Uso local:   cd auditoria && npm install && npx playwright install chromium && node auditar.js
   Variáveis opcionais:
     PAINEL_DIR ........ pasta com index.html e os .js (padrão: a raiz do repositório)
     ANTHROPIC_API_KEY . se existir, a IA escreve uma leitura das falhas
     QUALIDADE_ARQUIVO . caminho local do data_dash.js da Qualidade (testes sem internet)
   ===================================================================== */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const { chromium } = require('playwright');

/* ---------------- CONFIGURAÇÃO: ajuste só este bloco ---------------- */
const CFG = {
  tolPP: 0.5,          // percentuais: diferença tolerada, em pontos percentuais
  tolNps: 1,           // NPS: diferença tolerada, em pontos (a tela arredonda para inteiro)
  tolRel: 0.01,        // contagens e valores em R$: diferença relativa tolerada (1%)
  // prazo máximo (horas) desde a última geração de cada arquivo; null = sem prazo (atualiza por evento)
  arquivos: {
    'atividades.js':         { horas: 26, workflow: 'Painel PES · 1 · Atividades (7h00)' },
    'divulgacoes.js':        { horas: 26, workflow: 'Painel PES · 2 · Divulgações' },
    'publico.js':            { horas: 26, workflow: 'Painel PES · 3 · Público' },
    'comparacao.js':         { horas: 26, workflow: 'Painel PES · 4 · Comparação' },
    'receita.js':            { horas: 26, workflow: 'Painel PES · 6 · Receita e indicadores (8h20)' },
    'pesquisas_internas.js': { horas: null, workflow: 'Pesquisa interna (por resposta)' },
    'indicadores.js':        { horas: null, workflow: 'Receita e indicadores / edição manual' }
  },
  modeloIA: 'claude-haiku-4-5-20251001',
  historico: 90         // execuções guardadas no auditoria.js
};
/* ------------------------------------------------------------------- */

const RAIZ = path.resolve(process.env.PAINEL_DIR || path.join(__dirname, '..'));
const SAIDA = path.join(RAIZ, 'auditoria.js');
const RESUMO_MD = path.join(__dirname, 'resumo.md');
const URL_QUALIDADE = 'acervo_pesquisas_qualidade/data_dash.js';

/* ---------- utilidades ---------- */
const pad = n => String(n).padStart(2, '0');
function agoraSP() {
  const p = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .formatToParts(new Date()).forEach(x => { p[x.type] = x.value; });
  return { dia: p.year + '-' + p.month + '-' + p.day, carimbo: p.day + '/' + p.month + '/' + p.year + ', ' + p.hour + ':' + p.minute + ':' + p.second };
}
function addDias(s, n) { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
/* número no formato da tela (pt-BR): "11.054" → 11054 · "64,4%" → 64.4 · "R$ 853.774,00" → 853774 */
function num(s) {
  if (s == null) return null;
  const m = String(s).replace(/−/g, '-').match(/-?[\d.]+(,\d+)?/);
  if (!m) return null;
  const v = Number(m[0].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(v) ? v : null;
}
const fmt = (v, c) => v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('pt-BR', { minimumFractionDigits: c || 0, maximumFractionDigits: c || 0 });
const pct = (p, b) => b ? p * 100 / b : null;

/* ---------- 1. dados crus, lidos fora do navegador (base do recálculo independente) ---------- */
function carregarArquivos() {
  const ctx = { window: {} }; vm.createContext(ctx);
  const info = {};
  for (const arq of Object.keys(CFG.arquivos)) {
    const fp = path.join(RAIZ, arq);
    if (!fs.existsSync(fp)) { info[arq] = { existe: false }; continue; }
    const txt = fs.readFileSync(fp, 'utf8');
    let ok = true, erro = null;
    try { vm.runInContext(txt, ctx, { filename: arq }); } catch (e) { ok = false; erro = e.message; }
    const cab = txt.slice(0, 200).match(/gerado pel[oa] .*? em (\d{2})\/(\d{2})\/(\d{4}),? (\d{2}):(\d{2})/);
    info[arq] = { existe: true, ok, erro, bytes: txt.length,
      carimbo: cab ? cab[3] + '-' + cab[2] + '-' + cab[1] + 'T' + cab[4] + ':' + cab[5] + ':00-03:00' : null };
  }
  const W = ctx.window;
  // gerado_em interno tem preferência sobre o cabeçalho
  const interno = { 'atividades.js': W.PES_ATIVIDADES, 'divulgacoes.js': W.PES_DIVULGACOES, 'publico.js': W.PES_PUBLICO,
    'comparacao.js': W.PES_COMPARACAO, 'receita.js': W.PES_RECEITA };
  Object.entries(interno).forEach(([k, o]) => { if (o && o.gerado_em && info[k]) info[k].gerado_em = o.gerado_em; });
  return { W, info };
}

/* ---------- 2. leitura do painel no navegador ---------- */
async function lerPainel() {
  const navegador = await chromium.launch();
  const pagina = await navegador.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const errosJs = [];
  pagina.on('pageerror', e => errosJs.push(e.message));
  await pagina.route('**/*', rota => {
    const u = new URL(rota.request().url());
    if (u.hostname === 'painel.local') {
      const arq = u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname.slice(1));
      const fp = path.join(RAIZ, arq);
      if (fp.startsWith(RAIZ) && fs.existsSync(fp) && fs.statSync(fp).isFile()) return rota.fulfill({ path: fp });
      return rota.fulfill({ status: 404, body: '' });
    }
    if (process.env.QUALIDADE_ARQUIVO && u.href.includes(URL_QUALIDADE)) return rota.fulfill({ path: process.env.QUALIDADE_ARQUIVO });
    return rota.continue();
  });

  const L = { erros_js: errosJs, falhas_leitura: [] };
  const tentar = async (nome, fn) => { try { await fn(); } catch (e) { L.falhas_leitura.push(nome + ': ' + e.message.split('\n')[0]); } };
  const ir = async pg => { await pagina.evaluate(p => { location.hash = p; }, pg); await pagina.waitForSelector('#pg-' + pg + ':not([hidden])', { timeout: 15000 }); await pagina.waitForTimeout(700); };
  const escolher = async (dd, v) => {
    await pagina.click('#' + dd + ' .dd-btn');
    const op = pagina.locator('#' + dd + ' .dd-op[data-v="' + v + '"]');
    if (!(await op.count())) { await pagina.keyboard.press('Escape'); throw new Error('opção "' + v + '" não existe em ' + dd); }
    await op.first().click(); await pagina.waitForTimeout(500);
  };
  const kpis = sel => pagina.$$eval(sel + ' .kpi', ks => {
    const o = {};
    ks.forEach(k => {
      const r = (k.querySelector('.rot span') || k.querySelector('.rot') || {}).textContent || '';
      const v = k.querySelector('.valor');
      o[r.trim()] = { valor: v ? (v.getAttribute('data-count') || v.innerText.replace(/\s+/g, ' ').trim()) : null,
        ctx: ((k.querySelector('.ctx') || {}).innerText || '').replace(/\s+/g, ' ').trim() };
    });
    return o;
  });

  await pagina.goto('http://painel.local/#atividades');
  await pagina.waitForSelector('#kpis-atv .kpi', { timeout: 30000 });
  L.hoje_painel = await pagina.evaluate(() => (window.PES_DATA && window.PES_DATA.meta && window.PES_DATA.meta.hoje) || null);

  // Atividades: ano atual sem filtros, depois Modelo = Gratuito e Modelo = Pago
  await tentar('Atividades', async () => {
    await ir('atividades');
    L.atividades = await kpis('#kpis-atv');
    for (const m of ['gratuito', 'pago']) {
      await escolher('dd-modelo', m);
      L['atividades_' + m] = await kpis('#kpis-atv');
    }
    await escolher('dd-modelo', 'todos');
  });

  // Indicadores GIBS (ano atual)
  await tentar('Indicadores', async () => {
    await ir('indicadores');
    L.indicadores = await pagina.$$eval('#t-gibs tbody tr', rs => rs.map(r => ({
      gid: r.getAttribute('data-gid') || null, nome: ((r.querySelector('.g-ind b') || r.querySelector('.g-ind') || {}).innerText || '').trim(),
      peso: (r.querySelector('.g-peso') || {}).innerText || '', valor: (r.querySelector('.g-val') || {}).innerText || '',
      fonte: r.querySelector('.g-fonte.inf') ? 'informado' : r.querySelector('.g-fonte.auto') ? 'automatico' : 'pendente', dica: r.title || '' })));
  });

  await tentar('Receita', async () => { await ir('receita'); L.receita = await kpis('#pg-receita'); });
  await tentar('Qualidade', async () => { await ir('qualidade'); L.qualidade = await kpis('#pg-qualidade'); });
  await tentar('Público', async () => { await ir('publico'); L.publico = await kpis('#pg-publico'); });
  await tentar('Qualidade · Interno', async () => {
    await ir('interna');
    const ano = String((L.hoje_painel || agoraSP().dia).slice(0, 4));
    await escolher('dd-in-ano', ano);
    L.interna = await kpis('#pg-interna');
    await escolher('dd-in-ano', 'todos');
  });
  await tentar('Comparação', async () => {
    await ir('comparacao');
    await escolher('dd-preset', 'ano');
    L.comparacao = await pagina.$$eval('#cards-comp .comp', cs => {
      const o = {}; cs.forEach(c => { o[(c.querySelector('.rot span') || {}).textContent || ''] = (c.querySelector('.va') || {}).innerText || ''; }); return o;
    });
  });
  await tentar('Divulgações', async () => { await ir('divulgacoes'); L.divulgacoes = await kpis('#pg-divulgacoes'); });

  await navegador.close();
  return L;
}

/* ---------- 3. recálculo independente (não usa nenhuma função do painel) ---------- */
function npsDe(lista) {
  let pn = 0, n = 0;
  lista.forEach(x => {
    if (!x) return;
    if (x.valor != null) { const r = x.respostas || 0; pn += x.valor / 100 * r; n += r; }
    else { const P = x.promotores || 0, N = x.neutros || 0, D = x.detratores || 0; pn += P - D; n += P + N + D; }
  });
  return n ? { nps: pn * 100 / n, respostas: n } : { nps: null, respostas: 0 };
}
function recalcular(W, hoje) {
  const cursos = ((W.PES_ATIVIDADES || {}).cursos || []).filter(c => c && c.id != null);
  const ano = hoje.slice(0, 4), ini = ano + '-01-01', ontem = addDias(hoje, -1);
  const base = c => c.inscritos_base != null ? c.inscritos_base : (c.inscricoes || 0);
  const doAno = cursos.filter(c => String(c.inicio).slice(0, 4) === ano);
  const ate = cursos.filter(c => c.inicio >= ini && c.inicio <= ontem);
  const R = { ano, ontem, cursos };
  // Atividades (ano atual, sem filtro)
  let p = 0, b = 0; doAno.forEach(c => { if (c.participantes != null) { p += c.participantes; b += base(c); } });
  R.atividades = { n: doAno.length, insc: doAno.reduce((s, c) => s + (c.inscricoes || 0), 0), part: p, base: b, taxa: pct(p, b), nps: npsDe(doAno.map(c => c.nps_curso)) };
  // GIBS: status de pagamento de cada inscrição, todos os cursos de 01/01 até ontem
  const gibs = (lista, chave) => { let p = 0, b = 0, n = 0; lista.forEach(c => { const g = c.gibs && c.gibs[chave]; if (g && g[1]) { p += g[0]; b += g[1]; n++; } }); return { p, b, n, taxa: pct(p, b) }; };
  R.gibs = {
    gratuitas: gibs(ate, 'gratuitas'), pagas: gibs(ate, 'pagas'),
    // o mesmo critério, mas só nos cursos do modelo (é o que a página Atividades faz com o filtro Modelo)
    gratuitas_cursos_gratuitos: gibs(doAno.filter(c => c.modelo === 'gratuito'), 'gratuitas'),
    gratuitas_outros_cursos: gibs(ate.filter(c => c.modelo !== 'gratuito'), 'gratuitas'),
    pagas_cursos_pagos: gibs(doAno.filter(c => c.modelo === 'pago'), 'pagas'),
    pagas_outros_cursos: gibs(ate.filter(c => c.modelo !== 'pago'), 'pagas')
  };
  R.nps_ate_ontem = npsDe(ate.map(c => c.nps_curso));
  // Comparação, "Ano até ontem": atividades pela data de início
  let p2 = 0, b2 = 0; ate.forEach(c => { if (c.participantes != null) { p2 += c.participantes; b2 += base(c); } });
  R.comparacao_ano = { n: ate.length, insc: ate.reduce((s, c) => s + (c.inscricoes || 0), 0), taxa: pct(p2, b2), nps: npsDe(ate.map(c => c.nps_curso)).nps };
  // cursos do ano que já têm avaliação mas ainda não têm presença (em andamento): a Qualidade soma os inscritos deles, a Atividades não
  R.qual_sem_presenca = doAno.filter(c => c.pesquisa && c.pesquisa.aval && c.participantes == null);
  // Público: inscrições do ano no cubo
  const cubo = ((W.PES_PUBLICO || {}).publico || {}).cubo || [];
  R.publico_insc_ano = cubo.length ? cubo.filter(r => r[0] === +ano).reduce((s, r) => s + (r[5] || 0), 0) : null;
  R.publico_insc_ano_anterior = cubo.length ? cubo.filter(r => r[0] === +ano - 1).reduce((s, r) => s + (r[5] || 0), 0) : null;
  R.insc_ano_anterior = cursos.filter(c => String(c.inicio).slice(0, 4) === String(+ano - 1)).reduce((s, c) => s + (c.inscricoes || 0), 0);
  return R;
}

/* ---------- 4. regras ---------- */
const V = [];   // verificações
function comparar(o) {
  // o: { id, grupo, titulo, a:{pagina,rotulo,valor}, b:{...}, tipo:'pp'|'pts'|'rel', tol, sev:'falha'|'aviso', unidade, causa, correcao }
  const a = o.a && o.a.valor, b = o.b && o.b.valor;
  let status, dif = null;
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) status = 'erro';
  else {
    dif = o.tipo === 'rel' ? Math.abs(a - b) / Math.max(Math.abs(b), 1) : Math.abs(a - b);
    const tol = o.tol != null ? o.tol : o.tipo === 'pp' ? CFG.tolPP : o.tipo === 'pts' ? CFG.tolNps : CFG.tolRel;
    status = dif <= tol + 1e-9 ? 'ok' : (o.sev || 'falha');
    o.tol = tol;
  }
  V.push(Object.assign({}, o, { dif, status, causa: status === 'ok' ? null : (typeof o.causa === 'function' ? o.causa() : o.causa || null),
    correcao: status === 'ok' ? null : o.correcao || null,
    detalhe: status === 'erro' ? 'Não consegui ler um dos lados (' + (a == null ? o.a.pagina : o.b.pagina) + '). A página mudou de estrutura ou não carregou.' : o.detalhe || null }));
}
function registrar(o) { V.push(Object.assign({ status: 'ok' }, o)); }

function regras(W, info, L, R, agora) {
  const hoje = R.ano ? L.hoje_painel || agora.dia : agora.dia, ano = hoje.slice(0, 4);

  /* ===== 1. Atualização ===== */
  Object.entries(CFG.arquivos).forEach(([arq, cfg]) => {
    const i = info[arq] || {};
    const quando = i.gerado_em || i.carimbo || null, horas = quando ? (Date.now() - new Date(quando).getTime()) / 3.6e6 : null;
    let status = 'ok', detalhe;
    if (!i.existe) { status = cfg.horas ? 'falha' : 'aviso'; detalhe = 'Arquivo não encontrado no repositório.'; }
    else if (!i.ok) { status = 'falha'; detalhe = 'O arquivo tem erro de sintaxe e o painel não consegue lê-lo: ' + i.erro; }
    else if (!quando) { status = cfg.horas ? 'aviso' : 'ok'; detalhe = cfg.horas ? 'Sem carimbo de geração no arquivo.' : 'Sem carimbo do n8n: o arquivo foi editado à mão.'; }
    else if (cfg.horas && horas > cfg.horas) { status = 'falha'; detalhe = 'Gerado há ' + fmt(horas / 24, 1) + ' dias. O workflow "' + cfg.workflow + '" não está publicando: confira as execuções no n8n.'; }
    else detalhe = 'Gerado há ' + (horas < 48 ? fmt(horas, 0) + ' h' : fmt(horas / 24, 0) + ' dias') + (cfg.horas ? '' : ' (atualiza por evento, sem prazo).');
    registrar({ id: 'atualizacao:' + arq, grupo: 'Atualização', titulo: arq, status, detalhe, gerado_em: quando, horas: horas == null ? null : +horas.toFixed(1), workflow: cfg.workflow });
  });
  const A = W.PES_ATIVIDADES || {}, meta = A.meta || {};
  if (meta.fontes && meta.fontes.sistema !== 'api') registrar({ id: 'atualizacao:fonte-sistema', grupo: 'Atualização', titulo: 'Fonte das inscrições', status: 'aviso',
    detalhe: 'Atividades está usando a reserva (' + meta.fontes.sistema + ') em vez da API de inscrições. Presença e pagamento podem estar desatualizados.' });

  /* ===== 2. Entre páginas ===== */
  const atv = L.atividades || {}, ind = L.indicadores || [];
  const linhaInd = chave => ind.find(r => r.nome.toLowerCase().includes(chave)) || null;
  const lerIndPct = r => { if (!r) return null; const ex = r.dica.match(/Valor exato: ([\d.,]+)/); return ex ? num(ex[1]) : num(r.valor); };
  const contagem = (t, a, b) => { const m = String(t || '').match(new RegExp('([\\d.]+) ' + a + ' de ([\\d.]+) ' + b)); return m ? { p: num(m[1]), b: num(m[2]) } : null; };
  const taxaCtx = k => { const t = ((k || {})['Taxa de participação'] || {}).ctx; const c = contagem(t, 'participantes', '(?:inscri|inscritos)'); return c ? { v: pct(c.p, c.b), c } : null; };

  // 2.1 e 2.2 participação nos gratuitos e nos pagos
  [['gratuito', 'gratuitas', 'gratuitos', 'cursos gratuitos'], ['pago', 'pagas', 'pagos', 'cursos pagos']].forEach(([m, chave, plural, rotInd]) => {
    const tA = taxaCtx(L['atividades_' + m]), rI = linhaInd(rotInd), cI = rI ? contagem(rI.dica, 'presentes', 'inscri') : null;
    const g = R.gibs, so = g[chave === 'gratuitas' ? 'gratuitas_cursos_gratuitos' : 'pagas_cursos_pagos'], fora = g[chave === 'gratuitas' ? 'gratuitas_outros_cursos' : 'pagas_outros_cursos'];
    comparar({ id: 'paginas:participacao-' + plural, grupo: 'Entre páginas', titulo: 'Participação nos ' + plural, tipo: 'pp', unidade: '%',
      a: { pagina: 'Atividades', rotulo: 'Taxa de participação com Modelo = ' + (m === 'pago' ? 'Pago' : 'Gratuito'), valor: tA && tA.v, texto: tA ? fmt(tA.c.p) + ' de ' + fmt(tA.c.b) : null },
      b: { pagina: 'Indicadores', rotulo: rI ? rI.nome : rotInd, valor: lerIndPct(rI), texto: cI ? fmt(cI.p) + ' de ' + fmt(cI.b) : null },
      causa: () => 'As duas páginas olham universos diferentes. Atividades, com o filtro Modelo = ' + (m === 'pago' ? 'Pago' : 'Gratuito') + ', soma só as inscrições ' + chave +
        ' dos cursos ' + plural + ' (' + fmt(so.b) + ' inscrições, ' + fmt(so.taxa, 1) + '% de presença). Indicadores soma as inscrições ' + chave + ' de TODOS os cursos encerrados até ontem: ' +
        (fora.b ? fmt(fora.b) + ' delas estão em cursos que não são ' + plural + ', com ' + fmt(fora.taxa, 1) + '% de presença, e isso desloca a taxa.' : 'nenhuma fora do modelo.'),
      correcao: 'Definir qual critério vale e usar o mesmo nas duas páginas. O comentário do próprio código de Atividades diz que a taxa deve seguir o critério do Indicadores (status de pagamento da inscrição, em todos os cursos). Veja o patch no LEIA-ME.' });
  });

  // 2.3 NPS dos cursos em quatro lugares
  const npsAtv = num((atv['NPS das atividades'] || {}).valor), rNps = linhaInd('satisfação dos cursos'), npsInd = lerIndPct(rNps);
  const npsQual = num(((L.qualidade || {})['NPS ponderado'] || {}).valor), npsPub = num(((L.publico || {})['NPS do público'] || {}).valor);
  const causaNps = 'Atividades e Qualidade contam o ano inteiro; Indicadores conta até ontem; Público calcula pelas avaliações identificadas por pessoa. Uma diferença acima de 1 ponto indica que alguma página está lendo outra fonte de avaliações (API × base de pesquisas) ou outro recorte de cursos.';
  comparar({ id: 'paginas:nps-atividades-indicadores', grupo: 'Entre páginas', titulo: 'NPS dos cursos', tipo: 'pts', unidade: 'pts',
    a: { pagina: 'Atividades', rotulo: 'NPS das atividades', valor: npsAtv }, b: { pagina: 'Indicadores', rotulo: 'Pesquisa de Satisfação dos Cursos', valor: npsInd }, causa: causaNps });
  comparar({ id: 'paginas:nps-atividades-qualidade', grupo: 'Entre páginas', titulo: 'NPS dos cursos', tipo: 'pts', unidade: 'pts',
    a: { pagina: 'Atividades', rotulo: 'NPS das atividades', valor: npsAtv }, b: { pagina: 'Qualidade', rotulo: 'NPS ponderado', valor: npsQual }, causa: causaNps });
  comparar({ id: 'paginas:nps-atividades-publico', grupo: 'Entre páginas', titulo: 'NPS dos cursos', tipo: 'pts', unidade: 'pts', sev: 'aviso',
    a: { pagina: 'Atividades', rotulo: 'NPS das atividades', valor: npsAtv }, b: { pagina: 'Público', rotulo: 'NPS do público', valor: npsPub }, causa: causaNps });

  // 2.4 participantes e base da taxa: Atividades × Qualidade
  const tAll = taxaCtx(atv), q = L.qualidade || {};
  comparar({ id: 'paginas:participantes-qualidade', grupo: 'Entre páginas', titulo: 'Participantes do ano', tipo: 'rel', tol: 0, unidade: 'pessoas',
    a: { pagina: 'Atividades', rotulo: 'participantes (Taxa de participação)', valor: tAll && tAll.c.p }, b: { pagina: 'Qualidade', rotulo: 'Confirmados', valor: num((q['Confirmados'] || {}).valor) },
    causa: 'Atividades usa a presença da API de inscrições; Qualidade usa a base das pesquisas de qualidade. Se diferem, uma das bases não recebeu a presença de algum curso.' });
  comparar({ id: 'paginas:inscritos-qualidade', grupo: 'Entre páginas', titulo: 'Inscritos dos cursos realizados', tipo: 'rel', sev: 'aviso', unidade: 'inscrições',
    a: { pagina: 'Atividades', rotulo: 'base da Taxa de participação', valor: tAll && tAll.c.b }, b: { pagina: 'Qualidade', rotulo: 'Inscritos', valor: num((q['Inscritos'] || {}).valor) },
    causa: 'A base da taxa em Atividades são os inscritos ativos da API nos cursos com presença; Qualidade usa os inscritos registrados na base de pesquisas. Cursos com cancelamentos depois do evento costumam explicar a diferença.' });
  (function () {
    const v = V[V.length - 1], sp = R.qual_sem_presenca || [], soma = sp.reduce((s, c) => s + (c.inscritos_base != null ? c.inscritos_base : (c.inscricoes || 0)), 0);
    if (!sp.length || v.a.valor == null || v.b.valor == null) return;
    const nota = sp.length + (sp.length > 1 ? ' atividades em andamento já têm avaliação e ainda não têm presença' : ' atividade em andamento já tem avaliação e ainda não tem presença') +
      ': ' + sp.map(c => '“' + c.titulo + '” (' + fmt(c.inscricoes) + ' inscritos, termina em ' + c.fim.split('-').reverse().join('/') + ')').join('; ') +
      '. A Qualidade soma os inscritos dela; a Atividades só entra com ela quando a presença chegar.';
    if (Math.abs(v.a.valor + soma - v.b.valor) < 1) { v.status = 'ok'; v.causa = null; v.nota = 'Diferença explicada. ' + nota; }
    else if (v.status !== 'ok') v.causa = nota + ' Mesmo descontando isso, sobra diferença: ' + v.causa;
  })();

  // 2.5 inscrições do ano: Atividades × Público
  const pubCtx = ((L.publico || {})['Usuários únicos'] || {}).ctx;
  comparar({ id: 'paginas:inscricoes-publico', grupo: 'Entre páginas', titulo: 'Inscrições do ano', tipo: 'rel', unidade: 'inscrições',
    a: { pagina: 'Atividades', rotulo: 'Inscrições', valor: num((atv['Inscrições'] || {}).valor) }, b: { pagina: 'Público', rotulo: 'inscrições no ano', valor: num(pubCtx) },
    causa: 'Atividades usa o total oficial de cada atividade (subscriptions_count); Público conta as inscrições ativas da API, uma por pessoa. Acima de 1% de diferença, a leitura da API no workflow de Público provavelmente veio incompleta (teto de páginas) ou desatualizada.' });

  // 2.6 receita: Indicadores × Receita
  const rRec = linhaInd('receita'), recPg = num(((L.receita || {})['Receita recebida'] || {}).valor);
  const metasAno = (((W.PES_METAS || {}).anos || {})[ano] || {}).informados || {};
  comparar({ id: 'paginas:receita', grupo: 'Entre páginas', titulo: 'Receita do ano', tipo: 'rel', unidade: 'R$', sev: metasAno.receita_manual ? 'aviso' : 'falha',
    a: { pagina: 'Indicadores', rotulo: 'Receita (R$ mil × 1.000)' + (rRec && rRec.fonte === 'informado' ? ' · valor digitado' : ''), valor: metasAno.receita != null ? +metasAno.receita * 1000 : rRec ? num(rRec.valor) * 1000 : null },
    b: { pagina: 'Receita', rotulo: 'Receita recebida (' + ano + ')', valor: recPg },
    causa: () => {
      const RC = W.PES_RECEITA || {}, tot = RC.total && RC.total.recebido, pa = RC.por_ano && RC.por_ano[ano];
      let t = metasAno.receita_manual ? 'indicadores.js está com receita_manual: true, então o Indicadores mostra o valor digitado (' + fmt(metasAno.receita, 3) + ' mil), não o da API. ' : '';
      if (tot && pa && metasAno.receita != null && Math.abs(metasAno.receita * 1000 - tot) / tot < 0.01) t += 'O valor do indicador é igual ao total recebido nos DOIS anos (' + fmt(tot) + '), não ao do ano. ';
      if (info['receita.js'] && info['receita.js'].gerado_em && (Date.now() - new Date(info['receita.js'].gerado_em)) / 3.6e6 > 26) t += 'Além disso, receita.js está desatualizado (veja Atualização). ';
      return t + 'A página Receita soma os pagamentos (pago/pago no dia) das inscrições de grupo com atividade em ' + ano + '.';
    },
    correcao: 'Se o valor digitado é o oficial do financeiro, mantenha e ignore este aviso. Se não, apague receita_manual em indicadores.js. No workflow 6, o indicador deve usar receita.por_ano[ANO] e não total.recebido (que soma dois anos).' });

  // 2.7 satisfação das áreas técnicas: Indicadores × Qualidade · Interno
  const rAr = linhaInd('áreas técnicas');
  comparar({ id: 'paginas:satisfacao-areas', grupo: 'Entre páginas', titulo: 'Satisfação das áreas técnicas', tipo: 'pts', unidade: 'pts',
    a: { pagina: 'Indicadores', rotulo: rAr ? rAr.nome : 'Satisfação das Áreas Técnicas', valor: lerIndPct(rAr) },
    b: { pagina: 'Qualidade · Interno', rotulo: 'NPS interno (ano ' + ano + ')', valor: num(((L.interna || {})['NPS interno'] || {}).valor) },
    causa: 'Indicadores usa o valor digitado em indicadores.js (satisfacao_areas) quando existe; senão calcula pelas pesquisas internas do ano. Confira se há um valor digitado antigo.' });

  /* ===== 3. Recálculo independente ===== */
  const ra = R.atividades;
  comparar({ id: 'recalculo:atividades-n', grupo: 'Recálculo', titulo: 'Atividades do ano', tipo: 'rel', tol: 0, unidade: 'atividades',
    a: { pagina: 'Atividades', rotulo: 'Atividades', valor: num((atv['Atividades'] || {}).valor) }, b: { pagina: 'atividades.js', rotulo: 'cursos com início em ' + ano, valor: ra.n },
    causa: 'A tela não está mostrando todas as atividades do arquivo: confira o filtro de ano padrão ou se alguma atividade tem data inválida.' });
  comparar({ id: 'recalculo:atividades-insc', grupo: 'Recálculo', titulo: 'Inscrições do ano', tipo: 'rel', tol: 0, unidade: 'inscrições',
    a: { pagina: 'Atividades', rotulo: 'Inscrições', valor: num((atv['Inscrições'] || {}).valor) }, b: { pagina: 'atividades.js', rotulo: 'soma de inscricoes', valor: ra.insc } });
  comparar({ id: 'recalculo:atividades-taxa', grupo: 'Recálculo', titulo: 'Taxa de participação do ano', tipo: 'pp', unidade: '%',
    a: { pagina: 'Atividades', rotulo: 'Taxa de participação', valor: tAll && tAll.v }, b: { pagina: 'atividades.js', rotulo: fmt(ra.part) + ' de ' + fmt(ra.base), valor: ra.taxa } });
  comparar({ id: 'recalculo:atividades-nps', grupo: 'Recálculo', titulo: 'NPS das atividades', tipo: 'pts', unidade: 'pts',
    a: { pagina: 'Atividades', rotulo: 'NPS das atividades', valor: npsAtv }, b: { pagina: 'atividades.js', rotulo: fmt(ra.nps.respostas) + ' respostas', valor: ra.nps.nps } });
  [['gratuitos', 'gratuitas', 'cursos gratuitos'], ['pagos', 'pagas', 'cursos pagos']].forEach(([pl, ch, rot]) => {
    const g = R.gibs[ch], r = linhaInd(rot);
    comparar({ id: 'recalculo:gibs-' + pl, grupo: 'Recálculo', titulo: 'Indicador de participação nos ' + pl, tipo: 'pp', unidade: '%',
      a: { pagina: 'Indicadores', rotulo: r ? r.nome : rot, valor: lerIndPct(r) },
      b: { pagina: 'atividades.js', rotulo: fmt(g.p) + ' de ' + fmt(g.b) + ' inscrições ' + ch + ', ' + g.n + ' cursos até ' + R.ontem.split('-').reverse().join('/'), valor: g.taxa },
      causa: 'O Indicadores deveria somar gibs.' + ch + ' de todos os cursos com início entre 01/01 e ontem. Se diverge, a regra do painel mudou ou o arquivo tem cursos sem o campo gibs.' });
  });
  const cmp = L.comparacao || {};
  comparar({ id: 'recalculo:comparacao-n', grupo: 'Recálculo', titulo: 'Comparação · atividades realizadas (ano até ontem)', tipo: 'rel', tol: 0, unidade: 'atividades',
    a: { pagina: 'Comparação', rotulo: 'Atividades realizadas', valor: num(cmp['Atividades realizadas']) }, b: { pagina: 'atividades.js', rotulo: 'início entre 01/01 e ontem', valor: R.comparacao_ano.n } });
  comparar({ id: 'recalculo:comparacao-insc', grupo: 'Recálculo', titulo: 'Comparação · inscrições (ano até ontem)', tipo: 'rel', tol: 0, unidade: 'inscrições',
    a: { pagina: 'Comparação', rotulo: 'Inscrições nas atividades', valor: num(cmp['Inscrições nas atividades']) }, b: { pagina: 'atividades.js', rotulo: 'início entre 01/01 e ontem', valor: R.comparacao_ano.insc } });
  comparar({ id: 'recalculo:comparacao-taxa', grupo: 'Recálculo', titulo: 'Comparação · taxa de participação (ano até ontem)', tipo: 'pp', tol: 0.5, unidade: '%',
    a: { pagina: 'Comparação', rotulo: 'Taxa de participação (tela arredonda)', valor: num(cmp['Taxa de participação']) }, b: { pagina: 'atividades.js', rotulo: 'início entre 01/01 e ontem', valor: R.comparacao_ano.taxa == null ? null : Math.round(R.comparacao_ano.taxa) } });
  comparar({ id: 'recalculo:publico-ano-anterior', grupo: 'Recálculo', titulo: 'Inscrições do ano anterior (Público × Atividades)', tipo: 'rel', unidade: 'inscrições',
    a: { pagina: 'publico.js', rotulo: 'cubo, ano ' + (+ano - 1), valor: R.publico_insc_ano_anterior }, b: { pagina: 'atividades.js', rotulo: 'soma de inscricoes, ' + (+ano - 1), valor: R.insc_ano_anterior },
    causa: 'O ano anterior não muda mais: diferença aqui indica que um dos workflows está lendo um recorte de inscrições diferente do outro.' });

  /* ===== 4. Integridade ===== */
  const cursos = R.cursos, ex = (l, f) => l.slice(0, 5).map(f);
  const integ = (id, titulo, ruins, desc, sev, f) => registrar({ id: 'integridade:' + id, grupo: 'Integridade', titulo, status: ruins.length ? (sev || 'falha') : 'ok',
    detalhe: ruins.length ? ruins.length + ' ' + desc : 'Nenhum problema.', exemplos: ruins.length ? ex(ruins, f || (c => c.id + ' · ' + c.titulo)) : [] });
  const vistos = new Set(), dup = []; cursos.forEach(c => { if (vistos.has(c.id)) dup.push(c); vistos.add(c.id); });
  integ('ids', 'IDs de atividade únicos', dup, 'atividades aparecem duplicadas em atividades.js.');
  integ('presenca', 'Presentes ≤ inscritos', cursos.filter(c => c.participantes != null && c.participantes > (c.inscritos_base != null ? c.inscritos_base : c.inscricoes)),
    'atividades têm mais presentes que inscritos.', 'falha', c => c.id + ' · ' + c.titulo + ' (' + c.participantes + ' de ' + (c.inscritos_base != null ? c.inscritos_base : c.inscricoes) + ')');
  integ('gibs', 'Status de pagamento coerente', cursos.filter(c => c.gibs && ['pagas', 'gratuitas'].some(k => c.gibs[k] && c.gibs[k][0] > c.gibs[k][1])),
    'atividades têm mais presentes do que inscrições num status de pagamento.');
  integ('gibs-soma', 'Pagas + gratuitas ≤ inscritos', cursos.filter(c => c.gibs && c.inscritos_base != null && (c.gibs.pagas[1] + c.gibs.gratuitas[1]) > c.inscritos_base),
    'atividades têm mais inscrições pagas + gratuitas do que inscritos.', 'aviso');
  integ('datas', 'Início ≤ fim', cursos.filter(c => c.fim && c.inicio > c.fim), 'atividades terminam antes de começar.');
  integ('status', 'Status coerente com a data', cursos.filter(c => (c.status === 'encerradas') !== (hoje > c.inicio)),
    'atividades com status que não combina com a data de início (o arquivo pode ser de outro dia).', 'aviso', c => c.id + ' · ' + c.status + ' · início ' + c.inicio);
  integ('sem-gibs', 'Cursos encerrados com status de pagamento', cursos.filter(c => c.fim < hoje && c.inicio >= ano + '-01-01' && c.participantes != null && !c.gibs),
    'atividades encerradas no ano têm presença mas não têm o status de pagamento (ficam fora dos Indicadores).', 'aviso');
  const ids = new Set(cursos.map(c => c.id)), divs = (W.PES_DIVULGACOES || {}).divulgacoes || [];
  integ('divulgacoes', 'Divulgações ligadas a atividades que existem', divs.filter(d => (d.curso_ids || []).some(i => !ids.has(i))),
    'divulgações citam atividades que não estão em atividades.js (arquivos de dias diferentes?).', 'falha', d => d.data + ' · ' + d.titulo);
  const RC = W.PES_RECEITA;
  if (RC && Array.isArray(RC.cursos)) {
    const porId = new Map(cursos.map(c => [c.id, c]));
    const dif = RC.cursos.filter(x => { const c = porId.get(x.id); return c && c.receita != null && Math.abs(c.receita - x.receita) > 1; });
    integ('receita-curso', 'Receita por curso: Atividades × Receita', dif, 'cursos têm receita diferente em atividades.js e receita.js.', 'aviso',
      x => x.id + ' · ' + x.titulo + ' (' + fmt(porId.get(x.id).receita) + ' × ' + fmt(x.receita) + ')');
  }
  registrar({ id: 'integridade:erros-js', grupo: 'Integridade', titulo: 'Erros de JavaScript no painel', status: L.erros_js.length ? 'falha' : 'ok',
    detalhe: L.erros_js.length ? L.erros_js.length + ' erro(s) ao abrir o painel.' : 'O painel abriu sem erros.', exemplos: L.erros_js.slice(0, 5) });
  registrar({ id: 'integridade:leitura', grupo: 'Integridade', titulo: 'Leitura das páginas', status: L.falhas_leitura.length ? 'erro' : 'ok',
    detalhe: L.falhas_leitura.length ? 'O auditor não conseguiu ler algumas páginas.' : 'Todas as páginas foram lidas.', exemplos: L.falhas_leitura });
}

/* ---------- 4b. relevância: o que cada verificação afeta ----------
   alta  .. mexe num indicador da matriz GIBS, num arquivo que alimenta páginas ou quebra o painel
   média .. o mesmo número aparece diferente em duas telas, ou a tela não reflete os dados
   baixa .. diferença entre fontes que não muda nenhum indicador */
const GIBS_IDS = ['participacao_pagos', 'participacao_gratuitos', 'receita', 'margem', 'satisfacao_areas', 'satisfacao_cursos', 'satisfacao_associados'];
const GIBS_POR_NOME = [['cursos pagos', 'participacao_pagos'], ['cursos gratuitos', 'participacao_gratuitos'], ['receita', 'receita'], ['margem', 'margem'],
  ['áreas técnicas', 'satisfacao_areas'], ['satisfação dos cursos', 'satisfacao_cursos'], ['associados', 'satisfacao_associados']];
const PART = ['participacao_pagos', 'participacao_gratuitos'];
const GIBS_DE = {
  'paginas:participacao-gratuitos': ['participacao_gratuitos'], 'recalculo:gibs-gratuitos': ['participacao_gratuitos'],
  'paginas:participacao-pagos': ['participacao_pagos'], 'recalculo:gibs-pagos': ['participacao_pagos'],
  'paginas:nps-atividades-indicadores': ['satisfacao_cursos'],
  'paginas:receita': ['receita'], 'atualizacao:receita.js': ['receita'],
  'paginas:satisfacao-areas': ['satisfacao_areas'], 'atualizacao:pesquisas_internas.js': ['satisfacao_areas'],
  'atualizacao:atividades.js': PART.concat('satisfacao_cursos'), 'atualizacao:fonte-sistema': PART,
  'integridade:gibs': PART, 'integridade:gibs-soma': PART, 'integridade:sem-gibs': PART
};
const PAGINAS_DO_ARQUIVO = { 'atividades.js': 'Atividades, Comparação, Qualidade e Indicadores', 'divulgacoes.js': 'Divulgações', 'publico.js': 'Público',
  'comparacao.js': 'a leitura da IA na Comparação', 'receita.js': 'Receita e o indicador de receita', 'pesquisas_internas.js': 'Qualidade · Interno e o indicador das áreas técnicas',
  'indicadores.js': 'os valores digitados da matriz GIBS' };
function classificar(L) {
  const linhas = (L.indicadores || []).map(r => {
    const id = r.gid || (GIBS_POR_NOME.find(([k]) => r.nome.toLowerCase().includes(k)) || [])[1] || null;
    return Object.assign({}, r, { id, pesoN: num(r.peso) });
  });
  const porId = new Map(linhas.filter(r => r.id).map(r => [r.id, r]));
  const CURTO = { participacao_pagos: 'Participação nos pagos', participacao_gratuitos: 'Participação nos gratuitos', receita: 'Receita', margem: 'Margem',
    satisfacao_areas: 'Satisfação das áreas técnicas', satisfacao_cursos: 'Satisfação dos cursos', satisfacao_associados: 'Satisfação dos associados' };
  const nomeG = id => { const r = porId.get(id); return (CURTO[id] || id) + (r && r.pesoN != null ? ' (peso ' + fmt(r.pesoN) + '%)' : ''); };
  V.forEach(v => {
    const g = GIBS_DE[v.id] || [];
    v.gibs = g;
    if (g.length) { v.relevancia = 'alta'; v.por_que = 'Afeta ' + (g.length > 1 ? 'os indicadores' : 'o indicador') + ' da matriz GIBS: ' + g.map(nomeG).join('; ') + '. Um valor errado muda a pontuação do ano.'; }
    else if (v.id.startsWith('atualizacao:')) {
      const arq = v.id.split(':')[1], cfg = CFG.arquivos[arq];
      v.relevancia = cfg && cfg.horas ? 'alta' : 'media';
      v.por_que = PAGINAS_DO_ARQUIVO[arq] ? 'Alimenta ' + PAGINAS_DO_ARQUIVO[arq] + '. Se para de atualizar, essas telas mostram dados velhos sem avisar.' : 'Arquivo do painel.';
    }
    else if (v.id === 'integridade:erros-js' || v.id === 'integridade:leitura') { v.relevancia = 'alta'; v.por_que = 'Uma página com erro ou que não abre esconde todos os números dela.'; }
    else if (v.grupo === 'Entre páginas') { v.relevancia = v.sev === 'aviso' ? 'baixa' : 'media'; v.por_que = 'O mesmo dado aparece com valores diferentes em duas telas: quem compara as páginas passa a desconfiar do painel.'; }
    else if (v.grupo === 'Recálculo') { v.relevancia = 'media'; v.por_que = 'A tela não mostra o que os dados dizem: alguma regra de cálculo da página mudou ou tem erro.'; }
    else if (v.status === 'aviso' || ['integridade:receita-curso', 'integridade:status'].includes(v.id)) { v.relevancia = 'baixa'; v.por_que = 'Diferença entre fontes que não muda nenhum indicador, mas pode virar divergência se crescer.'; }
    else { v.relevancia = 'media'; v.por_que = 'Dado inconsistente na origem: distorce os totais e as taxas das páginas que o usam.'; }
  });
  // situação de cada indicador da matriz: a pior entre as verificações ligadas a ele
  const peso = { falha: 3, erro: 2, aviso: 1, ok: 0 };
  return GIBS_IDS.map(id => {
    const r = porId.get(id) || {}, vs = V.filter(v => (v.gibs || []).includes(id));
    let status = vs.length ? vs.reduce((a, v) => peso[v.status] > peso[a] ? v.status : a, 'ok') : (r.fonte === 'informado' ? 'digitado' : 'sem_conferencia');
    return { id, nome: r.nome || id, peso: r.pesoN != null ? r.pesoN : null, valor: r.valor || null, fonte: r.fonte || null, status, verificacoes: vs.map(v => v.id) };
  });
}

/* ---------- 5. leitura da IA (opcional) ---------- */
async function leituraIA(problemas) {
  if (!process.env.ANTHROPIC_API_KEY || !problemas.length) return null;
  const dados = problemas.map(v => ({ grupo: v.grupo, titulo: v.titulo, status: v.status, a: v.a, b: v.b, detalhe: v.detalhe, causa_provavel: v.causa, exemplos: v.exemplos }));
  const prompt = ['Você é o auditor de dados do Painel PES 2.0 (Programa Educacional Sindusfarma). Abaixo estão as verificações que falharam ou geraram aviso hoje.',
    'Escreva para a equipe do PES, em português do Brasil, uma leitura curta: o que está errado, o que é mais urgente e o que fazer primeiro.',
    'Regras: use só os números e fatos do JSON; não invente causas; agrupe problemas que têm a mesma origem; no máximo 5 itens, um por linha, começando com "- "; sem markdown além disso.',
    '', JSON.stringify(dados)].join('\n');
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: CFG.modeloIA, max_tokens: 900, messages: [{ role: 'user', content: prompt }] }) });
    const j = await r.json();
    return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim() || null;
  } catch (e) { console.log('IA indisponível: ' + e.message); return null; }
}

/* ---------- 6. execução ---------- */
(async () => {
  const agora = agoraSP();
  const { W, info } = carregarArquivos();
  const L = await lerPainel();
  const hoje = L.hoje_painel || (W.PES_ATIVIDADES && W.PES_ATIVIDADES.meta && W.PES_ATIVIDADES.meta.hoje) || agora.dia;
  const R = recalcular(W, hoje);
  regras(W, info, L, R, agora);

  const gibs_resumo = classificar(L);
  const conta = s => V.filter(v => v.status === s).length;
  const resumo = { ok: conta('ok'), aviso: conta('aviso'), falha: conta('falha'), erro: conta('erro'), total: V.length };
  const problemas = V.filter(v => v.status !== 'ok');
  const ia = await leituraIA(problemas);

  // histórico: mantém as últimas execuções
  let anterior = null;
  if (fs.existsSync(SAIDA)) { try { const c = { window: {} }; vm.createContext(c); vm.runInContext(fs.readFileSync(SAIDA, 'utf8'), c); anterior = c.window.PES_AUDITORIA; } catch (e) { anterior = null; } }
  const historico = ((anterior && anterior.historico) || []).concat([{ em: new Date().toISOString(), ...resumo, falhas: V.filter(v => v.status === 'falha').map(v => v.id) }]).slice(-CFG.historico);

  const saida = { gerado_em: new Date().toISOString(), carimbo: agora.carimbo, hoje_painel: hoje, commit: process.env.GITHUB_SHA || null,
    execucao: process.env.GITHUB_RUN_ID ? 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/actions/runs/' + process.env.GITHUB_RUN_ID : null,
    resumo, gibs: gibs_resumo, leitura_ia: ia, verificacoes: V, historico };
  fs.writeFileSync(SAIDA, '/* Painel PES 2.0 · auditoria.js · gerado pela auditoria em ' + agora.carimbo + ' */\nwindow.PES_AUDITORIA = ' + JSON.stringify(saida) + ';\n');

  // texto da issue
  const linha = v => '- **' + v.grupo + ' · ' + v.titulo + '**' + (v.a && v.b ? ': ' + v.a.pagina + ' = ' + fmt(v.a.valor, v.unidade === '%' ? 1 : 0) + ' × ' + v.b.pagina + ' = ' + fmt(v.b.valor, v.unidade === '%' ? 1 : 0) : '') +
    (v.detalhe ? ' — ' + v.detalhe : '') + (v.causa ? '\n  - Provável causa: ' + v.causa : '');
  const md = ['## Auditoria do Painel PES · ' + agora.carimbo, '', resumo.falha + ' falha(s), ' + resumo.aviso + ' aviso(s), ' + resumo.erro + ' erro(s) de leitura, ' + resumo.ok + ' ok.', '',
    ia ? '### Leitura da IA\n' + ia + '\n' : '', '### Falhas', ...V.filter(v => v.status === 'falha' || v.status === 'erro').map(linha), '',
    '### Avisos', ...V.filter(v => v.status === 'aviso').map(linha), '', saida.execucao ? '[Execução no GitHub Actions](' + saida.execucao + ')' : ''].join('\n');
  fs.writeFileSync(RESUMO_MD, md);

  // console e saída para o GitHub Actions
  const icone = { ok: '✓', aviso: '!', falha: '✗', erro: '?' };
  V.forEach(v => console.log(icone[v.status] + ' [' + v.grupo + '] ' + v.titulo + (v.a && v.b ? ' · ' + v.a.pagina + ' ' + fmt(v.a.valor, 1) + ' × ' + v.b.pagina + ' ' + fmt(v.b.valor, 1) : '') + (v.status !== 'ok' && v.detalhe ? ' · ' + v.detalhe : '')));
  console.log('\nResumo: ' + JSON.stringify(resumo));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'falhas=' + (resumo.falha + resumo.erro) + '\navisos=' + resumo.aviso + '\n');
})().catch(e => { console.error(e); process.exit(1); });
