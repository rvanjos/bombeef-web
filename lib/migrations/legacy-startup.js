'use strict';
// Compatibilidade legada. Não importar lib/db: o executor fornece a conexão.
async function autoMigrate(pool) {
  console.log('[migrate] iniciando migração automática...');

  const addCol = async (table, col, def) => {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${def}`)
      .catch(() => {});
  };

  // Descobre colunas reais da tabela boletos e renomeia se necessário
  const boletosExists = await pool.query(
    `SELECT to_regclass('public.boletos') AS e`
  ).then(r => !!r.rows[0].e).catch(() => false);

  if (boletosExists) {
    const { rows: bCols } = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='boletos'
    `).catch(() => ({ rows: [] }));
    const bColSet = new Set(bCols.map(r => r.column_name));

    // Renomeia colunas do sistema anterior → novo nome
    const renames = [
      ['data_vencimento',   'vencimento'],
      ['dt_vencimento',     'vencimento'],
      ['data_nota',         'dt_nota'],
      ['numero_nota',       'nf'],
      ['nota_fiscal',       'nf'],
      ['data_pagamento',    'dt_pagamento'],
      ['cod_barras',        'codigo_barras'],
      ['num_parcela',       'parcela'],
      ['total_parc',        'total_parcelas'],
      ['plano_contas',      'plano'],
      ['fornecedor_nome',   'fornecedor'],
      ['produto_descricao', 'produto'],
    ];
    for (const [old, novo] of renames) {
      if (bColSet.has(old) && !bColSet.has(novo)) {
        await pool.query(`ALTER TABLE boletos RENAME COLUMN ${old} TO ${novo}`)
          .catch(() => {});
        bColSet.add(novo);
        bColSet.delete(old);
      }
    }

    // Garante todas as colunas necessárias
    const needed = [
      ['frontend_id','INTEGER'], ['fornecedor','TEXT'], ['produto','TEXT'],
      ['dt_nota','TEXT'], ['nf','TEXT'], ['chave_nfe','TEXT'],
      ['parcela',"TEXT DEFAULT '1'"], ['total_parcelas','INTEGER DEFAULT 1'],
      ['plano','TEXT'], ['vencimento','DATE'], ['dt_pagamento','DATE'],
      ['observacao','TEXT'], ['origem',"TEXT DEFAULT 'manual'"],
      ['codigo_barras','TEXT'], ['nf_id','INTEGER'], ['usuario_id','INTEGER'],
      ['mes_competencia','TEXT'], ['mes_caixa','TEXT'],
      ['vinculado_extrato','BOOLEAN DEFAULT false'],
      ['extrato_lancamento','TEXT'], ['atualizado_em','TIMESTAMPTZ DEFAULT NOW()'],
    ];
    for (const [col, def] of needed) await addCol('boletos', col, def);

    // Remove constraints problemáticas
    await pool.query(`ALTER TABLE boletos DROP CONSTRAINT IF EXISTS boletos_status_check`).catch(() => {});
    await pool.query(`ALTER TABLE boletos DROP CONSTRAINT IF EXISTS boletos_origem_check`).catch(() => {});

    // Remove NOT NULL de colunas que podem chegar nulas na importação
    const nullableCols = ['vencimento', 'data_vencimento', 'dt_nota', 'valor', 'fornecedor'];
    for (const col of nullableCols) {
      await pool.query(`ALTER TABLE boletos ALTER COLUMN ${col} DROP NOT NULL`).catch(() => {});
    }

    // Corrige status inválidos
    await pool.query(`
      UPDATE boletos SET status='avencer'
      WHERE status NOT IN ('avencer','pago','vencido','cancelado')
    `).catch(() => {});

    // Popula mes_competencia e mes_caixa
    await pool.query(`
      UPDATE boletos
      SET mes_competencia = TO_CHAR(
        COALESCE(NULLIF(dt_nota,'')::date, vencimento), 'MM/YYYY'
      )
      WHERE mes_competencia IS NULL AND (dt_nota IS NOT NULL OR vencimento IS NOT NULL)
    `).catch(() => {});

    await pool.query(`
      UPDATE boletos
      SET mes_caixa = TO_CHAR(COALESCE(dt_pagamento, vencimento), 'MM/YYYY')
      WHERE mes_caixa IS NULL AND (dt_pagamento IS NOT NULL OR vencimento IS NOT NULL)
    `).catch(() => {});
  }

  // Kits
  await addCol('kits','codigo','TEXT').catch(()=>{});
  await addCol('kits','descricao','TEXT').catch(()=>{});
  await addCol('kits','margem','NUMERIC(5,2) DEFAULT 0').catch(()=>{});
  await addCol('kits','ativo','BOOLEAN DEFAULT true').catch(()=>{});
  await addCol('kit_itens','codigo_produto','TEXT').catch(()=>{});
  await addCol('kit_itens','descricao_produto','TEXT').catch(()=>{});
  await addCol('kit_itens','preco_custo_unitario','NUMERIC(10,4) DEFAULT 0').catch(()=>{});

  // Kits — renomeia colunas legadas (nome_kit→nome, id_kit→id)
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kits' AND column_name='nome_kit')
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kits' AND column_name='nome')
      THEN ALTER TABLE kits RENAME COLUMN nome_kit TO nome;
           RAISE NOTICE '[migrate] kits.nome_kit renomeada para nome'; END IF;

      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kits' AND column_name='id_kit')
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kits' AND column_name='id')
      THEN ALTER TABLE kits RENAME COLUMN id_kit TO id;
           RAISE NOTICE '[migrate] kits.id_kit renomeada para id'; END IF;

      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kit_itens' AND column_name='id_kit')
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='kit_itens' AND column_name='kit_id')
      THEN ALTER TABLE kit_itens RENAME COLUMN id_kit TO kit_id;
           RAISE NOTICE '[migrate] kit_itens.id_kit renomeada para kit_id'; END IF;
    END $$;
  `).catch(e => console.warn('[migrate] kits rename:', e.message));

  // Perdas — garante coluna mes
  await addCol('perdas','mes','TEXT').catch(()=>{});
  await addCol('perdas','motivo',"TEXT DEFAULT 'vencimento'").catch(()=>{});
  await addCol('perdas','qtd_unidades','INTEGER DEFAULT 0').catch(()=>{});
  await addCol('perdas','valor_perda','NUMERIC(10,2) DEFAULT 0').catch(()=>{});
  await pool.query(`
    UPDATE perdas SET mes = TO_CHAR(dt_perda, 'MM/YYYY')
    WHERE mes IS NULL AND dt_perda IS NOT NULL
  `).catch(() => {});

  // Retiradas
  await addCol('retiradas','mes','TEXT').catch(()=>{});
  await addCol('retiradas','valor_total','NUMERIC(10,2) DEFAULT 0').catch(()=>{});
  await pool.query(`
    UPDATE retiradas SET mes = TO_CHAR(dt_retirada, 'MM/YYYY')
    WHERE mes IS NULL AND dt_retirada IS NOT NULL
  `).catch(() => {});

  // DRE sessões
  await addCol('dre_sessoes','atualizado_em','TIMESTAMPTZ DEFAULT NOW()').catch(()=>{});
  await addCol('dre_sessoes','total_lancamentos','INTEGER DEFAULT 0').catch(()=>{});
  await pool.query(`
    UPDATE dre_sessoes
    SET total_lancamentos = COALESCE(jsonb_array_length(dados_json->'transactions'), 0)
    WHERE dados_json IS NOT NULL
      AND (total_lancamentos IS NULL OR total_lancamentos = 0)
  `).catch(() => {});

  // validade_items
  await addCol('validade_items','dias_alerta','INTEGER DEFAULT 7').catch(()=>{});
  await addCol('validade_items','qtd_unidades','INTEGER DEFAULT 1').catch(()=>{});

  // usuarios
  await addCol('usuarios','ultimo_login','TIMESTAMPTZ').catch(()=>{});
  await addCol('usuarios','atualizado_em','TIMESTAMPTZ DEFAULT NOW()').catch(()=>{});

  // ── F1-04: Índices de performance ────────────────────────────────────────
  // CREATE INDEX IF NOT EXISTS — nunca falha, nunca afeta dados existentes
  const addIdx = async (name, table, cols, unique='') => {
    await pool.query(`CREATE ${unique} INDEX IF NOT EXISTS ${name} ON ${table}(${cols})`)
      .catch(e => console.warn(`[migrate] idx ${name}:`, e.message));
  };

  // funcionarios — buscas por ativo e nome
  await addIdx('idx_func_ativo_nome',    'funcionarios',      'ativo, nome');

  // usuarios — login por email
  await addIdx('idx_usr_email',          'usuarios',          'email');

  // kit_campanhas — listagem de campanhas ativas
  await addIdx('idx_kit_camp_ativo',     'kit_campanhas',     'ativo, data_inicio');

  // kit_campanha_slots — JOIN ao listar slots de uma campanha
  await addIdx('idx_kit_slots_camp',     'kit_campanha_slots','campanha_id');

  // kit_pedido_itens — itens de um pedido específico
  await addIdx('idx_kit_pitem_pedido',   'kit_pedido_itens',  'pedido_id, produto_id');

  // kits — listagem de kits ativos
  await addIdx('idx_kits_ativo',         'kits',              'ativo');

  // rh — fichas, apontamentos e pagamentos mensais por funcionário
  await addIdx('idx_rh_fichas_func',     'rh_fichas',         'funcionario_id, mes_ref');
  await addIdx('idx_rh_apont_func',      'rh_apontamentos',   'funcionario_id, mes_ref');
  await addIdx('idx_rh_pgto_func',       'rh_pagamentos',     'funcionario_id, mes_ref');

  // ponto — auditoria e jornada por funcionário
  await addIdx('idx_ponto_audit_func',   'ponto_auditoria',   'funcionario_id, horario_batida');
  await addIdx('idx_ponto_jornada_func', 'ponto_jornada_dia', 'funcionario_id, dia_semana');

  // fiado — vendas, pagamentos e histórico por cliente
  await addIdx('idx_venda_fiado_cli',    'vendas_fiado',      'cliente_id, data_compra');
  await addIdx('idx_pgto_fiado_cli',     'pagamentos_fiado',  'cliente_id, data_pagamento');
  await addIdx('idx_hist_fiado_cli',     'historico_fiado',   'cliente_id');
  await addIdx('idx_cli_tipo',           'clientes_fiado',    'tipo_cliente, ativo');

  // metas — busca por mês
  await addIdx('idx_metas_mes',          'metas',             'mes');

  // fornecedores — busca por CNPJ e razão social
  await addIdx('idx_forn_cnpj',          'fornecedores',      'cnpj_fornecedor');
  await addIdx('idx_forn_nome',          'fornecedores',      'razao_social');

  // ── F1-02: Tabela MOVIMENTOS_ESTOQUE ────────────────────────────────────────
  // CREATE TABLE IF NOT EXISTS — nunca afeta dados existentes
  await pool.query(`
    CREATE TABLE IF NOT EXISTS movimentos_estoque (
      id               SERIAL PRIMARY KEY,
      produto_id       INTEGER NOT NULL REFERENCES produtos(id),
      produto_codigo   TEXT    NOT NULL,
      data_movimento   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tipo_movimento   TEXT    NOT NULL
        CHECK(tipo_movimento IN (
          'ENTRADA_COMPRA','ENTRADA_AJUSTE','VENDA','VENDA_ANALYTICS','PERDA','VALIDADE',
          'KIT_RESERVA','KIT_CANCELAMENTO','KIT_ENTREGA','RETIRADA_FUNCIONARIO',
          'AJUSTE_INVENTARIO','IMPORTACAO_PDV'
        )),
      origem           TEXT,
      origem_id        INTEGER,
      quantidade       NUMERIC(12,3) NOT NULL,
      estoque_anterior NUMERIC(12,3),
      estoque_posterior NUMERIC(12,3),
      usuario_id       INTEGER REFERENCES usuarios(id),
      observacao       TEXT,
      criado_em        TIMESTAMPTZ DEFAULT NOW()
    )
  `).catch(e => console.warn('[migrate] movimentos_estoque:', e.message));

  // Atualiza o CHECK de tipos em bancos já existentes.
  // CREATE TABLE IF NOT EXISTS não altera constraints antigas; por isso
  // removemos apenas a constraint e recriamos sem tocar nos dados.
  await pool.query(`
    ALTER TABLE movimentos_estoque
      DROP CONSTRAINT IF EXISTS movimentos_estoque_tipo_movimento_check;
    ALTER TABLE movimentos_estoque
      ADD CONSTRAINT movimentos_estoque_tipo_movimento_check
      CHECK(tipo_movimento IN (
        'ENTRADA_COMPRA','ENTRADA_AJUSTE','VENDA','VENDA_ANALYTICS','PERDA','VALIDADE',
        'KIT_RESERVA','KIT_CANCELAMENTO','KIT_ENTREGA','RETIRADA_FUNCIONARIO',
        'AJUSTE_INVENTARIO','IMPORTACAO_PDV'
      )) NOT VALID;
  `).catch(e => console.warn('[migrate] movimentos_estoque_tipo_movimento_check:', e.message));

  // Índices da nova tabela
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mov_produto
    ON movimentos_estoque(produto_id, data_movimento DESC)`)
    .catch(e => console.warn('[migrate] idx_mov_produto:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mov_tipo
    ON movimentos_estoque(tipo_movimento)`)
    .catch(e => console.warn('[migrate] idx_mov_tipo:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mov_origem
    ON movimentos_estoque(origem, origem_id)`)
    .catch(e => console.warn('[migrate] idx_mov_origem:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mov_data
    ON movimentos_estoque(data_movimento DESC)`)
    .catch(e => console.warn('[migrate] idx_mov_data:', e.message));

  // ── F1-05: Campos estoque_minimo e usa_validade em produtos ────────────────
  // ADD COLUMN IF NOT EXISTS — não afeta dados existentes
  // DEFAULT garante valor para todos os registros já existentes no banco
  await addCol('produtos', 'estoque_minimo', 'NUMERIC(12,3) DEFAULT 0');
  await addCol('produtos', 'usa_validade',   'BOOLEAN DEFAULT true');
  await addCol('produtos', 'curva_abc',       'TEXT').catch(()=>{});             // F2-12
  await addCol('produtos', 'curva_abc_valor', 'NUMERIC(14,2)').catch(()=>{});   // F2-12
  await addCol('produtos', 'curva_abc_em',    'TIMESTAMPTZ').catch(()=>{});     // F2-12

  console.log('[migrate] ✅ migração automática concluída');
}


module.exports={autoMigrate};
