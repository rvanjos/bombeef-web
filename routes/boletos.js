/**
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Sistema de Gestão Interna Bom Beef Valinhos
 * Uso exclusivo. Reprodução, cópia ou redistribuição proibidas.
 * © 2024-2025 AR Boutique de Carnes LTDA
 */
/**
 * routes/boletos.js — Boletos & NF-e
 *
 * Lida com tabela "boletos" que pode ter vindo do sistema anterior com colunas
 * com nomes diferentes. O initTable usa ALTER TABLE ADD COLUMN IF NOT EXISTS
 * para todas as colunas necessárias.
 *
 * Campos importantes:
 *   mes_competencia  — mês da NF (para DRE)
 *   mes_caixa        — mês do pagamento (para fluxo de caixa)
 *   vinculado_extrato — true quando boleto foi cruzado com lançamento OFX
 */

const express    = require('express');
const multer     = require('multer');
const autenticar = require('../middleware/auth');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

module.exports = function (pool, app) {
  const publish = (canal, dados) => {
    try { app?.locals?.ssePublish?.(canal, dados); } catch(_) {}
  };
  // Middleware: publica evento SSE automaticamente após mutações bem-sucedidas
  const autoPublish = (canal, tipo) => (req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok !== false && ['POST','PUT','DELETE','PATCH'].includes(req.method)) {
        publish(canal, { type: tipo });
      }
      return orig(body);
    };
    next();
  };
  const r = express.Router();
  r.use(autenticar());

  // Cadastro e importação criam registros; alterações e baixas continuam restritas.
  const entradas = new Set(['/manual','/import-xml','/import-xml/confirmar','/import-pdf','/import-pdf/confirmar','/nfe-extract-pdf']);
  const podeAlterar = perfil => ['admin','gestor','financeiro'].includes(String(perfil || '').toLowerCase());
  r.use((req, res, next) => {
    if (req.method === 'POST' && entradas.has(req.path.replace(/\/$/, '').toLowerCase())) return next();
    if (req.method !== 'GET' && !podeAlterar(req.user?.perfil)) {
      return res.status(403).json({ ok: false, erro: 'Seu perfil não pode alterar boletos' });
    }
    next();
  });

  // ── Init tabela ────────────────────────────────────────────────────────────
  async function initTable() {
    // 1. Cria se não existir (sem NOT NULL para compatibilidade)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS boletos (
        id          SERIAL PRIMARY KEY,
        fornecedor  TEXT,
        valor       NUMERIC(14,2) DEFAULT 0,
        status      TEXT DEFAULT 'avencer',
        criado_em   TIMESTAMPTZ DEFAULT NOW(),
        loja_id     INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});

    // 2. Adiciona TODAS as colunas que possam faltar
    const colunas = [
      ['frontend_id',        'INTEGER'],
      ['fornecedor',         'TEXT'],
      ['produto',            'TEXT'],
      ['dt_nota',            'TEXT'],
      ['nf',                 'TEXT'],
      ['chave_nfe',          'TEXT'],
      ['parcela',            "TEXT DEFAULT '1'"],
      ['total_parcelas',     'INTEGER DEFAULT 1'],
      ['plano',              'TEXT'],
      ['vencimento',         'DATE'],
      ['valor',              'NUMERIC(14,2) DEFAULT 0'],
      ['status',             "TEXT DEFAULT 'avencer'"],
      ['dt_pagamento',       'DATE'],
      ['observacao',         'TEXT'],
      ['origem',             "TEXT DEFAULT 'manual'"],
      ['codigo_barras',      'TEXT'],
      ['nf_id',              'INTEGER'],
      ['usuario_id',         'INTEGER'],
      ['mes_competencia',    'TEXT'],
      ['mes_caixa',          'TEXT'],
      ['vinculado_extrato',  'BOOLEAN DEFAULT false'],
      ['extrato_lancamento', 'TEXT'],
      ['atualizado_em',      'TIMESTAMPTZ DEFAULT NOW()'],
      ['cartao_credito',     'TEXT'],   // ex: 'Itaú Visa', 'Nubank', 'BB Mastercard'
      ['cartao_fatura_ref',  'TEXT'],   // fatura CC vinculada no DRE
      ['cartao_item_ref',    'TEXT'],   // item específico da fatura vinculado
      ['status_antes_cartao','TEXT'],   // permite desfazer a conciliação sem perder estado
      ['dt_programado',      'DATE'],   // data em que o pagamento foi programado no banco
    ];

    for (const [col, def] of colunas) {
      await pool.query(
        `ALTER TABLE boletos ADD COLUMN IF NOT EXISTS ${col} ${def}`
      ).catch(() => {});
    }

    // 3. Remove constraints antigas que podem conflitar
    await pool.query(`ALTER TABLE boletos DROP CONSTRAINT IF EXISTS boletos_status_check`).catch(() => {});
    await pool.query(`ALTER TABLE boletos DROP CONSTRAINT IF EXISTS boletos_origem_check`).catch(() => {});

    // 4. Tabela de log de importações (F2.5)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS boletos_importacoes (
        id            SERIAL PRIMARY KEY,
        tipo          TEXT NOT NULL DEFAULT 'nfe',   -- nfe | csv | pdf | manual
        nome_arquivo  TEXT,
        chave_nfe     TEXT,
        fornecedor    TEXT,
        boletos_gerados INTEGER DEFAULT 0,
        boletos_duplicados INTEGER DEFAULT 0,
        valor_total   NUMERIC(14,2) DEFAULT 0,
        usuario_id    INTEGER REFERENCES usuarios(id),
        usuario_nome  TEXT,
        criado_em     TIMESTAMPTZ DEFAULT NOW(),
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_bol_imp_criado ON boletos_importacoes(criado_em DESC)`).catch(() => {});

    // 4. Corrige valores inválidos
    await pool.query(`
      UPDATE boletos SET status = 'avencer'
      WHERE status NOT IN ('avencer','pago','vencido','cancelado')
        AND status IS NOT NULL
    `).catch(() => {});

    // 5. Popula mes_competencia/mes_caixa nos registros existentes
    await pool.query(`
      UPDATE boletos
      SET mes_competencia = TO_CHAR(
        COALESCE(NULLIF(dt_nota,'')::date, vencimento),
        'MM/YYYY'
      )
      WHERE mes_competencia IS NULL
        AND (dt_nota IS NOT NULL OR vencimento IS NOT NULL)
    `).catch(() => {});

    await pool.query(`
      UPDATE boletos
      SET mes_caixa = TO_CHAR(
        COALESCE(dt_pagamento, vencimento),
        'MM/YYYY'
      )
      WHERE mes_caixa IS NULL
        AND (dt_pagamento IS NOT NULL OR vencimento IS NOT NULL)
    `).catch(() => {});

    // 6. Índices
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_boletos_vencimento  ON boletos(vencimento);
      CREATE INDEX IF NOT EXISTS idx_boletos_status      ON boletos(status);
      CREATE INDEX IF NOT EXISTS idx_boletos_mes_comp    ON boletos(mes_competencia);
      CREATE INDEX IF NOT EXISTS idx_boletos_mes_caixa   ON boletos(mes_caixa);
      -- Índice para GROUP BY por fornecedor no painel de boletos
      CREATE INDEX IF NOT EXISTS idx_boletos_fornecedor  ON boletos(fornecedor) WHERE status = 'avencer';
    `).catch(() => {});
  }
  initTable().catch(e => console.error('[boletos] initTable:', e.message));

  // ── Helpers ────────────────────────────────────────────────────────────────
  // Sugere categoria DRE pelo nome do fornecedor — retorna diretamente a categoria DRE
  function guessPlano(nome) {
    const n = (nome||'').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
    if (/CARVAO|BRASA/.test(n))                                              return 'Carvão';
    if (/EMBALA|SACOLA|ETIQUETA|ADESIVO|GRAFICA|ALPACK|LABELBEER|SR GRAV/.test(n)) return 'Material de Embalagens';
    if (/SPAL|COCA.COLA|AMBEV|BEBIDA|CERVEJA|GELATO|SORVETE|FRONERI|GELO|MISTER GELO/.test(n)) return 'Bebidas';
    if (/QUEIJO|CAMBUIENSE|CAMPO VERDE|MIOTTO|PRONI|GUIDARA|BRASEIRO|CICERO|NOVA MIX|LATICINIO|SABOR MOR|QBRAZA/.test(n)) return 'Acompanhamentos';
    if (/MDK FRANCHISING|ROYALTIES|FRANQUIA/.test(n))                        return 'Royalties';
    if (/CONTAB|M M M SERV/.test(n))                                         return 'Assistencia Contábil';
    if (/SEGURANCA|SECURITY|ASI CAMPINAS/.test(n))                           return 'Serviços com Segurança';
    if (/DEDETIZ|MANUTENCAO|HIGIENE|LIMPEZA|PORTO SEGURO/.test(n))           return 'Serviços de Manutenção e Higiene';
    if (/SOFTWARE|INTERNET|TRADEMASTER|V4 COMPANY/.test(n))                  return 'Serviços com Internet/Software';
    if (/ALUGUEL|CREDCAMP/.test(n))                                          return 'Alugueis de imoveis';
    if (/CPFL|ENERGIA|ELETRICA/.test(n))                                     return 'Energia eletrica';
    if (/AGUA|ESGOTO|SABESP|SANASA|DAE /.test(n))                            return 'Agua e esgoto';
    if (/VIVO|CLARO|TIM|OI |TELEFONE|TELEFONICA/.test(n))                    return 'Telefone';
    if (/FRIGO|FRIGOL|MINERVA|AURORA|CARNES|BOVINO|SUINO|AVES|FRANGO|AGROPECUARIA|INTERLAGOS|CABANHA|WEW|ALSSABAK|HUMAITA|SPECIALLI|FABENE|CANTAGALLO|BARRA MANSA|COMERCIAL TUDO/.test(n)) return 'COMPRAS - REVENDA';
    return 'COMPRAS - REVENDA'; // default para NF-e de fornecedores
  }

  const fmtDate = v => {
    if (!v) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v).slice(0, 10);
  };

  function rowToFrontend(b) {
    const dtNota = fmtDate(b.dt_nota);
    const venc   = fmtDate(b.vencimento);
    const dtPag  = fmtDate(b.dt_pagamento);
    // Deriva mes_competencia e mes_caixa se não existirem
    const mesComp = b.mes_competencia || (dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4)
                    : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : '');
    const mesCaixa= b.mes_caixa || (dtPag ? dtPag.slice(5,7)+'/'+dtPag.slice(0,4)
                    : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : '');
    return {
      id:               b.frontend_id ?? b.id,
      dbId:             b.id,
      fornecedor:       b.fornecedor || '',
      produto:          b.produto || '',
      dtNota,
      nf:               b.nf || '',
      chaveNfe:         b.chave_nfe || '',
      parcela:          b.parcela || '1',
      totalParcelas:    parseInt(b.total_parcelas || 1),
      plano:            b.plano || '',
      vencimento:       venc,
      valor:            parseFloat(b.valor) || 0,
      status:           b.status || 'avencer',
      dtPagamento:      dtPag,
      obs:              b.observacao || '',
      origem:           b.origem || 'manual',
      codigoBarras:     b.codigo_barras || '',
      mesCompetencia:   mesComp,
      mesCaixa,
      vinculadoExtrato: b.vinculado_extrato || false,
      extratLancamento: b.extrato_lancamento || '',
      cartaoCredito:    b.cartao_credito || '',
      cartaoFaturaRef:  b.cartao_fatura_ref || '',
      cartaoItemRef:    b.cartao_item_ref || '',
      dt_programado:    fmtDate(b.dt_programado),
    };
  }

  async function localizarDuplicata(client, b, ignorarId = null) {
    const codigo = String(b.codigoBarras || b.codigo_barras || '').replace(/\D/g, '');
    const chave  = String(b.chaveNfe || b.chave_nfe || '').replace(/\D/g, '');
    const parcela = String(b.parcela || '1').trim();
    const fornecedor = String(b.fornecedor || '').trim();
    const nf = String(b.nf || '').trim();
    const vencimento = b.vencimento || null;
    const valor = Number(b.valor || 0);
    const { rows } = await client.query(`
      SELECT id FROM boletos
      WHERE status != 'cancelado' AND ($1::int IS NULL OR id != $1)
        AND (
          ($2 != '' AND REGEXP_REPLACE(COALESCE(codigo_barras,''),'[^0-9]','','g') = $2)
          OR ($3 != '' AND chave_nfe = $3 AND COALESCE(parcela,'1') = $4)
          OR ($5 != '' AND $6 != '' AND UPPER(TRIM(COALESCE(fornecedor,''))) = UPPER($5)
              AND COALESCE(nf,'') = $6 AND COALESCE(parcela,'1') = $4)
          OR ($5 != '' AND $7::date IS NOT NULL AND UPPER(TRIM(COALESCE(fornecedor,''))) = UPPER($5)
              AND vencimento = $7::date AND ABS(COALESCE(valor,0) - $8) < 0.01)
        )
      LIMIT 1
    `, [ignorarId, codigo, chave, parcela, fornecedor, nf, vencimento, valor]);
    return rows[0] || null;
  }

  // Mapeamento Plano de Contas → Categoria DRE (alinhado com dre.html CATS)
  // Mapeia plano de contas (campo plano do boleto) → categoria DRE
  // Aceita tanto os nomes antigos ("Fornec - Proteínas") quanto categorias DRE diretas
  const PLANO_TO_DRE = {
    // Nomes antigos → DRE
    'Fornec - Proteínas':            'COMPRAS - REVENDA',
    'Fornec - Acompanhamentos':      'COMPRAS - REVENDA',
    'Fornec - Bebidas/Gelo/Sorvete': 'COMPRAS - REVENDA',
    'Fornec - Bebidas':              'COMPRAS - REVENDA',
    'Fornec - Gelo/Sorvete':         'COMPRAS - REVENDA',
    'Fornec - Empório (outros)':     'COMPRAS - REVENDA',
    'Fornec - Empório (carvão)':     'COMPRAS - REVENDA',
    'Fornec - Embalagens':           'Material de Embalagens',
    'Fornec - Acessórios':           'Materiais diversos',
    'Fornec - EPI/Uniformes':        'EPI / Uniformes',
    'Fornec - Outras Desp':          'Serviços prestados por terceiros',
    'Fornec - Contabilidade':        'Assistencia Contábil',
    'Fornec - Segurança':            'Serviços com Segurança',
    'Fornec - Manutenção':           'Serviços de Manutenção e Higiene',
    'Fornec - Software/Internet':    'Serviços com Internet/Software',
    'Fornec - Aluguel':              'Alugueis de imoveis',
    'Fornec - Energia':              'Energia eletrica',
    'Fornec - Água':                 'Agua e esgoto',
    'Fornec - Telefone':             'Telefone',
    'Fornec - Royalties':            'Royalties',
    'Fornec - Frete':                'Fretes com vendas',
    'Fornec - Impostos':             'Simples Nacional',
  };

  // Se o plano já é uma categoria DRE direta, usa direto; senão tenta mapear
  function resolveCategoria(plano) {
    if (!plano) return 'COMPRAS - REVENDA';
    if (PLANO_TO_DRE[plano]) return PLANO_TO_DRE[plano];
    // Se não está no mapa, assume que já é uma categoria DRE direta
    return plano;
  }

  // ── GET /kpis ──────────────────────────────────────────────────────────────
  r.get('/kpis', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          COALESCE(COUNT(*) FILTER (WHERE status='avencer'),0) AS avencer,
          COALESCE(COUNT(*) FILTER (WHERE status='vencido'
            OR (status='avencer' AND vencimento IS NOT NULL AND vencimento < CURRENT_DATE)),0) AS vencidos,
          COALESCE(COUNT(*) FILTER (WHERE status='avencer' AND vencimento IS NOT NULL
            AND vencimento BETWEEN CURRENT_DATE AND CURRENT_DATE+7),0) AS vence_7dias,
          COALESCE(SUM(valor) FILTER (WHERE status!='pago' AND status!='cancelado'),0) AS total_aberto,
          COALESCE(SUM(valor) FILTER (WHERE status='pago'
            AND dt_pagamento >= DATE_TRUNC('month',NOW())),0) AS pago_mes,
          COALESCE(SUM(valor) FILTER (WHERE status='avencer' AND vencimento IS NOT NULL
            AND vencimento BETWEEN CURRENT_DATE AND CURRENT_DATE+7),0) AS valor_vence_7dias
        FROM boletos WHERE status!='cancelado'
      `);
      res.json({
        ok: true, data: {
          avencer:      parseInt(rows[0].avencer),
          vencidos:     parseInt(rows[0].vencidos),
          vence7dias:   parseInt(rows[0].vence_7dias),
          totalAberto:  parseFloat(rows[0].total_aberto),
          pagoMes:      parseFloat(rows[0].pago_mes),
          valorVence7d: parseFloat(rows[0].valor_vence_7dias),
        }
      });
    } catch (e) {
      console.error('[boletos/kpis]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── GET /painel — painel financeiro + alertas + log (F2.5) ─────────────────
  r.get('/painel', async (req, res) => {
    try {
      const [kpis, porFornec, vence15, logImp] = await Promise.all([
        // KPIs gerais (já existe em /kpis — replicar aqui para um endpoint só)
        pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE status='avencer')                                              AS a_vencer,
            COUNT(*) FILTER (WHERE status='avencer' AND vencimento < CURRENT_DATE)                AS vencidos,
            COUNT(*) FILTER (WHERE status='avencer' AND vencimento BETWEEN CURRENT_DATE AND CURRENT_DATE+7)  AS vence_7d,
            COUNT(*) FILTER (WHERE status='avencer' AND vencimento BETWEEN CURRENT_DATE AND CURRENT_DATE+15) AS vence_15d,
            COALESCE(SUM(ABS(valor)) FILTER (WHERE status='avencer'),0)                           AS total_aberto,
            COALESCE(SUM(ABS(valor)) FILTER (WHERE status='avencer' AND vencimento < CURRENT_DATE),0) AS total_vencido,
            COALESCE(SUM(ABS(valor)) FILTER (WHERE status='pago' AND dt_pagamento >= DATE_TRUNC('month',NOW())),0) AS pago_mes
          FROM boletos WHERE status != 'cancelado'
        `),
        // Distribuição por fornecedor (top 10 em aberto)
        pool.query(`
          SELECT
            fornecedor,
            COUNT(*) AS qtd,
            COALESCE(SUM(ABS(valor)),0) AS total,
            COUNT(*) FILTER (WHERE vencimento < CURRENT_DATE) AS vencidos,
            MIN(vencimento) AS proximo_vencimento
          FROM boletos
          WHERE status='avencer' AND fornecedor IS NOT NULL
          GROUP BY fornecedor
          ORDER BY SUM(ABS(valor)) DESC
          LIMIT 10
        `),
        // Boletos que vencem em 8–15 dias (além dos 7d já no semáforo)
        pool.query(`
          SELECT id, fornecedor, produto, nf, vencimento, ABS(valor) AS valor, parcela, total_parcelas
          FROM boletos
          WHERE status='avencer'
            AND vencimento BETWEEN CURRENT_DATE+8 AND CURRENT_DATE+15
          ORDER BY vencimento ASC
          LIMIT 20
        `),
        // Log das últimas 20 importações
        pool.query(`
          SELECT tipo, nome_arquivo, fornecedor, boletos_gerados, boletos_duplicados,
                 valor_total, usuario_nome, criado_em
          FROM boletos_importacoes
          ORDER BY criado_em DESC LIMIT 20
        `),
      ]);

      res.json({ ok: true, data: {
        kpis: kpis.rows[0],
        por_fornecedor: porFornec.rows,
        vence_15d: vence15.rows,
        log_importacoes: logImp.rows,
      }});
    } catch(e) {
      console.error('[boletos/painel]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── GET /classificador — retorna boletos para o DRE ────────────────────────
  r.get('/classificador', async (req, res) => {
    try {
      const { mes } = req.query;
      let where = "WHERE status != 'cancelado' AND loja_id=$1";
      const params = [Number(req.user.lojaId)];
      if (mes) {
        params.push(mes);
        // Usa mes_competencia (data da NF) para provisão DRE — é a data de competência
        where += ` AND COALESCE(mes_competencia, TO_CHAR(COALESCE(NULLIF(dt_nota,'')::date, vencimento), 'MM/YYYY')) = $2`;
      }
      const { rows } = await pool.query(
        `SELECT * FROM boletos ${where} ORDER BY vencimento ASC NULLS LAST`, params
      );
      const hoje = new Date(); hoje.setHours(0,0,0,0);
      const lancamentos = rows.map(b => {
        const v = rowToFrontend(b);
        const isPago   = v.status === 'pago';
        const vencDate = v.vencimento ? new Date(v.vencimento + 'T12:00:00') : null;
        // needsReview: boleto não pago, vencido, sem vinculação com extrato
        const needsReview = !isPago && vencDate && vencDate < hoje && !v.vinculadoExtrato;
        return {
          id:           'boleto_'+b.id,
          boletoId:     b.id,
          lancamento:   `${isPago?'BOLETO PAGO':'BOLETO PREV'} (NF ${v.nf||'s/n'}, Parc. ${v.parcela||'1'})`,
          razaoSocial:  v.fornecedor || '',
          valor:        -Math.abs(v.valor),
          data:         v.dtPagamento || v.vencimento,
          dataNota:     v.dtNota,
          mes:          v.mesCompetencia,
          mesCaixa:     v.mesCaixa,
          fonte:        isPago ? 'BOLETO' : 'BOLETO_PREV',
          categoria:    resolveCategoria(v.plano),
          plano:        v.plano || '',
          vinculado:    v.vinculadoExtrato,
          needsReview,  // true = vencido sem baixa → sinalizar no DRE
          parcela:      v.parcela || '1',
          totalParcelas:v.totalParcelas || 1,
          cartaoCredito:v.cartaoCredito || '',
          cartaoFaturaRef:v.cartaoFaturaRef || '',
          cartaoItemRef:v.cartaoItemRef || '',
        };
      });
      res.json({ ok: true, data: lancamentos });
    } catch (e) {
      console.error('[boletos/classificador]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── GET / ──────────────────────────────────────────────────────────────────
  r.get('/', async (req, res) => {
    try {
      const { status, mes, de, ate } = req.query;
      const conds = [], params = [];

      if (status === 'avencer') {
        conds.push(`(status = 'avencer' AND (vencimento IS NULL OR vencimento >= CURRENT_DATE))`);
      } else if (status === 'vencido') {
        conds.push(`(status = 'vencido' OR (status='avencer' AND vencimento IS NOT NULL AND vencimento < CURRENT_DATE))`);
      } else if (status && status !== 'todos') {
        params.push(status); conds.push(`status = $${params.length}`);
      }

      if (mes) {
        const [mm, yyyy] = mes.split('/');
        if (mm && yyyy) {
          params.push(parseInt(mm), parseInt(yyyy));
          conds.push(`(vencimento IS NULL OR (EXTRACT(MONTH FROM vencimento)=$${params.length-1} AND EXTRACT(YEAR FROM vencimento)=$${params.length}))`);
        }
      }

      if (de) {
        params.push(de);
        conds.push(`(vencimento IS NULL OR vencimento >= $${params.length}::date)`);
      }
      if (ate) {
        params.push(ate);
        conds.push(`(vencimento IS NULL OR vencimento <= $${params.length}::date)`);
      }

      conds.push(`status != 'cancelado'`);
      const where = 'WHERE ' + conds.join(' AND ');

      const { rows } = await pool.query(
        `SELECT * FROM boletos ${where} ORDER BY vencimento ASC NULLS LAST, id DESC`, params
      );
      res.json({ ok: true, data: rows.map(rowToFrontend), total: rows.length });
    } catch (e) {
      console.error('[boletos/GET]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── GET /:id ───────────────────────────────────────────────────────────────
  // ── POST /desvincular-extrato/:id — remove vínculo com lançamento OFX ─────
  const desvincularExtrato = async (req, res) => {
    try {
      const { rowCount } = await pool.query(`
        UPDATE boletos SET
          vinculado_extrato  = false,
          extrato_lancamento = NULL,
          status             = CASE
            WHEN vencimento < CURRENT_DATE THEN 'vencido'
            ELSE 'avencer'
          END,
          dt_pagamento       = NULL,
          mes_caixa          = COALESCE(TO_CHAR(vencimento, 'MM/YYYY'), mes_competencia),
          atualizado_em      = NOW()
        WHERE id = $1
      `, [req.params.id]);
      if (!rowCount) return res.status(404).json({ ok: false, erro: 'Boleto não encontrado' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  };
  r.post('/:id/desvincular-extrato', autoPublish('boletos', 'boletos_atualizado'), desvincularExtrato);
  r.post('/desvincular-extrato/:id', autoPublish('boletos', 'boletos_atualizado'), desvincularExtrato);

  r.get('/:id', async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT * FROM boletos WHERE id=$1`, [req.params.id]);
      if (!rows.length) return res.status(404).json({ ok: false, erro: 'Não encontrado' });
      res.json({ ok: true, data: rowToFrontend(rows[0]) });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST / — cria boleto manual ────────────────────────────────────────────
  async function inserirBoleto(req, res, b) {
    if (!b.fornecedor && !b.produto) return res.status(400).json({ ok: false, erro: 'fornecedor ou produto obrigatório' });
    if (!Number.isFinite(Number(b.valor)) || Number(b.valor) <= 0) return res.status(400).json({ ok:false, erro:'Informe um valor maior que zero' });
    if (b.status && !['avencer','pago','vencido','cancelado'].includes(b.status)) return res.status(400).json({ ok:false, erro:'Status inválido' });

    const venc = b.vencimento || null;
    const dtNota = b.dtNota || b.dt_nota || null;
    const dtPag  = b.dtPagamento || b.dt_pagamento || null;

    const mesComp  = b.mesCompetencia || (dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4)
                     : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null);
    const mesCaixa = b.mesCaixa || (dtPag ? dtPag.slice(5,7)+'/'+dtPag.slice(0,4)
                     : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null);

    try {
      const duplicata = await localizarDuplicata(pool, b);
      if (duplicata && !b.permitirDuplicado) {
        return res.status(409).json({ ok:false, erro:'Possível boleto duplicado', duplicataId:duplicata.id });
      }
      const { rows } = await pool.query(`
        INSERT INTO boletos
          (fornecedor,produto,dt_nota,nf,chave_nfe,parcela,total_parcelas,plano,
           vencimento,valor,status,dt_pagamento,observacao,origem,codigo_barras,
           mes_competencia,mes_caixa,usuario_id,cartao_credito,loja_id,atualizado_em)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
        RETURNING id
      `, [
        b.fornecedor||null, b.produto||null, dtNota, b.nf||null, b.chaveNfe||b.chave_nfe||null,
        b.parcela||'1', parseInt(b.totalParcelas||1), b.plano||null,
        venc, parseFloat(b.valor)||0,
        b.status||'avencer', dtPag,
        b.obs||b.observacao||null, b.origem||'manual', b.codigoBarras||null,
        mesComp, mesCaixa, req.user.id, b.cartaoCredito||null, req.user.lojaId,
      ]);
      res.json({ ok: true, id: rows[0].id });
    } catch (e) {
      console.error('[boletos/POST]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  }

  r.post('/', autoPublish('boletos', 'boletos_atualizado'), (req, res) =>
    inserirBoleto(req, res, req.body));
  r.post('/manual', autoPublish('boletos', 'boletos_atualizado'), (req, res) => {
    const { fornecedor, produto, nf, dtNota, vencimento, valor, parcela = 1,
      totalParcelas = 1, plano, obs, cartaoCredito, permitirDuplicado } = req.body || {};
    const dataValida = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
      new Date(d + 'T00:00:00Z').toJSON()?.slice(0,10) === d && !d.startsWith('0000-');
    if (typeof fornecedor !== 'string' || !fornecedor.trim())
      return res.status(400).json({ ok:false, erro:'Informe o fornecedor' });
    if (!dataValida(vencimento) || (dtNota && !dataValida(dtNota)))
      return res.status(400).json({ ok:false, erro:'Confira a data de vencimento e a data da nota' });
    if (!['number','string'].includes(typeof valor) || !/^\d{1,12}(\.\d{1,2})?$/.test(String(valor)) || Number(valor) <= 0)
      return res.status(400).json({ ok:false, erro:'Informe um valor maior que zero, com até duas casas decimais' });
    if (!Number.isInteger(parcela) || !Number.isInteger(totalParcelas) || parcela < 1 || parcela > totalParcelas || totalParcelas > 120)
      return res.status(400).json({ ok:false, erro:'Confira a parcela e o total de parcelas (até 120)' });
    return inserirBoleto(req, res, { fornecedor:fornecedor.trim(), produto, nf,
      dtNota, vencimento, valor, parcela, totalParcelas, plano, obs, cartaoCredito,
      permitirDuplicado:permitirDuplicado === true && podeAlterar(req.user.perfil),
      origem:'manual' });
  });
  r.post('/import-pdf/confirmar', autoPublish('boletos', 'boletos_atualizado'), (req, res) => {
    const { fornecedor, vencimento, valor, plano, codigoBarras } = req.body || {};
    return inserirBoleto(req, res, { fornecedor, vencimento, valor, plano, codigoBarras, origem:'pdf' });
  });

  // ── PUT /:id — atualiza boleto ─────────────────────────────────────────────
  r.put('/:id', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    const b = req.body;
    if (b.valor !== undefined && (!Number.isFinite(Number(b.valor)) || Number(b.valor) <= 0)) return res.status(400).json({ ok:false, erro:'Informe um valor maior que zero' });
    if (b.status && !['avencer','pago','vencido','cancelado'].includes(b.status)) return res.status(400).json({ ok:false, erro:'Status inválido' });
    const dtPag  = b.dtPagamento || b.dt_pagamento || null;
    const dtNota = b.dtNota || b.dt_nota || null;
    const venc   = b.vencimento || null;
    const mesComp  = b.mesCompetencia || (dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4)
                     : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null);
    const mesCaixa = b.mesCaixa || (dtPag ? dtPag.slice(5,7)+'/'+dtPag.slice(0,4)
                     : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null);
    try {
      const duplicata = await localizarDuplicata(pool, b, parseInt(req.params.id));
      if (duplicata && !b.permitirDuplicado) return res.status(409).json({ ok:false, erro:'Possível boleto duplicado', duplicataId:duplicata.id });
      const { rowCount } = await pool.query(`
        UPDATE boletos SET
          fornecedor       = COALESCE($1, fornecedor),
          produto          = COALESCE($2, produto),
          dt_nota          = COALESCE($3, dt_nota),
          nf               = COALESCE($4, nf),
          parcela          = COALESCE($5, parcela),
          total_parcelas   = COALESCE($6, total_parcelas),
          plano            = COALESCE($7, plano),
          vencimento       = COALESCE($8::date, vencimento),
          valor            = COALESCE($9, valor),
          status           = COALESCE($10, status),
          dt_pagamento     = COALESCE($11::date, dt_pagamento),
          observacao       = COALESCE($12, observacao),
          codigo_barras    = COALESCE($13, codigo_barras),
          mes_competencia  = COALESCE($14, mes_competencia),
          mes_caixa        = COALESCE($15, mes_caixa),
          cartao_credito   = $16,
          dt_programado    = $17,
          atualizado_em    = NOW()
        WHERE id = $18
      `, [
        b.fornecedor||null, b.produto||null, dtNota, b.nf||null,
        b.parcela||null, b.totalParcelas?parseInt(b.totalParcelas):null,
        b.plano||null, venc||null,
        b.valor !== undefined ? parseFloat(b.valor) : null,
        b.status||null, dtPag||null,
        b.obs !== undefined ? (b.obs||null) : null,
        b.codigoBarras||null, mesComp||null, mesCaixa||null,
        b.cartaoCredito||null,
        b.dtProgramado !== undefined ? (b.dtProgramado||null) : null,
        req.params.id,
      ]);
      if (!rowCount) return res.status(404).json({ ok: false, erro: 'Não encontrado' });
      res.json({ ok: true });
    } catch (e) {
      console.error('[boletos/PUT]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── PATCH /:id/programar — marcar/desmarcar programação de pagamento ────────
  r.patch('/:id/programar', async (req, res) => {
    const { dtProgramado } = req.body; // null para desmarcar
    const idNum = parseInt(req.params.id);
    try {
      const { rows, rowCount } = await pool.query(
        `UPDATE boletos SET dt_programado=$1, atualizado_em=NOW() WHERE id=$2 RETURNING id, dt_programado`,
        [dtProgramado || null, idNum]
      );
      console.log(`[boletos/programar] id=${idNum} dtProgramado=${dtProgramado} rowCount=${rowCount}`, rows[0] || '(nenhuma linha afetada)');
      if (rowCount === 0) {
        return res.status(404).json({ ok: false, erro: `Boleto id=${idNum} não encontrado — nenhuma linha atualizada` });
      }
      res.json({ ok: true, dt_programado: rows[0].dt_programado });
    } catch (e) {
      console.error('[boletos/programar] erro:', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── DELETE /:id ────────────────────────────────────────────────────────────
  r.delete('/:id', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    try {
      await pool.query(`UPDATE boletos SET status='cancelado', atualizado_em=NOW() WHERE id=$1`, [req.params.id]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /:id/baixa — registra pagamento (alias legado /baixa/:id) ─────────
  const baixarBoleto = async (req, res) => {
    const { dtPagamento, valor, obs } = req.body;
    try {
      if (dtPagamento && !/^\d{4}-\d{2}-\d{2}$/.test(dtPagamento)) {
        return res.status(400).json({ ok:false, erro:'Data de pagamento inválida' });
      }
      const { rows, rowCount } = await pool.query(`
        UPDATE boletos SET
          status='pago',
          dt_pagamento = COALESCE($1::date, CURRENT_DATE),
          mes_caixa    = TO_CHAR(COALESCE($1::date, CURRENT_DATE), 'MM/YYYY'),
          valor        = COALESCE($2, valor),
          observacao   = CASE WHEN NULLIF($3,'') IS NULL THEN observacao
                              WHEN NULLIF(observacao,'') IS NULL THEN $3
                              ELSE observacao || ' | Baixa: ' || $3 END,
          dt_programado= NULL,
          atualizado_em= NOW()
        WHERE id=$4 AND status!='cancelado'
        RETURNING id, dt_pagamento, mes_caixa
      `, [dtPagamento||null, valor !== undefined && valor !== '' ? parseFloat(valor) : null, obs||null, req.params.id]);
      if (!rowCount) return res.status(404).json({ ok:false, erro:'Boleto não encontrado ou cancelado' });
      res.json({ ok: true, data: rows[0] });
    } catch (e) {
      console.error('[boletos/baixa]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  };
  r.post('/:id/baixa', autoPublish('boletos', 'boletos_atualizado'), baixarBoleto);
  r.post('/baixa/:id', autoPublish('boletos', 'boletos_atualizado'), baixarBoleto);

  // Conciliação de uma NF/boleto com um item de fatura de cartão. O registro
  // continua existindo; apenas passa a ser a fonte contábil oficial da compra.
  r.post('/:id/vincular-cartao', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    const { cartao, faturaRef, itemRef, hashItem, mesCaixa } = req.body || {};
    if (!faturaRef || !itemRef || !/^(0[1-9]|1[0-2])\/\d{4}$/.test(String(mesCaixa||''))) {
      return res.status(400).json({ ok:false, erro:'Fatura, item e mês de caixa são obrigatórios' });
    }
    let client;
    try {
      const lojaId=Number(req.user.lojaId);
      client=await pool.connect();await client.query('BEGIN');
      const item=await client.query(`SELECT i.id,i.valor FROM cartao_fatura_itens i
        JOIN cartao_faturas f ON f.id=i.fatura_id
        WHERE i.loja_id=$1 AND f.loja_id=$1 AND f.fatura_id_ref=$2
          AND COALESCE(i.removido,false)=false
          AND CASE WHEN f.fatura_id_ref LIKE 'DRIVE:%' THEN i.valor>0 ELSE i.valor<0 END
          AND (COALESCE(i.dados_json->>'id','ccdb_'||i.id::text)=$3 OR 'cc_caixa_'||i.hash_item=$3 OR i.hash_item=$4)
        FOR UPDATE OF f`,[lojaId,faturaRef,String(itemRef),hashItem||null]);
      if(item.rows.length!==1){await client.query('ROLLBACK');return res.status(404).json({ok:false,erro:'Item da fatura não encontrado nesta loja. Atualize o DRE.'});}
      const nota=await client.query(`SELECT id,valor FROM boletos WHERE id=$1 AND loja_id=$2 AND status!='cancelado' FOR UPDATE`,[req.params.id,lojaId]);
      if(!nota.rows.length){await client.query('ROLLBACK');return res.status(404).json({ok:false,erro:'Nota não encontrada nesta loja ou cancelada'});}
      if(Math.abs(Math.round(Math.abs(Number(item.rows[0].valor))*100)-Math.round(Math.abs(Number(nota.rows[0].valor))*100))>1){
        await client.query('ROLLBACK');return res.status(409).json({ok:false,erro:'O valor da nota/parcela não corresponde ao item do cartão. Selecione a parcela correspondente antes de vincular.'});
      }
      const conflitos=await client.query(`SELECT id FROM boletos WHERE loja_id=$1 AND status!='cancelado'
        AND ((cartao_item_ref=$2 AND id!=$3) OR (id=$3 AND NULLIF(cartao_item_ref,'') IS NOT NULL AND cartao_item_ref!=$2))`,[lojaId,String(itemRef),req.params.id]);
      if(conflitos.rows.length){await client.query('ROLLBACK');return res.status(409).json({ok:false,erro:'A nota ou o item já possui vínculo. Desfaça o vínculo anterior antes de trocar.'});}
      const { rows, rowCount } = await client.query(`
        UPDATE boletos SET
          status_antes_cartao = CASE WHEN cartao_fatura_ref IS NULL THEN status ELSE status_antes_cartao END,
          status              = 'pago',
          cartao_credito      = $1,
          cartao_fatura_ref   = $2,
          cartao_item_ref     = $3,
          mes_caixa           = $4,
          vinculado_extrato   = false,
          extrato_lancamento  = NULL,
          atualizado_em       = NOW()
        WHERE id=$5 AND loja_id=$6 AND status!='cancelado'
        RETURNING id, status, mes_caixa, cartao_credito, cartao_fatura_ref, cartao_item_ref
      `, [cartao||null, faturaRef, itemRef, mesCaixa, req.params.id,lojaId]);
      if (!rowCount){await client.query('ROLLBACK');return res.status(404).json({ ok:false, erro:'Nota não encontrada nesta loja ou cancelada' });}
      await client.query('COMMIT');
      res.json({ ok:true, data:rows[0] });
    } catch (e) {
      if(client)await client.query('ROLLBACK');
      console.error('[boletos/vincular-cartao]', e.message);
      res.status(500).json({ ok:false, erro:'Erro ao vincular boleto à fatura' });
    }finally{client?.release();}
  });

  r.post('/:id/desvincular-cartao', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    try {
      const { rows, rowCount } = await pool.query(`
        UPDATE boletos SET
          status             = COALESCE(NULLIF(status_antes_cartao,''), 'avencer'),
          status_antes_cartao= NULL,
          cartao_credito     = NULL,
          cartao_fatura_ref  = NULL,
          cartao_item_ref    = NULL,
          atualizado_em      = NOW()
        WHERE id=$1 AND loja_id=$2 AND cartao_fatura_ref IS NOT NULL
        RETURNING id, status, mes_caixa
      `, [req.params.id,Number(req.user.lojaId)]);
      if (!rowCount) return res.status(404).json({ ok:false, erro:'Vínculo não encontrado' });
      res.json({ ok:true, data:rows[0] });
    } catch (e) {
      console.error('[boletos/desvincular-cartao]', e.message);
      res.status(500).json({ ok:false, erro:'Erro ao desfazer vínculo com cartão' });
    }
  });

  // ── POST /vincular-extrato/:id — vincula boleto com lançamento OFX ────────
  // Evita duplicação no DRE: quando o extrato tiver o mesmo pagamento
  r.post('/vincular-extrato/:id', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    const { lancamento, data, valor } = req.body;
    try {
      await pool.query(`
        UPDATE boletos SET
          vinculado_extrato   = true,
          extrato_lancamento  = $1,
          dt_pagamento        = COALESCE(dt_pagamento, $2::date),
          status              = 'pago',
          mes_caixa           = TO_CHAR($2::date, 'MM/YYYY'),
          atualizado_em       = NOW()
        WHERE id = $3
      `, [lancamento, data, req.params.id]);
      res.json({ ok: true });
    } catch (e) {
      console.error('[boletos/vincular]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── POST /import-xml — preview da NF-e XML ────────────────────────────────
  r.post('/import-xml', upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });
    try {
      const xml = req.file.buffer.toString('utf8');

      // Parser manual de NF-e (sem biblioteca externa)
      const getTag = (tag, src = xml) => {
        const ns = ['http://www.portalfiscal.inf.br/nfe'];
        for (const n of [...ns, '']) {
          const t = n ? `{${n}}${tag}` : tag;
          const re = new RegExp(`<(?:[\\w:]*:)?${tag}[^>]*>([^<]*)<`, 'i');
          const m = re.exec(src);
          if (m) return m[1].trim();
        }
        return '';
      };

      const emitente   = getTag('xNome');
      const nNF        = getTag('nNF');
      const dhEmi      = getTag('dhEmi');
      const chaveNfe   = (() => { const m = /NFe(\d{44})/.exec(xml)||/chNFe[^>]*>(\d{44})/.exec(xml); return m?m[1]:''; })();
      const vNF        = parseFloat(getTag('vNF') || getTag('vTotTrib') || '0');
      const dtNota     = dhEmi ? dhEmi.slice(0, 10) : '';
      const mesComp    = dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4) : '';

      // ── Parcelas: tenta <cobr/dup>, depois detPag (prazo em dias), depois infCpl, depois parcela única ───────
      const dupBlocks = [...xml.matchAll(/<dup>([\s\S]*?)<\/dup>/gi)];
      let parcelas = [];

      // Helper: detecta condição de pagamento parcelada via <xCond> e <detPag><nDias>
      // Ex.: xCond = "Parcelado 21/28 dias" → calcula vencimentos a partir da dtNota
      const xCond = getTag('xCond');
      const detPagBlocks = [...xml.matchAll(/<detPag>([\s\S]*?)<\/detPag>/gi)];

      // Helper: parseia data no formato DD/MM/YYYY ou YYYY-MM-DD → YYYY-MM-DD
      const parseDateStr = s => {
        if (!s) return '';
        s = s.trim();
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
          const [d,m,y] = s.split('/'); return `${y}-${m}-${d}`;
        }
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
        return '';
      };

      if (dupBlocks.length > 0) {
        // Fonte 1: tag <cobr><dup> — mais confiável
        for (const [, block] of dupBlocks) {
          const nDup  = getTag('nDup', block);
          const dVenc = getTag('dVenc', block);
          const vDup  = parseFloat(getTag('vDup', block) || '0');
          if (vDup > 0) {
            const mesC = dVenc ? dVenc.slice(5,7)+'/'+dVenc.slice(0,4) : mesComp;
            parcelas.push({
              fornecedor:     emitente,
              produto:        '',
              dtNota,
              nf:             nNF,
              chaveNfe,
              parcela:        nDup || String(parcelas.length + 1),
              totalParcelas:  dupBlocks.length,
              vencimento:     dVenc || dtNota,
              valor:          vDup,
              mesCompetencia: mesComp,
              mesCaixa:       mesC,
              status:         'avencer',
              origem:         'nfe',
            });
          }
        }
      }

      // Fonte 1b: detPag com nDias — "Parcelado 21/28 dias" ou similar
      // Usado quando <cobr/dup> está ausente mas <detPag> contém prazos em dias
      if (parcelas.length === 0 && detPagBlocks.length > 0 && dtNota) {
        const baseDate = new Date(dtNota + 'T12:00:00');
        const fromDetPag = [];
        for (const [, block] of detPagBlocks) {
          const tPag  = getTag('tPag', block);   // ex: "15" = boleto
          const vPag  = parseFloat(getTag('vPag', block) || '0');
          const nDias = parseInt(getTag('nDias', block) || '0', 10);
          if (vPag > 0 && nDias > 0) {
            const vencDate = new Date(baseDate);
            vencDate.setDate(vencDate.getDate() + nDias);
            const vencISO = vencDate.toISOString().slice(0, 10);
            fromDetPag.push({ vencISO, vPag, nDias });
          }
        }
        // Validação extra: se xCond indica parcelamento (ex.: "Parcelado") confiar mais
        const isParcelado = /parc|prazo/i.test(xCond);
        if (fromDetPag.length > 0 && (isParcelado || fromDetPag.length > 1)) {
          fromDetPag.forEach((p, i) => {
            const mesC = p.vencISO.slice(5,7)+'/'+p.vencISO.slice(0,4);
            parcelas.push({
              fornecedor:     emitente,
              produto:        '',
              dtNota,
              nf:             nNF,
              chaveNfe,
              parcela:        String(i+1)+'/'+fromDetPag.length,
              totalParcelas:  fromDetPag.length,
              vencimento:     p.vencISO,
              valor:          p.vPag,
              mesCompetencia: mesComp,
              mesCaixa:       mesC,
              status:         'avencer',
              origem:         'nfe',
              origemParcela:  'detPag',
            });
          });
        }
      }

      // Fonte 2: infCpl / infAdFisco — informações complementares
      // Padrões comuns: "VENCTO 20/03/2026 R$ 502,00" ou "PARC 1/2: 20/03/26 R$250,00"
      if (parcelas.length === 0) {
        const infCpl = getTag('infCpl') || getTag('infAdFisco') || '';
        if (infCpl) {
          // Padrão: data seguida de valor (ou valor seguido de data)
          const reVenc = /(?:venc(?:imento)?|vto|parc\.?\s*\d+[^\/]*\/\d+)[:\s.-]*([\d]{2}[\/\-][\d]{2}[\/\-][\d]{2,4})[^\d]*(R\$)?\s*([\d]{1,3}(?:[.,][\d]{3})*(?:[.,][\d]{2}))/gi;
          let m;
          const fromCpl = [];
          while ((m = reVenc.exec(infCpl)) !== null) {
            const dt  = parseDateStr(m[1]);
            const val = parseFloat((m[3]||'0').replace(/\./g,'').replace(',','.'));
            if (dt && val > 0) fromCpl.push({ dt, val });
          }
          if (fromCpl.length > 0) {
            fromCpl.forEach((p, i) => {
              const mesC = p.dt.slice(5,7)+'/'+p.dt.slice(0,4);
              parcelas.push({
                fornecedor:     emitente,
                produto:        '',
                dtNota,
                nf:             nNF,
                chaveNfe,
                parcela:        String(i+1)+'/'+fromCpl.length,
                totalParcelas:  fromCpl.length,
                vencimento:     p.dt,
                valor:          p.val,
                mesCompetencia: mesComp,
                mesCaixa:       mesC,
                status:         'avencer',
                origem:         'nfe',
                origemParcela:  'infCpl',
              });
            });
          }
        }
      }

      // Fonte 3: parcela única com valor total da NF
      if (parcelas.length === 0) {
        parcelas = [{
          fornecedor:     emitente,
          produto:        '',
          dtNota,
          nf:             nNF,
          chaveNfe,
          parcela:        '1',
          totalParcelas:  1,
          vencimento:     dtNota,
          valor:          vNF,
          mesCompetencia: mesComp,
          mesCaixa:       mesComp,
          status:         'avencer',
          origem:         'nfe',
        }];
      }

      if (!emitente && !nNF) {
        return res.status(422).json({ ok: false, erro: 'Arquivo XML inválido ou sem dados de NF-e' });
      }

      res.json({
        ok: true,
        // Campos esperados pelo frontend (boletos.html)
        fornecedor:    emitente,
        nf:            nNF,
        totalParcelas: parcelas.length,
        valorTotal:    vNF,
        preview:       parcelas,   // array — d.preview.map() no frontend
        // Mantém também o formato anterior para compatibilidade
        boletos:       parcelas,
      });
    } catch (e) {
      console.error('[boletos/import-xml]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── POST /import-xml/confirmar — salva as parcelas do preview ─────────────
  r.post('/import-xml/confirmar', autoPublish('boletos', 'boletos_atualizado'), async (req, res) => {
    const { boletos = [] } = req.body || {};
    if (!Array.isArray(boletos) || !boletos.length) return res.status(400).json({ ok: false, erro: 'Nenhum boleto para salvar' });

    if (boletos.some(b => !b || typeof b.fornecedor !== 'string' || !b.fornecedor.trim() || !Number.isFinite(Number(b.valor)) || Number(b.valor) <= 0)) {
      return res.status(400).json({ok:false,erro:'Revise o fornecedor e o valor de todas as parcelas antes de importar'});
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ids = [];
      let duplicados = 0;
      for (const b of boletos) {
        const venc   = b.vencimento || null;
        const dtNota = b.dtNota || b.dt_nota || null;
        const mesComp  = b.mesCompetencia || (dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4)
                         : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null);
        const mesCaixa = b.mesCaixa || mesComp;

        if (await localizarDuplicata(client, b)) { duplicados++; continue; }

        const { rows } = await client.query(`
          INSERT INTO boletos
            (fornecedor,produto,dt_nota,nf,chave_nfe,parcela,total_parcelas,plano,
             vencimento,valor,status,origem,mes_competencia,mes_caixa,usuario_id,loja_id,atualizado_em)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,'avencer','nfe',$11,$12,$13,$14,NOW())
          RETURNING id
        `, [
          b.fornecedor||null, b.produto||null, dtNota, b.nf||null,
          b.chaveNfe||b.chave_nfe||null,
          b.parcela||'1', parseInt(b.totalParcelas||1),
          b.plano||guessPlano(b.fornecedor),
          venc || dtNota || null,   // fallback: usa dtNota se vencimento for null
          parseFloat(b.valor)||0,
          mesComp, mesCaixa, req.user.id, req.user.lojaId,
        ]);
        ids.push(rows[0].id);
      }
      await client.query('COMMIT');

      // Registrar log de importação
      const nfKeys = new Set(boletos.filter(b => b.chaveNfe||b.chave_nfe).map(b => b.chaveNfe||b.chave_nfe));
      const valTotal = boletos.reduce((s,b) => s + parseFloat(b.valor||0), 0);
      pool.query(
        `INSERT INTO boletos_importacoes(tipo,chave_nfe,fornecedor,boletos_gerados,boletos_duplicados,valor_total,usuario_id,usuario_nome)
         VALUES('nfe',$1,$2,$3,$4,$5,$6,$7)`,
        [nfKeys.size===1?[...nfKeys][0]:null, boletos[0]?.fornecedor||null,
         ids.length, duplicados, valTotal, req.user?.id||null, req.user?.nome||null]
      ).catch(() => {});

      // Notifica para atualizar dashboard
      res.json({ ok: true, ids, count: ids.length, duplicados });
    } catch (e) {
      await client.query('ROLLBACK');
      console.error('[boletos/confirmar]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    } finally { client.release(); }
  });

  // ── POST /import-csv — importa planilha de boletos (Controle Boletos) ─────
  r.post('/import-csv', autoPublish('boletos', 'boletos_atualizado'), upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });

    try {
      const XLSX = require('xlsx');
      const wb   = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
      const ws   = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

      // Encontra linha de cabeçalho
      let hIdx = 0;
      for (let i = 0; i < Math.min(rows.length, 10); i++) {
        const l = rows[i].join(' ').toUpperCase();
        if (l.includes('FORNECEDOR') || l.includes('VENCIMENTO') || l.includes('VALOR')) {
          hIdx = i; break;
        }
      }

      const header = rows[hIdx].map(c => String(c).toLowerCase().trim()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
      const ic = nomes => { for (const n of nomes) { const i=header.findIndex(h=>h.includes(n)); if(i>=0)return i; } return -1; };

      const cForn  = ic(['fornecedor','emitente']);
      const cProd  = ic(['produto','descricao','item']);
      const cDtNot = ic(['data nota','dt nota','data_nota','nota']);
      const cNF    = ic(['numero nota','numero_nota','nf','n nota']);
      const cParc  = ic(['parcela']);
      const cPlano = ic(['plano','categoria','plano de contas']);
      const cVenc  = ic(['vencimento','dt venc','data venc']);
      const cDtPag = ic(['pagamento','dt pag','data pag']);
      const cVal   = ic(['valor','total','r$']);

      const parseData = v => {
        if (!v) return null;
        if (v instanceof Date) return v.toISOString().slice(0,10);
        const s = String(v).trim();
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s.split('/').reverse().join('-');
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
        return null;
      };

      const parseVal = v => {
        if (typeof v === 'number') return v;
        const s = String(v).replace(/[^\d,.-]/g,'').trim();
        return Number(s.includes(',') ? s.replace(/\./g,'').replace(',','.') : s) || 0;
      };

      const client = await pool.connect();
      let inseridos=0, duplicados=0, erros=0, valorInserido=0;
      try {
        await client.query('BEGIN');
        for (let i = hIdx+1; i < rows.length; i++) {
          const row = rows[i];
          const forn = cForn>=0?String(row[cForn]||'').trim():'';
          const val  = cVal>=0?parseVal(row[cVal]):0;
          if (!forn && !val) continue;

          const dtNota = parseData(cDtNot>=0?row[cDtNot]:null);
          const venc   = parseData(cVenc>=0?row[cVenc]:null);
          const dtPag  = parseData(cDtPag>=0?row[cDtPag]:null);
          const mesComp  = dtNota ? dtNota.slice(5,7)+'/'+dtNota.slice(0,4)
                           : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null;
          const mesCaixa = dtPag ? dtPag.slice(5,7)+'/'+dtPag.slice(0,4)
                           : venc ? venc.slice(5,7)+'/'+venc.slice(0,4) : null;
          const st = dtPag ? 'pago' : 'avencer';
          const candidato = {
            fornecedor: forn,
            nf: cNF>=0?String(row[cNF]||'').trim():'',
            parcela: cParc>=0?String(row[cParc]||'1').trim():'1',
            vencimento: venc,
            valor: val,
          };

          try {
            if (await localizarDuplicata(client, candidato)) { duplicados++; continue; }
            await client.query(`
              INSERT INTO boletos
                (fornecedor,produto,dt_nota,nf,parcela,plano,vencimento,valor,
                 status,dt_pagamento,origem,mes_competencia,mes_caixa,usuario_id,atualizado_em)
              VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10::date,'csv',$11,$12,$13,NOW())
            `, [
              forn||null,
              cProd>=0?String(row[cProd]||'').trim()||null:null,
              dtNota, cNF>=0?String(row[cNF]||'').trim()||null:null,
              cParc>=0?String(row[cParc]||'1').trim():'1',
              cPlano>=0?String(row[cPlano]||'').trim()||null:null,
              venc||null, val, st, dtPag||null, mesComp, mesCaixa, req.user.id,
            ]);
            inseridos++;
            valorInserido += val;
          } catch (e) { erros++; }
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK'); throw e;
      } finally { client.release(); }

      pool.query(
        `INSERT INTO boletos_importacoes(tipo,nome_arquivo,boletos_gerados,boletos_duplicados,valor_total,usuario_id,usuario_nome)
         VALUES('csv',$1,$2,$3,$4,$5,$6)`,
        [req.file.originalname, inseridos, duplicados, valorInserido, req.user?.id||null, req.user?.nome||null]
      ).catch(() => {});
      res.json({ ok: true, inseridos, duplicados, erros });
    } catch (e) {
      console.error('[boletos/import-csv]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── POST /import-pdf — Extrai boleto de PDF via IA (Anthropic proxy) ─────────
  r.post('/import-pdf', upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        ok: false,
        erro: 'ANTHROPIC_API_KEY não configurada no servidor. Configure a variável de ambiente.',
      });
    }

    try {
      const base64 = req.file.buffer.toString('base64');

      const prompt = `Você é um sistema de extração de dados de boletos bancários brasileiros.
Analise o PDF e extraia os dados do boleto.
Retorne APENAS JSON válido, sem texto adicional, sem markdown.
Formato esperado (objeto único):
{
  "fornecedor": "Nome do beneficiário/credor",
  "cnpj": "CNPJ do beneficiário ou vazio",
  "vencimento": "AAAA-MM-DD",
  "valor": 1234.56,
  "codigoBarras": "linha digitável ou código de barras numérico",
  "obs": "observações relevantes ou número do documento"
}
Se não encontrar dados suficientes, retorne {}.
Datas no formato ISO AAAA-MM-DD. Valores como número decimal sem símbolo.`;

      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 1024,
          messages: [{
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
              { type: 'text', text: prompt },
            ],
          }],
        }),
      });

      const data = await response.json();
      if (data.error) throw new Error(data.error.message);

      const text = (data.content || []).map(c => c.text || '').join('');
      const clean = text.replace(/```json|```/g, '').trim();
      const preview = JSON.parse(clean || '{}');

      if (!preview.fornecedor && !preview.valor) {
        return res.status(422).json({ ok: false, erro: 'Não foi possível extrair dados do PDF.' });
      }

      // Verifica duplicata por código de barras
      let duplicata = false;
      if (preview.codigoBarras) {
        const { rows } = await pool.query(
          `SELECT id FROM boletos WHERE codigo_barras=$1 LIMIT 1`,
          [preview.codigoBarras]
        );
        duplicata = rows.length > 0;
      }

      res.json({ ok: true, preview, duplicata });
    } catch (e) {
      console.error('[boletos/import-pdf]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── POST /nfe-extract-pdf — Extrai NF-e/boletos de PDF via IA (usado pelo nfe_boletos_bombeef.html) ──
  r.post('/nfe-extract-pdf', upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        ok: false,
        erro: 'ANTHROPIC_API_KEY não configurada no servidor. Configure a variável de ambiente no Railway.',
      });
    }

    try {
      const base64 = req.file.buffer.toString('base64');

      const prompt = `Você é um sistema de extração de dados de notas fiscais e boletos brasileiros.
Analise o documento PDF e extraia TODAS as notas fiscais, boletos ou cobranças presentes.
Retorne APENAS JSON válido, sem texto adicional, sem markdown.
Formato esperado (array):
[
  {
    "emitente": "Nome do emitente/fornecedor",
    "cnpj": "CNPJ formatado ou vazio",
    "numero": "Número da NF ou boleto",
    "emissao": "AAAA-MM-DD",
    "vencimento": "AAAA-MM-DD",
    "valor": 1234.56,
    "status": "pendente",
    "obs": "observações relevantes",
    "itens": [{"desc":"descrição","qtd":1,"un":"UN","vunit":100.00,"vtotal":100.00}]
  }
]
Se não encontrar dados suficientes, retorne [].
Datas no formato ISO AAAA-MM-DD. Valores como número decimal.`;

      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 2000,
          messages: [{
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
              { type: 'text', text: prompt },
            ],
          }],
        }),
      });

      const data = await response.json();
      if (data.error) throw new Error(data.error.message);

      const text = (data.content || []).map(c => c.text || '').join('');
      const clean = text.replace(/```json|```/g, '').trim();
      const notas = JSON.parse(clean || '[]');

      res.json({ ok: true, notas: Array.isArray(notas) ? notas : [] });
    } catch (e) {
      console.error('[boletos/nfe-extract-pdf]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  return r;
};
