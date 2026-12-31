/**
 * routes/fiado.js — Controle de Vendas Fiado / Contas de Clientes
 * Bom Beef Valinhos — AR Boutique de Carnes LTDA
 */
const express = require('express');
const autenticar = require('../middleware/auth');
const correcaoPagamento=require('../lib/fiado-correcao-pagamento');
const { distribuirPagamento, centavos } = require('../lib/fiado-pagamento');
const estruturasFiado=new WeakMap();

module.exports = function(pool, app) {
  const r = express.Router();
  r.use(autenticar());
  const permitir = (chave, perfisPadrao=[]) => async (req, res, next) => {
    if(req.user?.perfil==='gerente_operacional')return req.user.permissoes?.[chave]===true?next():res.status(403).json({ok:false,erro:'Sem permissão nesta loja.'});
    if (req.user?.perfil === 'admin' || perfisPadrao.includes(req.user?.perfil)) return next();
    try {
      const { rows } = await pool.query(
        `SELECT COALESCE(permissoes,'{}'::jsonb) AS permissoes FROM usuarios WHERE id=$1 AND ativo=true`,
        [req.user?.id]
      );
      if (rows[0]?.permissoes?.[chave] === true) return next();
      return res.status(403).json({ ok:false, erro:'Usuário sem permissão para esta operação.' });
    } catch (e) { return res.status(500).json({ ok:false, erro:'Não foi possível validar a permissão.' }); }
  };
  // BB-SSE-AUTOPUBLISH — avisa os outros modulos quando algo muda aqui.
  // Roda em todas as rotas, mas so publica em mutacao bem-sucedida.
  const _pub = (c, d) => { try { app?.locals?.ssePublish?.(c, d); } catch(_) {} };
  r.use((req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok !== false && ['POST','PUT','DELETE','PATCH'].includes(req.method)) {
        _pub('fiado', { type: 'fiado_atualizado' });
      }
      return orig(body);
    };
    next();
  });


  // ── Init tabelas ───────────────────────────────────────────────────────────
  async function initTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clientes_fiado (
        id                SERIAL PRIMARY KEY,
        nome              TEXT NOT NULL,
        telefone          TEXT,
        tipo_cliente      TEXT NOT NULL DEFAULT 'normal' CHECK(tipo_cliente IN('normal','especial','socio','funcionario')),
        funcionario_id    INTEGER,
        desconto_pct      NUMERIC(5,2) DEFAULT 0,
        limite_credito    NUMERIC(12,2),
        status            TEXT NOT NULL DEFAULT 'ativo' CHECK(status IN('ativo','inativo')),
        observacoes       TEXT,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS vendas_fiado (
        id                SERIAL PRIMARY KEY,
        cliente_id        INTEGER NOT NULL REFERENCES clientes_fiado(id),
        data_compra       DATE NOT NULL DEFAULT CURRENT_DATE,
        subtotal_venda    NUMERIC(12,2) DEFAULT 0,
        desconto_total    NUMERIC(12,2) DEFAULT 0,
        total_final       NUMERIC(12,2) DEFAULT 0,
        saldo_restante    NUMERIC(12,2) DEFAULT 0,
        status            TEXT NOT NULL DEFAULT 'aberto' CHECK(status IN('aberto','parcial','pago','aguardando','reprovado','cancelado')),
        precisa_aprovacao BOOLEAN DEFAULT FALSE,
        aprovado_por      TEXT,
        aprovado_em       TIMESTAMPTZ,
        motivo_reprovacao TEXT,
        observacoes       TEXT,
        usuario_resp      TEXT,
        baixa_pdv         BOOLEAN DEFAULT FALSE,
        dt_baixa_pdv      DATE,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS itens_venda_fiado (
        id                SERIAL PRIMARY KEY,
        venda_id          INTEGER NOT NULL REFERENCES vendas_fiado(id) ON DELETE CASCADE,
        codigo_produto    TEXT,
        nome_produto      TEXT NOT NULL,
        quantidade        NUMERIC(10,3) NOT NULL DEFAULT 1,
        valor_unit_venda  NUMERIC(12,2) NOT NULL DEFAULT 0,
        valor_unit_custo  NUMERIC(12,2) DEFAULT 0,
        desconto_pct      NUMERIC(5,2) DEFAULT 0,
        valor_final_item  NUMERIC(12,2) NOT NULL DEFAULT 0,
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pagamentos_fiado (
        id                SERIAL PRIMARY KEY,
        cliente_id        INTEGER NOT NULL REFERENCES clientes_fiado(id),
        data_pagamento    DATE NOT NULL DEFAULT CURRENT_DATE,
        valor_pago        NUMERIC(12,2) NOT NULL,
        forma_pagamento   TEXT NOT NULL DEFAULT 'dinheiro',
        observacoes       TEXT,
        usuario_resp      TEXT,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pagamento_venda_fiado (
        id                SERIAL PRIMARY KEY,
        pagamento_id      INTEGER NOT NULL REFERENCES pagamentos_fiado(id),
        venda_id          INTEGER NOT NULL REFERENCES vendas_fiado(id),
        valor_abatido     NUMERIC(12,2) NOT NULL,
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    await pool.query(`ALTER TABLE clientes_fiado ADD COLUMN IF NOT EXISTS credito_saldo NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS credito_gerado NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS credito_utilizado NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS usuario_id INTEGER`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS idempotencia TEXT`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS requisicao JSONB`);
    await pool.query(`ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS versao INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE pagamento_venda_fiado ADD COLUMN IF NOT EXISTS revisao INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS fiado_pagamento_revisoes(
      id BIGSERIAL PRIMARY KEY,pagamento_id INTEGER NOT NULL REFERENCES pagamentos_fiado(id),loja_id INTEGER NOT NULL REFERENCES lojas(id),versao INTEGER NOT NULL,
      idempotencia TEXT NOT NULL,requisicao JSONB NOT NULL,antes JSONB NOT NULL,depois JSONB NOT NULL,motivo TEXT NOT NULL,usuario_id INTEGER NOT NULL,usuario_nome TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),UNIQUE(loja_id,idempotencia),UNIQUE(pagamento_id,versao))`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_fiado_pagamento_requisicao ON pagamentos_fiado(loja_id,idempotencia) WHERE idempotencia IS NOT NULL`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS historico_fiado (
        id                SERIAL PRIMARY KEY,
        cliente_id        INTEGER REFERENCES clientes_fiado(id),
        venda_id          INTEGER REFERENCES vendas_fiado(id),
        pagamento_id      INTEGER REFERENCES pagamentos_fiado(id),
        tipo_evento       TEXT NOT NULL,
        descricao         TEXT,
        usuario           TEXT,
        data_evento       TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});
  }
  let estruturaPronta=estruturasFiado.get(pool);
  if(!estruturaPronta){estruturaPronta=initTables().then(()=>null,e=>e);estruturasFiado.set(pool,estruturaPronta);}
  r.use(async (req,res,next) => {
    const erro = await estruturaPronta;
    if (erro) return res.status(503).json({ok:false,erro:'Estrutura de crédito indisponível. Tente novamente após a atualização.'});
    next();
  });

  // Helper: registrar histórico
  async function log(cliente_id, tipo, desc, usuario, venda_id=null, pag_id=null) {
    await pool.query(
      `INSERT INTO historico_fiado(cliente_id,venda_id,pagamento_id,tipo_evento,descricao,usuario)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [cliente_id, venda_id, pag_id, tipo, desc, usuario]
    ).catch(()=>{});
  }

  // Helper: recalcular saldo do cliente
  async function recalcSaldo(cliente_id) {
    const { rows } = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN v.status IN('aberto','parcial') THEN v.saldo_restante ELSE 0 END),0) AS saldo_aberto
      FROM vendas_fiado v
      WHERE v.cliente_id=$1 AND v.status NOT IN('cancelado','reprovado','aguardando')
    `, [cliente_id]);
    return parseFloat(rows[0]?.saldo_aberto || 0);
  }

  // ── MIGRAÇÃO: retiradas → clientes_fiado ──────────────────────────────────
  async function migrarRetiradas() {
    try {
      // Garante coluna funcionario_id
      await pool.query(`ALTER TABLE clientes_fiado ADD COLUMN IF NOT EXISTS funcionario_id INTEGER`).catch(()=>{});
      // Garantir unicidade de funcionario_id para evitar duplicatas
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_clientes_fiado_loja_func ON clientes_fiado(loja_id,funcionario_id) WHERE funcionario_id IS NOT NULL`).catch(()=>{});
      // Remover duplicatas existentes (manter o de menor id)
      await pool.query(`
        DELETE FROM clientes_fiado a
        WHERE a.funcionario_id IS NOT NULL
          AND a.id > (SELECT MIN(b.id) FROM clientes_fiado b WHERE b.funcionario_id=a.funcionario_id)
      `).catch(()=>{});
      // Cria clientes para funcionários que ainda não existem
      const { rows: funcs } = await pool.query(`SELECT f.id, f.nome FROM funcionarios f WHERE f.ativo=true`).catch(()=>({rows:[]})); // F2-13: rh_funcionarios → funcionarios
      for (const f of funcs) {
        await pool.query(`
          INSERT INTO clientes_fiado(nome, tipo_cliente, funcionario_id, status)
          VALUES($1, 'funcionario', $2, 'ativo')
          ON CONFLICT (loja_id, funcionario_id) WHERE funcionario_id IS NOT NULL DO NOTHING
        `, [f.nome, f.id]).catch(()=>{});
      }
      // Migra retiradas existentes para vendas_fiado
      const { rows: rets } = await pool.query(`
        SELECT r.*, f.nome AS func_nome,
          (SELECT cf.id FROM clientes_fiado cf WHERE cf.funcionario_id=r.funcionario_id AND cf.tipo_cliente='funcionario' LIMIT 1) AS cliente_id
        FROM retiradas r
        JOIN funcionarios f ON f.id=r.funcionario_id -- F2-13
        WHERE r.funcionario_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM vendas_fiado vf
            WHERE vf.observacoes LIKE '%ret_id:'||r.id||'%'
          )
        LIMIT 500
      `).catch(()=>({rows:[]}));
      let migradas = 0;
      for (const r of rets) {
        if (!r.cliente_id) continue;
        const total = parseFloat(r.valor_total||0) || parseFloat(r.preco_unitario||0)*parseFloat(r.qtd||1);
        if (total <= 0) continue;
        const { rows: [v] } = await pool.query(`
          INSERT INTO vendas_fiado(cliente_id, data_compra, subtotal_venda, desconto_total, total_final, saldo_restante, status, observacoes, usuario_resp)
          VALUES($1,$2,$3,0,$3,$3,'aberto',$4,'Migrado de Retiradas')
          RETURNING id
        `, [r.cliente_id, r.dt_retirada||new Date().toISOString().slice(0,10), total.toFixed(2), `ret_id:${r.id}`]).catch(()=>null);
        if (v) {
          await pool.query(`
            INSERT INTO itens_venda_fiado(venda_id, codigo_produto, nome_produto, quantidade, valor_unit_venda, valor_unit_custo, desconto_pct, valor_final_item)
            VALUES($1,$2,$3,$4,$5,$5,0,$6)
          `, [v.id, null, r.descricao, r.qtd||1, parseFloat(r.preco_unitario||0).toFixed(2), total.toFixed(2)]).catch(()=>{});
          migradas++;
        }
      }
      if (migradas > 0) console.log(`[fiado] ${migradas} retirada(s) migrada(s) para Compras Pendentes`);
    } catch(e) { console.error('[migrarRetiradas]', e.message); }
  }
  // DESATIVADO (ago/2026): funcionarios agora vivem so no modulo Retiradas.
  // Isto rodava 3s depois de CADA start do servidor — e como fiado.js e montado
  // duas vezes (/api/fiado e /api/compras_pendentes), rodava 2x por deploy.
  // O ON CONFLICT nao protegia porque o indice unico e parcial
  // (WHERE funcionario_id IS NOT NULL) e as linhas criadas ficavam com esse
  // campo nulo — resultado: ~770 cadastros repetidos em clientes_fiado.
  // A funcao fica no codigo para consulta/reuso, mas nao roda mais sozinha.
  // setTimeout(migrarRetiradas, 3000);

  // ── CLIENTES ───────────────────────────────────────────────────────────────
  // Sincroniza funcionários como clientes tipo 'funcionario'
  r.post('/sync-funcionarios', permitir('fiado_administrar'), async (req, res) => {
    try {
      const { rows: funcs } = await pool.query(`SELECT id, nome FROM funcionarios WHERE ativo=true`); // F2-13
      let criados = 0;
      for (const f of funcs) {
        const existing = await pool.query(`SELECT id FROM clientes_fiado WHERE funcionario_id=$1`, [f.id]);
        if (!existing.rows.length) {
          await pool.query(`INSERT INTO clientes_fiado(nome,tipo_cliente,funcionario_id,status) VALUES($1,'funcionario',$2,'ativo')`, [f.nome, f.id]);
          criados++;
        }
      }
      res.json({ ok:true, criados });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // Deduplicar clientes_fiado funcionários por nome (manter o que tem mais vendas ou menor id)
  r.post('/dedup-funcionarios', permitir('fiado_administrar'), async (req, res) => {
    try {
      // Para cada nome duplicado de funcionario, manter o id com mais vendas (ou menor id), remover os outros
      const { rows: dups } = await pool.query(`
        SELECT nome, COUNT(*) as qtd
        FROM clientes_fiado
        WHERE tipo_cliente = 'funcionario'
        GROUP BY nome
        HAVING COUNT(*) > 1
      `);
      let removidos = 0;
      for (const d of dups) {
        // Pegar todos os ids desse nome, ordenados: primeiro o que tem funcionario_id, depois por mais vendas, depois menor id
        const { rows: ids } = await pool.query(`
          SELECT c.id,
            (SELECT COUNT(*) FROM vendas_fiado v WHERE v.cliente_id=c.id) AS nvend,
            c.funcionario_id
          FROM clientes_fiado c
          WHERE c.nome=$1 AND c.tipo_cliente='funcionario'
          ORDER BY (c.funcionario_id IS NOT NULL) DESC, nvend DESC, c.id ASC
        `, [d.nome]);
        const manter = ids[0].id;
        const excluir = ids.slice(1).map(r => r.id);
        for (const eid of excluir) {
          // Reatribuir todas as referências para o registro principal antes de deletar
          await pool.query(`UPDATE vendas_fiado SET cliente_id=$1 WHERE cliente_id=$2`, [manter, eid]);
          await pool.query(`UPDATE pagamentos_fiado SET cliente_id=$1 WHERE cliente_id=$2`, [manter, eid]);
          // historico_fiado tem FK nullable — reatribuir ou nullar
          await pool.query(`UPDATE historico_fiado SET cliente_id=$1 WHERE cliente_id=$2`, [manter, eid]).catch(()=>{});
          await pool.query(`DELETE FROM clientes_fiado WHERE id=$1`, [eid]);
          removidos++;
        }
      }
      res.json({ ok: true, removidos, msg: `${removidos} registro(s) duplicado(s) removido(s).` });
    } catch(e) {
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  r.get('/clientes', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT c.*,
          COALESCE(antigo.saldo,0) AS saldo_mais_30_dias,
          antigo.dias AS dias_em_aberto,
          COALESCE((SELECT SUM(v.saldo_restante) FROM vendas_fiado v
            WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id AND v.status IN('aberto','parcial')),0) AS saldo_aberto,
          COALESCE((SELECT SUM(v.total_final) FROM vendas_fiado v
            WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id AND EXTRACT(MONTH FROM v.data_compra)=EXTRACT(MONTH FROM NOW())
            AND EXTRACT(YEAR FROM v.data_compra)=EXTRACT(YEAR FROM NOW())
            AND v.status NOT IN('cancelado','reprovado')),0) AS comprado_mes,
          (SELECT MAX(p.data_pagamento) FROM pagamentos_fiado p WHERE p.cliente_id=c.id AND p.loja_id=c.loja_id) AS ultimo_pagamento,
          (SELECT MAX(v.data_compra) FROM vendas_fiado v WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id
            AND v.status NOT IN('cancelado','reprovado')) AS ultima_compra,
          (SELECT COUNT(*) FROM vendas_fiado v WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id
            AND v.status='aguardando') AS vendas_pendentes
        FROM clientes_fiado c
        LEFT JOIN LATERAL (
          SELECT SUM(v.saldo_restante) AS saldo,
                 (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - MIN(v.data_compra) AS dias
          FROM vendas_fiado v
          WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id
            AND v.status IN ('aberto','parcial') AND v.saldo_restante>0
            AND v.data_compra < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - 30
        ) antigo ON true
        WHERE c.tipo_cliente <> 'funcionario' AND c.loja_id=$1
        ORDER BY c.nome
      `,[req.user.lojaId]);
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // Somente prepara mensagem, sem envio, lançamento de pagamento ou alteração de saldo.
  r.get('/clientes/:id/cobranca-whatsapp',async(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    const {podeCobrarFiado,prepararCobrancaFiado}=require('../lib/comunicacao-whatsapp');
    if(!podeCobrarFiado(req.user))return res.status(403).json({ok:false,erro:'Sem permissão para preparar cobranças nesta loja.'});
    const id=Number(req.params.id),loja=Number(req.user.lojaId);
    if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(loja)||loja<=0)return res.status(400).json({ok:false,erro:'Cliente ou unidade inválida.'});
    try{
      const {rows:[c]}=await pool.query(`
        SELECT c.id,c.nome,c.telefone,l.nome AS loja_nome,
          COALESCE(SUM(v.saldo_restante),0) AS saldo,
          COALESCE(SUM(v.saldo_restante) FILTER(WHERE v.data_compra < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date-30),0) AS saldo_mais_30_dias,
          COUNT(v.id)::int AS compras
        FROM clientes_fiado c JOIN lojas l ON l.id=c.loja_id
        LEFT JOIN vendas_fiado v ON v.cliente_id=c.id AND v.loja_id=c.loja_id
          AND v.status IN ('aberto','parcial') AND v.saldo_restante>0
        WHERE c.id=$1 AND c.loja_id=$2 AND c.tipo_cliente<>'funcionario'
        GROUP BY c.id,c.nome,c.telefone,l.nome`,[id,loja]);
      if(!c)return res.status(404).json({ok:false,erro:'Cliente não encontrado nesta loja.'});
      const saldo=centavos(c.saldo);
      if(!Number.isSafeInteger(saldo)||saldo<=0)return res.status(409).json({ok:false,erro:'Cliente sem saldo em aberto para cobrança.'});
      const envio=prepararCobrancaFiado({telefone:c.telefone,nome:c.nome,loja:c.loja_nome,saldoCentavos:saldo});
      if(!envio)return res.status(422).json({ok:false,erro:'Confira o telefone brasileiro cadastrado e os dados do cliente.'});
      return res.json({ok:true,data:{cliente_id:id,nome:c.nome,loja:c.loja_nome,saldo:saldo/100,saldo_mais_30_dias:Number(c.saldo_mais_30_dias),compras:Number(c.compras),consultado_em:new Date().toISOString(),...envio}});
    }catch(e){console.error('[fiado/cobranca-whatsapp]',e.code||'falha');return res.status(500).json({ok:false,erro:'Não foi possível consultar o saldo atualizado.'});}
  });

  r.get('/clientes/:id', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT c.*,
          COALESCE((SELECT SUM(v.saldo_restante) FROM vendas_fiado v
            WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id AND v.status IN('aberto','parcial')),0) AS saldo_aberto,
          COALESCE((SELECT SUM(v.total_final) FROM vendas_fiado v
            WHERE v.cliente_id=c.id AND v.loja_id=c.loja_id AND v.status NOT IN('cancelado','reprovado')),0) AS total_comprado,
          COALESCE((SELECT SUM(p.valor_pago) FROM pagamentos_fiado p WHERE p.cliente_id=c.id AND p.loja_id=c.loja_id),0) AS total_pago
        FROM clientes_fiado c WHERE c.id=$1 AND c.loja_id=$2 AND c.tipo_cliente <> 'funcionario'
      `, [parseInt(req.params.id),req.user.lojaId]);
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.post('/clientes', permitir('fiado_clientes',['gestor','gerente_operacional']), async (req, res) => {
    const { nome, telefone, tipo_cliente='normal', desconto_pct=0, limite_credito, status='ativo', observacoes } = req.body;
    if (!nome?.trim()) return res.status(400).json({ ok:false, erro:'Nome obrigatório' });
    if (tipo_cliente === 'funcionario') return res.status(409).json({ ok:false, erro:'Funcionários devem ser cadastrados e movimentados no módulo Retiradas.' });
    try {
      const { rows } = await pool.query(
        `INSERT INTO clientes_fiado(nome,telefone,tipo_cliente,desconto_pct,limite_credito,status,observacoes,loja_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [nome.trim(), telefone||null, tipo_cliente, desconto_pct||0, limite_credito||null, status, observacoes||null,req.user.lojaId]
      );
      await log(rows[0].id, 'cadastro_criado', `Cliente "${nome}" cadastrado`, req.user?.nome);
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.put('/clientes/:id', permitir('fiado_clientes',['gestor','gerente_operacional']), async (req, res) => {
    const { nome, telefone, tipo_cliente, desconto_pct, limite_credito, status, observacoes } = req.body;
    try {
      const { rows } = await pool.query(
        `UPDATE clientes_fiado SET nome=$1,telefone=$2,tipo_cliente=$3,desconto_pct=$4,
         limite_credito=$5,status=$6,observacoes=$7,updated_at=NOW()
         WHERE id=$8 AND loja_id=$9 AND tipo_cliente<>'funcionario' RETURNING *`,
        [nome, telefone||null, tipo_cliente, desconto_pct||0, limite_credito||null, status, observacoes||null, parseInt(req.params.id),req.user.lojaId]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
      await log(rows[0].id, 'cliente_editado', `Dados do cliente atualizados`, req.user?.nome);
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── VENDAS ─────────────────────────────────────────────────────────────────
  r.get('/vendas', async (req, res) => {
    const { cliente_id, status } = req.query;
    try {
      let where = `WHERE c.tipo_cliente <> 'funcionario'`;
      const params = [];
      if (cliente_id) { params.push(cliente_id); where += ` AND v.cliente_id=$${params.length}`; }
      if (status)     { params.push(status);      where += ` AND v.status=$${params.length}`; }
      const { rows } = await pool.query(`
        SELECT v.*, c.nome AS cliente_nome, c.tipo_cliente, c.telefone,
          (SELECT json_agg(i ORDER BY i.id) FROM itens_venda_fiado i WHERE i.venda_id=v.id) AS itens
        FROM vendas_fiado v JOIN clientes_fiado c ON c.id=v.cliente_id
        ${where} ORDER BY v.data_compra DESC, v.id DESC LIMIT 2000
      `, params);
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.post('/vendas', permitir('fiado_lancar',['gestor','gerente_operacional','caixa']), async (req, res) => {
    const { cliente_id, data_compra, itens=[], observacoes } = req.body;
    if (!cliente_id || !itens.length) return res.status(400).json({ ok:false, erro:'cliente e itens obrigatórios' });
    const cli = await pool.query(`SELECT * FROM clientes_fiado WHERE id=$1 AND tipo_cliente <> 'funcionario'`, [cliente_id]);
    if (!cli.rows.length) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
    const c = cli.rows[0];
    if (c.status !== 'ativo') return res.status(400).json({ ok:false, erro:'Cliente inativo' });

    const usuario = req.user?.nome || 'Sistema';
    const precisa = c.tipo_cliente === 'socio';

    // Calcula totais
    let subtotal=0, desconto_total=0, total_final=0;
    for (const item of itens) {
      const vUnit = parseFloat(item.valor_unit_venda||0);
      const desc  = c.tipo_cliente==='especial' ? parseFloat(c.desconto_pct||0) : parseFloat(item.desconto_pct||0);
      const final = c.tipo_cliente==='socio'
        ? parseFloat(item.valor_unit_custo||0) * parseFloat(item.quantidade||1)
        : vUnit * parseFloat(item.quantidade||1) * (1 - desc/100);
      subtotal     += vUnit * parseFloat(item.quantidade||1);
      desconto_total += (vUnit * parseFloat(item.quantidade||1)) - final;
      total_final  += final;
      item._final   = final;
      item._desc    = desc;
    }

    // Validar limite
    const saldoAtual = await recalcSaldo(cliente_id);
    if (c.limite_credito && !precisa) {
      if (saldoAtual + total_final > parseFloat(c.limite_credito)) {
        const config = await pool.query(`SELECT valor FROM config WHERE chave='fiado_bloquear_limite'`).catch(()=>({rows:[]}));
        if (config.rows[0]?.valor === 'true') {
          return res.status(400).json({ ok:false, erro:`Limite de crédito excedido. Saldo atual: R$ ${saldoAtual.toFixed(2)}, Limite: R$ ${parseFloat(c.limite_credito).toFixed(2)}`, limite_excedido:true });
        }
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const status = precisa ? 'aguardando' : 'aberto';
      const { rows: [venda] } = await client.query(
        `INSERT INTO vendas_fiado(cliente_id,data_compra,subtotal_venda,desconto_total,total_final,saldo_restante,status,precisa_aprovacao,observacoes,usuario_resp)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [cliente_id, data_compra||new Date().toISOString().slice(0,10),
         subtotal.toFixed(2), desconto_total.toFixed(2), total_final.toFixed(2),
         precisa ? 0 : total_final.toFixed(2),
         status, precisa, observacoes||null, usuario]
      );
      for (const item of itens) {
        await client.query(
          `INSERT INTO itens_venda_fiado(venda_id,codigo_produto,nome_produto,quantidade,valor_unit_venda,valor_unit_custo,desconto_pct,valor_final_item)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [venda.id, item.codigo_produto||null, item.nome_produto, item.quantidade,
           item.valor_unit_venda||0, item.valor_unit_custo||0, item._desc||0, item._final.toFixed(2)]
        );
      }
      await client.query('COMMIT');
      const desc = precisa
        ? `Venda R$ ${total_final.toFixed(2)} aguardando aprovação (sócio)`
        : `Venda R$ ${total_final.toFixed(2)} lançada`;
      await log(cliente_id, precisa?'venda_aguardando':'venda_lancada', desc, usuario, venda.id);
      res.json({ ok:true, data:venda, aviso: c.limite_credito && (saldoAtual+total_final)>parseFloat(c.limite_credito) ? 'Limite excedido' : null });
    } catch(e) { await client.query('ROLLBACK'); res.status(500).json({ ok:false, erro:e.message }); }
    finally { client.release(); }
  });

  // ── PUT /vendas/:id/editar — editar itens/preços de venda aberta/parcial ──
  r.put('/vendas/:id/editar', permitir('fiado_editar',['gestor','gerente_operacional']), async (req, res) => {
    const { itens, observacoes } = req.body;
    if (!Array.isArray(itens) || !itens.length || itens.some(i=>!i||typeof i.nome_produto!=='string'||!i.nome_produto.trim()||!Number.isFinite(Number(i.quantidade))||Number(i.quantidade)<=0||[i.valor_unit_venda,i.valor_unit_custo,i.desconto_pct].some(n=>!Number.isFinite(Number(n??0))||Number(n??0)<0)||Number(i.desconto_pct||0)>100)) return res.status(400).json({ ok:false, erro:'itens obrigatórios' });

    const loja=req.user?.lojaId;
    let client, concluido=false;
    try {
      client=await pool.connect();
      await client.query('BEGIN');
      // Só permite editar vendas abertas ou parcialmente pagas
      const { rows: [venda] } = await client.query(
        `SELECT v.*, c.tipo_cliente, c.desconto_pct AS desc_cliente, c.nome AS cliente_nome
         FROM vendas_fiado v JOIN clientes_fiado c ON c.id=v.cliente_id AND c.loja_id=v.loja_id WHERE v.id=$1 AND v.loja_id=$2 FOR UPDATE OF v`,
        [parseInt(req.params.id),loja]
      );
      if (!venda) return res.status(404).json({ ok:false, erro:'Venda não encontrada' });
      if (!['aberto','parcial','aguardando'].includes(venda.status)) {
        return res.status(400).json({ ok:false, erro:`Não é possível editar venda com status "${venda.status}". Apenas vendas em aberto, parciais ou aguardando aprovação podem ser editadas.` });
      }

      // Recalcular totais com os novos itens
      const c = { tipo_cliente: venda.tipo_cliente, desconto_pct: venda.desc_cliente };
      let subtotal=0, desconto_total=0, total_final=0;
      for (const item of itens) {
        const vUnit = parseFloat(item.valor_unit_venda||0);
        const desc  = c.tipo_cliente==='especial'
          ? parseFloat(c.desconto_pct||0)
          : parseFloat(item.desconto_pct||0);
        const final = c.tipo_cliente==='socio'
          ? parseFloat(item.valor_unit_custo||0) * parseFloat(item.quantidade||1)
          : vUnit * parseFloat(item.quantidade||1) * (1 - desc/100);
        subtotal      += vUnit * parseFloat(item.quantidade||1);
        desconto_total += (vUnit * parseFloat(item.quantidade||1)) - final;
        total_final   += final;
        item._final = final;
        item._desc  = desc;
      }

      // Preservar valor já pago — saldo restante = novo total - já pago
      const ja_pago = parseFloat(venda.total_final||0) - parseFloat(venda.saldo_restante||0);
      if (total_final + 0.005 < ja_pago) {
        return res.status(409).json({
          ok:false,
          erro:`O novo total não pode ser menor que o valor já pago (R$ ${ja_pago.toFixed(2)}). Faça o ajuste financeiro antes de editar a venda.`
        });
      }
      const novo_saldo = Math.max(0, total_final - ja_pago);

      const status=venda.status==='aguardando'?'aguardando':centavos(novo_saldo)===0?'pago':centavos(ja_pago)>0?'parcial':'aberto';
        // Atualizar cabeçalho da venda
        await client.query(
          `UPDATE vendas_fiado SET
             subtotal_venda=$1, desconto_total=$2, total_final=$3, saldo_restante=$4,
             observacoes=$5, status=$7, updated_at=NOW()
           WHERE id=$6 AND loja_id=$8`,
          [subtotal.toFixed(2), desconto_total.toFixed(2), total_final.toFixed(2),
           novo_saldo.toFixed(2), observacoes===undefined?venda.observacoes:observacoes, parseInt(req.params.id), status, loja]
        );
        // Substituir itens
        await client.query(`DELETE FROM itens_venda_fiado WHERE venda_id=$1 AND loja_id=$2`, [parseInt(req.params.id),loja]);
        for (const item of itens) {
          await client.query(
            `INSERT INTO itens_venda_fiado(venda_id,codigo_produto,nome_produto,quantidade,valor_unit_venda,valor_unit_custo,desconto_pct,valor_final_item,loja_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [parseInt(req.params.id), item.codigo_produto||null, item.nome_produto,
             item.quantidade, item.valor_unit_venda||0, item.valor_unit_custo||0,
             item._desc||0, item._final.toFixed(2),loja]
          );
        }
        await client.query('COMMIT');
        concluido=true;
        await log(venda.cliente_id, 'venda_editada',
          `Venda editada: ${itens.length} item(s), novo total R$ ${total_final.toFixed(2)}`,
          req.user?.nome, parseInt(req.params.id));
        res.json({ ok:true, novo_total: total_final, novo_saldo });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
    finally {
      if(client){
        if(!concluido)await client.query('ROLLBACK').catch(()=>{});
        client.release();
      }
    }
  });

  r.put('/vendas/:id/aprovar', async (req, res) => {
    if (!['admin','gestor','gerente_operacional'].includes(req.user?.perfil)) return res.status(403).json({ ok:false, erro:'Sem permissão' });
    try {
      const { rows } = await pool.query(
        `UPDATE vendas_fiado SET status='aberto', saldo_restante=total_final,
         aprovado_por=$1, aprovado_em=NOW(), updated_at=NOW() WHERE id=$2 AND status='aguardando' RETURNING *`,
        [req.user.nome, parseInt(req.params.id)]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Venda não encontrada ou já processada' });
      await log(rows[0].cliente_id, 'venda_aprovada', `Venda aprovada por ${req.user.nome}`, req.user.nome, rows[0].id);
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.put('/vendas/:id/reprovar', async (req, res) => {
    if (!['admin','gestor','gerente_operacional'].includes(req.user?.perfil)) return res.status(403).json({ ok:false, erro:'Sem permissão' });
    const { motivo } = req.body;
    if (!motivo?.trim()) return res.status(400).json({ ok:false, erro:'Motivo obrigatório' });
    try {
      const { rows } = await pool.query(
        `UPDATE vendas_fiado SET status='reprovado', motivo_reprovacao=$1, saldo_restante=0,
         aprovado_por=$2, aprovado_em=NOW(), updated_at=NOW() WHERE id=$3 AND status='aguardando' RETURNING *`,
        [motivo, req.user.nome, parseInt(req.params.id)]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrada' });
      // Se reprovado, converter para cliente normal
      await pool.query(`UPDATE clientes_fiado SET tipo_cliente='normal' WHERE id=$1 AND tipo_cliente='socio'`, [rows[0].cliente_id]);
      await log(rows[0].cliente_id, 'venda_reprovada', `Venda reprovada: ${motivo}`, req.user.nome, rows[0].id);
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.put('/vendas/:id/cancelar', permitir('fiado_cancelar',['gestor','gerente_operacional']), async (req, res) => {
    const { motivo } = req.body;
    if (!motivo?.trim()) return res.status(400).json({ ok:false, erro:'Motivo obrigatório' });
    try {
      const { rows } = await pool.query(
        `UPDATE vendas_fiado SET status='cancelado', saldo_restante=0,
         observacoes=CONCAT(COALESCE(observacoes,''),' [CANCELADO: ',CAST($1 AS TEXT),']'), updated_at=NOW()
         WHERE id=$2 AND status NOT IN('cancelado','reprovado') RETURNING *`,
        [motivo, parseInt(req.params.id)]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrada' });
      await log(rows[0].cliente_id, 'venda_cancelada', `Venda cancelada: ${motivo}`, req.user?.nome, rows[0].id);
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PAGAMENTOS ─────────────────────────────────────────────────────────────
  r.post('/pagamentos', permitir('fiado_pagamentos',['gestor','gerente_operacional']), async (req, res) => {
    const { cliente_id, data_pagamento, valor_pago, forma_pagamento='dinheiro', observacoes, venda_id, saldo_esperado, idempotencia } = req.body;
    const loja = req.user?.lojaId;
    const valor = centavos(valor_pago);
    const usarCredito = forma_pagamento === 'saldo_cliente';
    if (!loja || !Number.isInteger(Number(cliente_id)) || !Number.isSafeInteger(valor) || valor <= 0 || valor > 999999999999 ||
        !['dinheiro','pix','debito','credito','transferencia','outro','saldo_cliente'].includes(forma_pagamento) ||
        !idempotencia || !/^[a-zA-Z0-9-]{16,80}$/.test(idempotencia) ||
        (venda_id && !Number.isInteger(Number(venda_id))))
      return res.status(400).json({ok:false,erro:'Informe cliente, valor válido e identificador do pagamento.'});
    const usuario = req.user?.nome || 'Sistema';
    const requisicao = {cliente_id:Number(cliente_id),data_pagamento:data_pagamento||null,valor,forma_pagamento,observacoes:observacoes||null,venda_id:Number(venda_id)||null};
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows:[cliente]} = await client.query(
        `SELECT * FROM clientes_fiado WHERE id=$1 AND loja_id=$2 AND tipo_cliente <> 'funcionario' FOR UPDATE`, [cliente_id,loja]);
      if (!cliente) { await client.query('ROLLBACK'); return res.status(404).json({ok:false,erro:'Cliente não encontrado nesta loja.'}); }
      const {rows:[anterior]} = await client.query(`SELECT * FROM pagamentos_fiado WHERE loja_id=$1 AND idempotencia=$2`,[loja,idempotencia]);
      if (anterior) {
        const igual = Object.keys(requisicao).every(k=>anterior.requisicao?.[k]===requisicao[k]);
        await client.query('ROLLBACK');
        return res.status(igual?200:409).json(igual?{ok:true,data:anterior,repetido:true,credito_gerado:Number(anterior.credito_gerado)}:{ok:false,erro:'Identificador já utilizado para outro pagamento.'});
      }
      const alvo = await client.query(
        `SELECT * FROM vendas_fiado WHERE cliente_id=$1 AND loja_id=$2 AND status IN('aberto','parcial')
         AND ($3::int IS NULL OR id=$3) ORDER BY data_compra,id FOR UPDATE`,[cliente_id,loja,venda_id||null]);
      const saldo = alvo.rows.reduce((n,v)=>n+centavos(v.saldo_restante),0);
      if ((venda_id && !alvo.rows.length) || (saldo_esperado != null && centavos(saldo_esperado)!==saldo)) {
        await client.query('ROLLBACK'); return res.status(409).json({ok:false,erro:'O saldo mudou. Atualize a tela e confira o pagamento antes de confirmar.',saldo_atual:saldo/100});
      }
      if (usarCredito && (valor>centavos(cliente.credito_saldo) || valor>saldo)) {
        await client.query('ROLLBACK'); return res.status(409).json({ok:false,erro:'Crédito insuficiente ou valor superior à dívida selecionada.'});
      }
      const plano = distribuirPagamento(valor,alvo.rows);
      const creditoGerado = usarCredito ? 0 : plano.credito/100;
      const {rows:[pag]} = await client.query(
        `INSERT INTO pagamentos_fiado(cliente_id,data_pagamento,valor_pago,forma_pagamento,observacoes,usuario_resp,credito_gerado,credito_utilizado,usuario_id,idempotencia,requisicao,loja_id)
         VALUES($1,COALESCE($2::date,CURRENT_DATE),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [cliente_id,data_pagamento||null,usarCredito?0:valor/100,forma_pagamento,observacoes||null,usuario,creditoGerado,usarCredito?valor/100:0,req.user?.id,idempotencia,JSON.stringify(requisicao),loja]);
      for (const v of plano.vendas) {
        await client.query(`UPDATE vendas_fiado SET saldo_restante=$1,status=$2,updated_at=NOW() WHERE id=$3 AND loja_id=$4`,[v.saldo/100,v.saldo===0?'pago':'parcial',v.id,loja]);
        await client.query(`INSERT INTO pagamento_venda_fiado(pagamento_id,venda_id,valor_abatido,loja_id) VALUES($1,$2,$3,$4)`,[pag.id,v.id,v.abatido/100,loja]);
      }
      await client.query(`UPDATE clientes_fiado SET credito_saldo=credito_saldo+$2-$3,updated_at=NOW() WHERE id=$1 AND loja_id=$4`,[cliente_id,creditoGerado,usarCredito?valor/100:0,loja]);
      await client.query(`INSERT INTO historico_fiado(cliente_id,pagamento_id,tipo_evento,descricao,usuario,loja_id) VALUES($1,$2,$3,$4,$5,$6)`,
        [cliente_id,pag.id,usarCredito?'credito_utilizado':'pagamento_registrado',
         `Recebido R$ ${(usarCredito?0:valor/100).toFixed(2)} · aplicado R$ ${(plano.aplicado/100).toFixed(2)} · crédito gerado R$ ${creditoGerado.toFixed(2)} · crédito utilizado R$ ${(usarCredito?valor/100:0).toFixed(2)} · ${forma_pagamento}`,usuario,loja]);
      await client.query('COMMIT');
      res.json({ok:true,data:pag,valor_aplicado:plano.aplicado/100,credito_gerado:creditoGerado,vendas_abatidas:plano.vendas.map(v=>({venda_id:v.id,abatido:v.abatido/100}))});
    } catch(e) { await client.query('ROLLBACK'); res.status(500).json({ok:false,erro:e.message}); }
    finally { client.release(); }
  });

  // ── PATCH /vendas/:id/baixa-pdv — marca que a venda foi lançada no PDV ──────
  r.patch('/vendas/:id/baixa-pdv', permitir('fiado_pdv',['gestor','gerente_operacional','financeiro']), async (req, res) => {
    const { desfazer } = req.body;
    try {
      await pool.query(`ALTER TABLE vendas_fiado ADD COLUMN IF NOT EXISTS baixa_pdv BOOLEAN DEFAULT false`).catch(()=>{});
      await pool.query(`ALTER TABLE vendas_fiado ADD COLUMN IF NOT EXISTS dt_baixa_pdv DATE`).catch(()=>{});
      if (desfazer) {
        await pool.query(
          `UPDATE vendas_fiado SET baixa_pdv=false, dt_baixa_pdv=NULL WHERE id=$1`,
          [parseInt(req.params.id)]
        );
      } else {
        await pool.query(
          `UPDATE vendas_fiado SET baixa_pdv=true, dt_baixa_pdv=CURRENT_DATE WHERE id=$1`,
          [parseInt(req.params.id)]
        );
      }
      res.json({ ok:true });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.post('/negociacao/:cliente/quitar',async(req,res)=>{
    if(req.user?.perfil!=='admin')return res.status(403).json({ok:false,erro:'Negociação exclusiva do administrador.'});
    const b=req.body||{},loja=req.user.lojaId,id=Number(req.params.cliente),valor=centavos(b.valor_pago),motivo=String(b.motivo||'').trim();
    const compras=Array.isArray(b.compras)?b.compras.map(x=>({id:Number(x.id),saldo:centavos(x.saldo)})).sort((a,b)=>a.id-b.id):[];
    if(!Number.isSafeInteger(id)||id<=0||!compras.length||compras.length>2000||new Set(compras.map(x=>x.id)).size!==compras.length||compras.some(x=>!Number.isSafeInteger(x.id)||x.id<=0||!Number.isSafeInteger(x.saldo)||x.saldo<=0)||!Number.isSafeInteger(valor)||valor<0||motivo.length<3||motivo.length>1000||!['dinheiro','pix','debito','credito','transferencia','outro'].includes(b.forma_pagamento)||! /^[a-zA-Z0-9-]{16,80}$/.test(b.idempotencia||'')||!/^\d{4}-\d{2}-\d{2}$/.test(b.data_pagamento||'')||!Number.isFinite(Date.parse(b.data_pagamento))||new Date(b.data_pagamento).toISOString().slice(0,10)!==b.data_pagamento)
      return res.status(400).json({ok:false,erro:'Confira compras, valor recebido, data, forma e justificativa.'});
    const saldo=compras.reduce((n,x)=>n+x.saldo,0);
    if(!Number.isSafeInteger(saldo)||saldo>999999999999||valor>saldo)return res.status(400).json({ok:false,erro:'O valor recebido não pode superar a dívida selecionada.'});
    const desconto=saldo-valor;
    const requisicao={tipo:'quitacao_negociada',cliente_id:id,compras,valor,desconto,motivo,forma_pagamento:b.forma_pagamento,data_pagamento:b.data_pagamento};
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      const {rows:[cli]}=await c.query("SELECT id FROM clientes_fiado WHERE id=$1 AND loja_id=$2 AND tipo_cliente<>'funcionario' FOR UPDATE",[id,loja]);
      if(!cli)throw Object.assign(Error('Cliente não encontrado.'),{status:404});
      const {rows:[ant]}=await c.query('SELECT * FROM pagamentos_fiado WHERE loja_id=$1 AND idempotencia=$2',[loja,b.idempotencia]);
      if(ant){const igual=Object.keys(requisicao).every(k=>JSON.stringify(ant.requisicao?.[k])===JSON.stringify(requisicao[k])||k==='compras'&&JSON.stringify(ant.requisicao?.compras?.map(x=>[x.id,x.saldo]))===JSON.stringify(compras.map(x=>[x.id,x.saldo])));await c.query('ROLLBACK');return res.status(igual?200:409).json(igual?{ok:true,data:ant,repetido:true}:{ok:false,erro:'Identificador já utilizado.'});}
      const {rows:vs}=await c.query("SELECT id,saldo_restante FROM vendas_fiado WHERE loja_id=$1 AND cliente_id=$2 AND id=ANY($3::int[]) AND status IN ('aberto','parcial') ORDER BY id FOR UPDATE",[loja,id,compras.map(x=>x.id)]);
      if(vs.length!==compras.length||vs.some((v,i)=>Number(v.id)!==compras[i].id||centavos(v.saldo_restante)!==compras[i].saldo))throw Object.assign(Error('Os saldos mudaram. Reabra o simulador.'),{status:409});
      const {rows:[pag]}=await c.query(`INSERT INTO pagamentos_fiado(cliente_id,data_pagamento,valor_pago,forma_pagamento,observacoes,usuario_resp,credito_gerado,credito_utilizado,usuario_id,idempotencia,requisicao,loja_id)
        VALUES($1,$2,$3,$4,$5,$6,0,0,$7,$8,$9,$10) RETURNING *`,[id,b.data_pagamento,valor/100,b.forma_pagamento,'Quitação negociada · desconto R$ '+(desconto/100).toFixed(2)+' · '+motivo,req.user.nome,req.user.id,b.idempotencia,JSON.stringify(requisicao),loja]);
      for(const v of compras){
        await c.query("UPDATE vendas_fiado SET saldo_restante=0,status='pago',updated_at=NOW() WHERE id=$1 AND loja_id=$2 AND cliente_id=$3",[v.id,loja,id]);
        await c.query('INSERT INTO pagamento_venda_fiado(pagamento_id,venda_id,valor_abatido,loja_id) VALUES($1,$2,$3,$4)',[pag.id,v.id,v.saldo/100,loja]);
      }
      await c.query("INSERT INTO historico_fiado(cliente_id,pagamento_id,tipo_evento,descricao,usuario,loja_id) VALUES($1,$2,'pagamento_registrado',$3,$4,$5)",[id,pag.id,'Quitação negociada: saldo R$ '+(saldo/100).toFixed(2)+'; recebido R$ '+(valor/100).toFixed(2)+'; desconto R$ '+(desconto/100).toFixed(2)+'; compras '+compras.map(x=>x.id).join(', ')+'; motivo: '+motivo,req.user.nome,loja]);
      await c.query('COMMIT');res.json({ok:true,data:pag,desconto:desconto/100,valor_aplicado:saldo/100});
    }catch(e){await c.query('ROLLBACK');res.status(e.status||500).json({ok:false,erro:e.status?e.message:'Não foi possível confirmar a quitação. Atualize o extrato antes de repetir.'});}finally{c.release();}
  });

  r.get('/negociacao/:cliente',async(req,res)=>{
    if(req.user?.perfil!=='admin')return res.status(403).json({ok:false,erro:'Simulação exclusiva do administrador.'});
    const id=Number(req.params.cliente),loja=req.user.lojaId;
    if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({ok:false,erro:'Cliente inválido.'});
    try{
      const {rows}=await pool.query(`SELECT v.id,v.data_compra,v.total_final,v.saldo_restante,
        (SELECT json_agg(json_build_object('id',i.id,'nome',i.nome_produto,'qtd',i.quantidade,'venda',i.valor_unit_venda,'custo',i.valor_unit_custo) ORDER BY i.id)
         FROM itens_venda_fiado i WHERE i.venda_id=v.id AND i.loja_id=v.loja_id) AS itens
        FROM vendas_fiado v JOIN clientes_fiado c ON c.id=v.cliente_id AND c.loja_id=v.loja_id
        WHERE v.cliente_id=$1 AND v.loja_id=$2 AND c.tipo_cliente<>'funcionario' AND v.status IN ('aberto','parcial') AND v.saldo_restante>0 ORDER BY v.data_compra,v.id`,[id,loja]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:'Não foi possível consultar as compras abertas.'});}
  });
  r.get('/permissoes', (req,res)=>res.json({ok:true,data:{simular_cobranca:req.user?.perfil==='admin',cobrar_whatsapp:require('../lib/comunicacao-whatsapp').podeCobrarFiado(req.user),corrigir_pagamentos:correcaoPagamento.podeCorrigir(req.user)}}));
  const exigirCorrecao=(req,res,next)=>correcaoPagamento.podeCorrigir(req.user)?next():res.status(403).json({ok:false,erro:'A correção exige administrador ou gerente com permissão específica.'});
  r.get('/pagamentos/:id/correcao',exigirCorrecao,async(req,res)=>{
    try{
      const {rows:[p]}=await pool.query(`SELECT p.*,c.nome AS cliente_nome,c.credito_saldo,
        COALESCE((SELECT SUM(v.saldo_restante) FROM vendas_fiado v WHERE v.cliente_id=c.id AND v.loja_id=p.loja_id AND v.status IN('aberto','parcial')),0) AS saldo_aberto
        FROM pagamentos_fiado p JOIN clientes_fiado c ON c.id=p.cliente_id AND c.loja_id=p.loja_id AND c.tipo_cliente<>'funcionario' WHERE p.id=$1 AND p.loja_id=$2`,[Number(req.params.id),req.user.lojaId]);
      if(!p)return res.status(404).json({ok:false,erro:'Pagamento não encontrado nesta loja.'});
      const {rows:vendas}=await pool.query(`SELECT id,data_compra,total_final,saldo_restante,status FROM vendas_fiado WHERE cliente_id=$1 AND loja_id=$2 AND status IN('aberto','parcial','pago') ORDER BY data_compra,id`,[p.cliente_id,req.user.lojaId]);
      const {rows:revisoes}=await pool.query(`SELECT versao,motivo,usuario_nome,criado_em,requisicao,antes->'pagamento'->>'valor_pago' AS valor_anterior,depois->'data'->>'valor_pago' AS valor_corrigido FROM fiado_pagamento_revisoes WHERE pagamento_id=$1 AND loja_id=$2 ORDER BY versao DESC`,[p.id,req.user.lojaId]);
      const {rows:rateios}=await pool.query(`SELECT venda_id,valor_abatido FROM pagamento_venda_fiado WHERE pagamento_id=$1 AND loja_id=$2 AND revisao=$3 ORDER BY id`,[p.id,req.user.lojaId,p.versao]);
      res.json({ok:true,data:p,vendas,revisoes,rateios});
    }catch(_){res.status(500).json({ok:false,erro:'Não foi possível consultar este pagamento.'});}
  });
  r.put('/pagamentos/:id/correcao',exigirCorrecao,async(req,res)=>{
    try{const {auditoria_antes,...resultado}=await correcaoPagamento.corrigir(pool,Number(req.params.id),req.user.lojaId,req.user,req.body);req.auditoria={antes:auditoria_antes};res.json({ok:true,...resultado});}
    catch(e){res.status(e.status||500).json({ok:false,erro:e.status?e.message:'Não foi possível corrigir o pagamento. Nenhuma alteração foi aplicada.'});}
  });

  r.get('/pagamentos', async (req, res) => {
    const { cliente_id } = req.query;
    try {
      const { rows } = await pool.query(`
        SELECT p.*,
          (SELECT json_agg(json_build_object('venda_id',pv.venda_id,'valor_abatido',pv.valor_abatido))
           FROM pagamento_venda_fiado pv WHERE pv.pagamento_id=p.id AND pv.loja_id=p.loja_id AND pv.revisao=p.versao) AS vendas_abatidas
        FROM pagamentos_fiado p
        JOIN clientes_fiado c ON c.id=p.cliente_id AND c.tipo_cliente <> 'funcionario'
        WHERE ($1::int IS NULL OR p.cliente_id=$1)
        ORDER BY p.data_pagamento DESC, p.id DESC LIMIT 200
      `, [cliente_id||null]);
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── HISTÓRICO ──────────────────────────────────────────────────────────────
  r.get('/historico', async (req, res) => {
    const { cliente_id } = req.query;
    try {
      const { rows } = await pool.query(
        `SELECT * FROM historico_fiado WHERE ($1::int IS NULL OR cliente_id=$1) ORDER BY data_evento DESC LIMIT 300`,
        [cliente_id||null]
      );
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── MINHA CONTA (funcionário logado) ─────────────────────────────────────
  r.get('/minha-conta', async (req, res) => {
    try {
      // Busca funcionário vinculado ao usuário logado pelo nome
      const { rows: [cli] } = await pool.query(`
        SELECT cf.*, f.nome AS func_nome
        FROM clientes_fiado cf
        LEFT JOIN funcionarios f ON f.id=cf.funcionario_id -- F2-13
        WHERE cf.tipo_cliente='funcionario'
          AND (cf.funcionario_id=(SELECT id FROM funcionarios WHERE LOWER(nome) LIKE LOWER($1) LIMIT 1) -- F2-13
               OR LOWER(cf.nome) LIKE LOWER($1))
        LIMIT 1
      `, [`%${req.user?.nome?.split(' ')[0]}%`]);
      if (!cli) return res.json({ ok:true, data:null });
      const { rows: vendas } = await pool.query(`
        SELECT v.*, (SELECT json_agg(i) FROM itens_venda_fiado i WHERE i.venda_id=v.id) AS itens
        FROM vendas_fiado v WHERE v.cliente_id=$1 AND v.status NOT IN('cancelado','reprovado')
        ORDER BY v.data_compra DESC LIMIT 50
      `, [cli.id]);
      const { rows: pagamentos } = await pool.query(`SELECT * FROM pagamentos_fiado WHERE cliente_id=$1 ORDER BY data_pagamento DESC LIMIT 20`, [cli.id]);
      const saldo = vendas.filter(v=>['aberto','parcial'].includes(v.status)).reduce((s,v)=>s+parseFloat(v.saldo_restante||0),0);
      res.json({ ok:true, data:{ cliente:cli, vendas, pagamentos, saldo } });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── KPIs / DASHBOARD ───────────────────────────────────────────────────────
  r.get('/kpis', async (req, res) => {
    try {
      const { rows: [k] } = await pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN v.status IN('aberto','parcial') THEN v.saldo_restante END),0) AS total_aberto,
          COUNT(DISTINCT CASE WHEN v.status IN('aberto','parcial') THEN v.cliente_id END) AS clientes_com_saldo,
          COALESCE(SUM(CASE WHEN v.status='aguardando' THEN 1 ELSE 0 END),0) AS pendentes_aprovacao,
          COALESCE(SUM(CASE WHEN EXTRACT(MONTH FROM v.data_compra)=EXTRACT(MONTH FROM NOW())
            AND EXTRACT(YEAR FROM v.data_compra)=EXTRACT(YEAR FROM NOW())
            AND v.status NOT IN('cancelado','reprovado') THEN v.total_final END),0) AS vendido_mes
        FROM vendas_fiado v
        JOIN clientes_fiado c ON c.id=v.cliente_id AND c.tipo_cliente <> 'funcionario'
      `);
      const { rows: [r2] } = await pool.query(`
        SELECT COALESCE(SUM(p.valor_pago),0) AS recebido_mes
        FROM pagamentos_fiado p
        JOIN clientes_fiado c ON c.id=p.cliente_id AND c.tipo_cliente <> 'funcionario'
        WHERE EXTRACT(MONTH FROM p.data_pagamento)=EXTRACT(MONTH FROM NOW())
          AND EXTRACT(YEAR FROM p.data_pagamento)=EXTRACT(YEAR FROM NOW())
      `);
      const { rows: acima } = await pool.query(`
        SELECT COUNT(*) AS qt FROM (
          SELECT c.id FROM clientes_fiado c
          WHERE c.tipo_cliente <> 'funcionario'
            AND c.limite_credito IS NOT NULL AND c.limite_credito > 0
            AND (SELECT COALESCE(SUM(v.saldo_restante),0) FROM vendas_fiado v
                 WHERE v.cliente_id=c.id AND v.status IN('aberto','parcial')) > c.limite_credito
        ) x
      `);
      res.json({ ok:true, data: { ...k, recebido_mes: r2.recebido_mes, acima_limite: acima[0].qt } });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PENDENTES APROVAÇÃO (para dashboard admin) ────────────────────────────
  r.get('/pendentes-aprovacao/count', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT COUNT(*) AS total
        FROM vendas_fiado v JOIN clientes_fiado c ON c.id=v.cliente_id
        WHERE v.status='aguardando' AND c.tipo_cliente <> 'funcionario'
      `);
      res.json({ ok:true, total: parseInt(rows[0].total) });
    } catch(e) { res.json({ ok:false, total:0 }); }
  });

  return r;
};
