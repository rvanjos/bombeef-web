/**
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Sistema de Gestão Interna Bom Beef Valinhos
 * Uso exclusivo. Reprodução, cópia ou redistribuição proibidas.
 * © 2024-2025 AR Boutique de Carnes LTDA
 */
/**
 * routes/retiradas.js — M5: Retiradas de Funcionários
 *
 * Rotas:
 *   GET  /api/retiradas                       → lista retiradas
 *   POST /api/retiradas                       → lança retirada (verifica limite)
 *   PUT  /api/retiradas/:id                   → edita retirada
 *   DELETE /api/retiradas/:id                 → remove retirada
 *   GET  /api/retiradas/relatorio             → relatório mensal
 *   GET  /api/retiradas/limite/:funcionario_id → saldo do limite
 */

const express    = require('express');
const autenticar = require('../middleware/auth');
const events     = require('../lib/events');
const { saldoAbertoSQL, alterarRetirada } = require('../lib/retiradas-limite');

const politica=require('../lib/retiradas-politica');
const {funcionarioDoPonto}=require('../lib/ponto-identidade');

module.exports = function (pool, app) {
  const r = express.Router();
  r.use(autenticar());
  // BB-SSE-AUTOPUBLISH — avisa os outros modulos quando algo muda aqui.
  // Roda em todas as rotas, mas so publica em mutacao bem-sucedida.
  const _pub = (c, d) => { try { app?.locals?.ssePublish?.(c, d); } catch(_) {} };
  r.use((req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok !== false && ['POST','PUT','DELETE','PATCH'].includes(req.method)) {
        _pub('retiradas', { type: 'retiradas_atualizado' });
      }
      return orig(body);
    };
    next();
  });


  // ── Init tabela ────────────────────────────────────────────────────────────
  async function initTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS retiradas (
        id                SERIAL PRIMARY KEY,
        funcionario_id    INTEGER NOT NULL,
        produto_id        INTEGER,
        descricao         TEXT NOT NULL,
        qtd               NUMERIC(10,3) DEFAULT 1,
        preco_unitario    NUMERIC(10,4) DEFAULT 0,
        desconto_pct      NUMERIC(5,2) DEFAULT 0,
        valor_total       NUMERIC(10,2) DEFAULT 0,
        mes               TEXT NOT NULL,
        dt_retirada       DATE DEFAULT CURRENT_DATE,
        observacao        TEXT,
        autorizado_por    INTEGER,
        usuario_id        INTEGER,
        criado_em         TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    // Garante colunas
    const needed = [
      ['mes','TEXT'],['valor_total','NUMERIC(10,2) DEFAULT 0'],
      ['desconto_pct','NUMERIC(5,2) DEFAULT 0'],
      ['qtd','NUMERIC(10,3) DEFAULT 1'],
      ['preco_unitario','NUMERIC(10,4) DEFAULT 0'],
      ['status','TEXT DEFAULT \'pendente\''],
      ['saldo_restante','NUMERIC(10,2)'],
      ['dt_pagamento','DATE'],
      ['pago_por','INTEGER'],
      ['baixa_pdv','BOOLEAN DEFAULT false'],
      ['dt_baixa_pdv','DATE'],
      ['baixa_pdv_por','INTEGER'],
    ];
    for(const[c,d]of needed) await pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS ${c} ${d}`).catch(()=>{});
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pagamentos_retiradas (
        id SERIAL PRIMARY KEY,
        funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id),
        data_pagamento DATE NOT NULL DEFAULT CURRENT_DATE,
        valor_pago NUMERIC(10,2) NOT NULL CHECK (valor_pago > 0),
        forma_pagamento TEXT NOT NULL DEFAULT 'dinheiro',
        observacao TEXT,
        usuario_id INTEGER,
        criado_em TIMESTAMPTZ DEFAULT NOW(),
        loja_id INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pagamento_retirada_itens (
        id SERIAL PRIMARY KEY,
        pagamento_id INTEGER NOT NULL REFERENCES pagamentos_retiradas(id) ON DELETE CASCADE,
        retirada_id INTEGER NOT NULL REFERENCES retiradas(id),
        valor_abatido NUMERIC(10,2) NOT NULL CHECK (valor_abatido > 0),
        loja_id INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    for (const tabela of ['pagamentos_retiradas','pagamento_retirada_itens']) {
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_${tabela}_loja ON ${tabela}(loja_id)`);
      await pool.query(`ALTER TABLE ${tabela} ENABLE ROW LEVEL SECURITY`);
      await pool.query(`ALTER TABLE ${tabela} FORCE ROW LEVEL SECURITY`);
      await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON ${tabela}`);
      await pool.query(`
        CREATE POLICY bb_isolamento_loja ON ${tabela}
        USING (
          NULLIF(current_setting('app.loja_id', true),'') IS NULL
          OR loja_id = NULLIF(current_setting('app.loja_id', true),'')::integer
        )
        WITH CHECK (
          NULLIF(current_setting('app.loja_id', true),'') IS NULL
          OR loja_id = NULLIF(current_setting('app.loja_id', true),'')::integer
        )
      `);
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ret_funcionario ON retiradas(funcionario_id)`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ret_mes ON retiradas(mes)`).catch(()=>{});
  }
  const pronto=initTable().then(()=>politica.iniciarPolitica(pool)).then(()=>console.log('[retiradas] fluxo de autorização por loja ativo'));
  pronto.catch(e => console.error('[retiradas] initTable:', e.message));

  // Limite de crédito considera toda a dívida aberta, independentemente do mês.
  async function totalAberto(funcId, lojaId) {
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(${saldoAbertoSQL()}), 0) AS total FROM retiradas WHERE funcionario_id=$1 AND loja_id=$2`,
      [funcId, lojaId]
    );
    return parseFloat(rows[0].total);
  }

  async function carregarEscopo(req,res,next){
    try{
      await pronto;
      req.podeRetirada=chave=>politica.acesso(req.user,chave);
      const acessoEquipe=req.podeRetirada('retiradas_visualizar_equipe');
      if(!politica.dono(req.user)){
        const v=await funcionarioDoPonto(pool,req.user);
        req.funcionarioProprio=v.funcionario||null;
        if(!acessoEquipe&&!req.funcionarioProprio)
          return res.status(403).json({ok:false,erro:(v.erro||'Seu login não está vinculado ao cadastro desta loja.')+' Para lançar para a equipe, confira se está no login de administrador ou de gerente autorizado e na loja correta.'});
      }
      if(!acessoEquipe){
        req.funcionarioEscopo=req.funcionarioProprio;
      }
      next();
    }catch(e){res.status(503).json({ok:false,erro:'Retiradas indisponíveis no momento.'});}
  }
  const permitir = chave => (req, res, next) => req.podeRetirada?.(chave)
    ? next()
    : res.status(403).json({ ok:false, erro:'Você não possui permissão para esta ação' });

  r.use(carregarEscopo);
  async function temDivergencia(c,loja,retiradas){
    const ids=retiradas.map(x=>x.politica_aquisicao_id).filter(Boolean);
    if(!ids.length)return false;
    const {rows}=await c.query(`SELECT id FROM retiradas_politica WHERE loja_id=$1 AND id=ANY($2::int[])
      AND divergencia_em IS NOT NULL AND resolvido_em IS NULL LIMIT 1`,[loja,ids]);
    return rows.length>0;
  }

  // ── GET /limites — todos em uma chamada; funcionário recebe apenas o seu ─
  r.get('/limites', async (req, res) => {
    try {
      const mesRef = req.query.mes || (() => {
        const d = new Date();
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      })();
      const params = [req.user.lojaId], filtro = req.funcionarioEscopo
        ? (params.push(req.funcionarioEscopo.id), `AND f.id = $2`)
        : '';
      params.push(mesRef);
      const { rows } = await pool.query(`
        SELECT f.id, f.nome,
               COALESCE(f.limite_retirada,0)::numeric AS limite,
               f.vale_alimentacao,
               COALESCE((SELECT SUM(COALESCE(p.total_elegivel,p.total_beneficio)) FROM retiradas_politica p WHERE p.loja_id=f.loja_id
                 AND p.funcionario_id=f.id AND p.mes=$${params.length} AND p.status IN ('aguardando','aprovado')),0) AS beneficio_usado,
          COALESCE(SUM(${saldoAbertoSQL('ret')}),0)::numeric AS usado
          FROM funcionarios f
          LEFT JOIN retiradas ret ON ret.funcionario_id=f.id AND ret.loja_id=f.loja_id
         WHERE f.ativo=true AND f.loja_id=$1 ${filtro}
         GROUP BY f.id, f.nome, f.limite_retirada, f.vale_alimentacao, f.loja_id
         ORDER BY f.nome
      `, params);
      res.json({ ok:true, funcionarioProprioId:req.funcionarioProprio?.id || null, permissoes: {
        visualizarEquipe:req.podeRetirada('retiradas_visualizar_equipe'),
        aprovarDesconto:politica.dono(req.user),
        lancarEquipe:req.podeRetirada('retiradas_lancar_equipe'),
        pagamentos:req.podeRetirada('retiradas_pagamentos'),
        pdv:req.podeRetirada('retiradas_pdv'),
        editar:req.podeRetirada('retiradas_editar')
      }, data:rows.map(x => ({
        id:x.id,nome:x.nome,
        beneficio_mes:politica.teto(x.vale_alimentacao)/100,
        beneficio_usado:Number(x.beneficio_usado),
        beneficio_disponivel:Math.max(0,politica.teto(x.vale_alimentacao)/100-Number(x.beneficio_usado)),
        limite:Number(x.limite), usado:Number(x.usado),
        saldo:Math.max(0, Number(x.limite)-Number(x.usado))
      })) });
    } catch (e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── GET /limite/:funcionario_id ────────────────────────────────────────────
  r.get('/limite/:funcionario_id', async (req, res) => {
    try {
      const funcionarioId = req.funcionarioEscopo?.id || parseInt(req.params.funcionario_id);
      if (req.funcionarioEscopo && parseInt(req.params.funcionario_id) !== funcionarioId)
        return res.status(403).json({ ok:false, erro:'Você só pode consultar o próprio limite' });
      const { mes } = req.query;
      const mesRef = mes || (() => {
        const d = new Date();
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      })();

      const { rows: func } = await pool.query(
        `SELECT id, nome, limite_retirada FROM funcionarios WHERE id=$1 AND loja_id=$2`, [funcionarioId, req.user.lojaId]
      );
      if (!func.length) return res.status(404).json({ ok: false, erro: 'Funcionário não encontrado' });

      const limite   = parseFloat(func[0].limite_retirada || 0);
      const usado    = await totalAberto(func[0].id, req.user.lojaId);
      const saldo    = Math.max(0, limite - usado);
      const pct      = limite > 0 ? ((usado / limite) * 100).toFixed(1) : '0.0';

      res.json({ ok: true, data: {
        funcionario: func[0].nome, limite, usado, saldo,
        percentualUsado: parseFloat(pct), mes: mesRef,
      }});
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /relatorio ─────────────────────────────────────────────────────────
  r.get('/relatorio', async (req, res) => {
    try {
      const { mes } = req.query;
      const funcionario_id = req.funcionarioEscopo?.id || req.query.funcionario_id;
      const mesRef = mes || (() => {
        const d = new Date();
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      })();

      const conds = [`ret.mes = $1`], params = [mesRef];
      if (funcionario_id) { params.push(parseInt(funcionario_id)); conds.push(`ret.funcionario_id = $${params.length}`); }

      const where = 'WHERE ' + conds.join(' AND ');

      // Resumo por funcionário
      const { rows: resumo } = await pool.query(`
        SELECT
          f.id, f.nome, f.limite_retirada,
          COUNT(ret.id) AS qtd_itens,
          COALESCE(SUM(ret.valor_total), 0) AS total_retirado,
          COALESCE(SUM(ret.valor_total-COALESCE(ret.saldo_restante,CASE WHEN ret.status='pago' THEN 0 ELSE ret.valor_total END)),0) AS total_pago,
          COALESCE(SUM(COALESCE(ret.saldo_restante,CASE WHEN ret.status='pago' THEN 0 ELSE ret.valor_total END)),0) AS total_em_aberto,
          GREATEST(0, f.limite_retirada - COALESCE((SELECT SUM(${saldoAbertoSQL('ab')}) FROM retiradas ab
            WHERE ab.funcionario_id=f.id AND ab.loja_id=f.loja_id),0)) AS saldo
        FROM funcionarios f
        LEFT JOIN retiradas ret ON ret.funcionario_id = f.id AND ret.mes = $1
        WHERE f.ativo = true ${funcionario_id ? 'AND f.id = $2' : ''}
        GROUP BY f.id, f.nome, f.limite_retirada
        ORDER BY total_retirado DESC
      `, funcionario_id ? [mesRef, parseInt(funcionario_id)] : [mesRef]);

      // Detalhes (se filtrado por funcionário)
      let detalhes = [];
      if (funcionario_id) {
        const { rows } = await pool.query(`
          SELECT ret.*, p.descricao AS prod_descricao
          FROM retiradas ret
          LEFT JOIN produtos p ON p.id = ret.produto_id
          ${where}
          ORDER BY ret.dt_retirada DESC
        `, params);
        detalhes = rows;
      }

      res.json({ ok: true, data: { mes: mesRef, resumo, detalhes, totalGeral: resumo.reduce((s, r) => s + parseFloat(r.total_retirado), 0) } });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /relatorio-periodo — termo individual para conferência/assinatura ──
  r.get('/relatorio-periodo', async (req, res) => {
    try {
      const funcionarioId = req.funcionarioEscopo?.id || Number(req.query.funcionario_id);
      const inicio = String(req.query.inicio || '').slice(0,10);
      const fim = String(req.query.fim || '').slice(0,10);

      if (!Number.isInteger(Number(funcionarioId)) || Number(funcionarioId) <= 0)
        return res.status(400).json({ ok:false, erro:'Selecione o funcionário.' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fim))
        return res.status(400).json({ ok:false, erro:'Informe a data inicial e final.' });
      if (fim < inicio)
        return res.status(400).json({ ok:false, erro:'A data final não pode ser anterior à data inicial.' });

      if (req.funcionarioEscopo && Number(funcionarioId) !== Number(req.funcionarioEscopo.id))
        return res.status(403).json({ ok:false, erro:'Você só pode consultar suas próprias retiradas.' });

      const { rows: func } = await pool.query(
        `SELECT id,nome FROM funcionarios WHERE id=$1 LIMIT 1`, [Number(funcionarioId)]
      );
      if (!func.length) return res.status(404).json({ ok:false, erro:'Funcionário não encontrado.' });

      const { rows } = await pool.query(`
        SELECT ret.id,ret.dt_retirada,ret.descricao,ret.qtd,ret.preco_unitario,ret.valor_total,ret.politica_aquisicao_id,
               ret.status,ret.saldo_restante,ret.dt_pagamento,ret.observacao,
               p.descricao AS produto_descricao
        FROM retiradas ret
        LEFT JOIN produtos p ON p.id=ret.produto_id
        WHERE ret.funcionario_id=$1
          AND ret.dt_retirada BETWEEN $2::date AND $3::date
        ORDER BY ret.dt_retirada ASC,ret.id ASC
      `, [Number(funcionarioId), inicio, fim]);

      const { rows: pendAntRows } = await pool.query(`
        SELECT COUNT(*)::int AS quantidade,
               COALESCE(SUM(
                 COALESCE(saldo_restante,
                   CASE WHEN COALESCE(status,'pendente')='pago' THEN 0 ELSE valor_total END
                 )
               ),0)::numeric AS valor
          FROM retiradas
         WHERE funcionario_id=$1
           AND dt_retirada < $2::date
           AND COALESCE(saldo_restante,
                 CASE WHEN COALESCE(status,'pendente')='pago' THEN 0 ELSE valor_total END
               ) > 0.005
      `, [Number(funcionarioId), inicio]);
      const pendenciasAnteriores = {
        quantidade:Number(pendAntRows[0]?.quantidade||0),
        valor:Number(Number(pendAntRows[0]?.valor||0).toFixed(2))
      };

      const itens = rows.map(x => {
        const total = Number(x.valor_total || 0);
        const saldo = Number(x.saldo_restante ?? (x.status === 'pago' ? 0 : total) ?? 0);
        const pago = Math.max(0, total - saldo);
        return {
          ...x,
          qtd:Number(x.qtd||0),
          preco_unitario:Number(x.preco_unitario||0),
          valor_total:total,
          valor_pago:pago,
          saldo_restante:saldo
        };
      });
      const totais = itens.reduce((a,x)=>{
        a.total += x.valor_total;
        a.pago += x.valor_pago;
        a.aberto += x.saldo_restante;
        return a;
      },{total:0,pago:0,aberto:0});

      res.json({
        ok:true,
        data:{
          funcionario:func[0],
          inicio,
          fim,
          itens,
          totais:{
            total:Number(totais.total.toFixed(2)),
            pago:Number(totais.pago.toFixed(2)),
            aberto:Number(totais.aberto.toFixed(2))
          },
          pendencias_anteriores: pendenciasAnteriores
        }
      });
    } catch (e) { res.status(500).json({ ok:false, erro:e.message }); }
  });


  // ── POST /relatorio-periodo/validar-baixa — confirma se relatório ainda pode ser quitado ──
  r.post('/relatorio-periodo/validar-baixa', permitir('retiradas_pagamentos'), async (req, res) => {
    const funcionarioId = Number(req.body.funcionarioId);
    const itens = Array.isArray(req.body.itens) ? req.body.itens : [];
    const ids = [...new Set(itens.map(x=>Number(x.id)).filter(Number.isInteger))];
    if (!Number.isInteger(funcionarioId) || !ids.length)
      return res.status(400).json({ ok:false, erro:'Relatório inválido para baixa.' });

    try {
      const { rows } = await pool.query(`
        SELECT id, funcionario_id, dt_retirada, descricao, valor_total, status,
               COALESCE(saldo_restante,CASE WHEN COALESCE(status,'pendente')='pago' THEN 0 ELSE valor_total END)::numeric AS saldo
          FROM retiradas
         WHERE id = ANY($1::int[])
         ORDER BY dt_retirada,id
      `,[ids]);

      const mapaEsperado = new Map(itens.map(x=>[Number(x.id),Number(x.saldoEsperado)]));
      const problemas = [];
      if (rows.length !== ids.length) problemas.push('Um ou mais itens do relatório não existem mais.');
      for (const r of rows) {
        if (Number(r.funcionario_id) !== funcionarioId) problemas.push('Item '+r.id+' pertence a outro funcionário.');
        const saldo = Number(r.saldo||0);
        const esperado = mapaEsperado.get(Number(r.id));
        if (r.status === 'pago' || saldo <= 0.005) problemas.push('Item '+r.id+' já está pago.');
        if (!Number.isFinite(esperado) || Math.abs(saldo-esperado)>0.005)
          problemas.push('Item '+r.id+' teve o saldo alterado de R$ '+Number(esperado||0).toFixed(2)+' para R$ '+saldo.toFixed(2)+'.');
      }
      const total = rows.reduce((s,r)=>s+Number(r.saldo||0),0);
      res.json({ ok:true, apto:problemas.length===0, problemas, total:Number(total.toFixed(2)), quantidade:rows.length });
    } catch(e) { res.status(500).json({ok:false,erro:e.message}); }
  });

  r.post('/relatorio-periodo/confirmar-baixa', permitir('retiradas_pagamentos'), async (req, res) => {
    const funcionarioId = Number(req.body.funcionarioId);
    const itens = Array.isArray(req.body.itens) ? req.body.itens : [];
    const ids = [...new Set(itens.map(x=>Number(x.id)).filter(Number.isInteger))];
    const formaPagamento = ['vale','pix','folha'].includes(req.body.formaPagamento) ? req.body.formaPagamento : null;
    if (!Number.isInteger(funcionarioId) || !ids.length || !formaPagamento)
      return res.status(400).json({ok:false,erro:'Informe relatório e forma de pagamento válidos.'});

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        SELECT id, funcionario_id, dt_retirada, descricao, valor_total, status, politica_aquisicao_id,
               COALESCE(saldo_restante,CASE WHEN COALESCE(status,'pendente')='pago' THEN 0 ELSE valor_total END)::numeric AS saldo
          FROM retiradas
         WHERE id = ANY($1::int[]) AND loja_id=$2
         ORDER BY dt_retirada,id
         FOR UPDATE
      `,[ids,req.user.lojaId]);

      const mapaEsperado = new Map(itens.map(x=>[Number(x.id),Number(x.saldoEsperado)]));
      const problemas = [];
      const novos=rows.some(r=>r.politica_aquisicao_id);
      const assinatura=String(req.body.referenciaAssinatura||'').trim().slice(0,500);
      if(novos&&await temDivergencia(client,req.user.lojaId,rows))problemas.push('Há retirada com divergência ainda aberta.');
      if(novos&&formaPagamento==='vale')problemas.push('Para retiradas da nova política, use PIX ou desconto em folha autorizado por escrito.');
      if(formaPagamento==='folha'&&(req.body.autorizacaoAssinada!==true||!assinatura))
        problemas.push('Informe a referência do relatório com autorização expressa assinada pelo funcionário.');
      if(formaPagamento==='folha'&&rows.some(r=>!r.politica_aquisicao_id))
        problemas.push('Separe lançamentos antigos e novos em relatórios distintos para desconto em folha.');
      if (rows.length !== ids.length) problemas.push('Um ou mais itens do relatório não existem mais.');
      for (const r of rows) {
        if (Number(r.funcionario_id) !== funcionarioId) problemas.push('Item '+r.id+' pertence a outro funcionário.');
        const saldo = Number(r.saldo||0);
        const esperado = mapaEsperado.get(Number(r.id));
        if (r.status === 'pago' || saldo <= 0.005) problemas.push('Item '+r.id+' já está pago.');
        if (!Number.isFinite(esperado) || Math.abs(saldo-esperado)>0.005) problemas.push('Item '+r.id+' teve alteração de saldo.');
      }
      if (problemas.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ok:false,erro:'O relatório mudou desde a emissão. Gere-o novamente antes da baixa.',problemas});
      }

      const total = Number(rows.reduce((s,r)=>s+Number(r.saldo||0),0).toFixed(2));
      if (total <= 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ok:false,erro:'O relatório não possui saldo para baixa.'});
      }

      const { rows:[pagamento] } = await client.query(`
        INSERT INTO pagamentos_retiradas
          (funcionario_id,data_pagamento,valor_pago,forma_pagamento,observacao,usuario_id)
        VALUES ($1,COALESCE($2::date,CURRENT_DATE),$3,$4,$5,$6)
        RETURNING *
      `,[
        funcionarioId, req.body.dataPagamento || null, total, formaPagamento,
        [req.body.observacao || 'Baixa integral por relatório assinado',assinatura&&'Autorização assinada: '+assinatura].filter(Boolean).join(' | '), req.user?.id || null
      ]);

      const abatimentos=[];
      for(const r of rows){
        const saldo=Number(r.saldo||0);
        await client.query(`
          UPDATE retiradas SET saldo_restante=0,status='pago',
            dt_pagamento=COALESCE($1::date,CURRENT_DATE),pago_por=$2
          WHERE id=$3
        `,[req.body.dataPagamento||null,req.user?.id||null,r.id]);
        await client.query(`
          INSERT INTO pagamento_retirada_itens(pagamento_id,retirada_id,valor_abatido)
          VALUES($1,$2,$3)
        `,[pagamento.id,r.id,saldo.toFixed(2)]);
        abatimentos.push({retirada_id:r.id,valor_abatido:saldo,saldo_restante:0});
      }

      await client.query('COMMIT');
      res.json({ok:true,pagamento_id:pagamento.id,total,quantidade:rows.length,forma_pagamento:formaPagamento,abatimentos});
    } catch(e) {
      await client.query('ROLLBACK').catch(()=>{});
      res.status(500).json({ok:false,erro:e.message});
    } finally { client.release(); }
  });

  // ── GET / ──────────────────────────────────────────────────────────────────
  r.get('/', async (req, res) => {
    try {
      const { mes } = req.query;
      const funcionario_id = req.funcionarioEscopo?.id || req.query.funcionario_id;
      const conds = ['ret.loja_id=$1'], params = [req.user.lojaId];
      if (mes) { params.push(mes); conds.push(`ret.mes = $${params.length}`); }
      if (funcionario_id) { params.push(parseInt(funcionario_id)); conds.push(`ret.funcionario_id = $${params.length}`); }

      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const { rows } = await pool.query(`
        SELECT ret.*, f.nome AS funcionario_nome, p.descricao AS prod_descricao,
          u_pdv.nome AS baixa_pdv_por_nome
        FROM retiradas ret
        LEFT JOIN funcionarios f ON f.id = ret.funcionario_id
        LEFT JOIN produtos p ON p.id = ret.produto_id
        LEFT JOIN usuarios u_pdv ON u_pdv.id = ret.baixa_pdv_por
        ${where}
        ORDER BY ret.dt_retirada DESC, ret.id DESC
      `, params);
      res.json({ ok: true, data: rows, total: rows.length });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /pagamentos — baixa por valor (FIFO) ou lançamentos selecionados ─
  r.get('/pagamentos', permitir('retiradas_pagamentos'), async (req, res) => {
    try {
      const params = [], conds = [];
      if (req.query.funcionario_id) { params.push(Number(req.query.funcionario_id)); conds.push(`p.funcionario_id=$${params.length}`); }
      if (req.query.mes) { params.push(req.query.mes); conds.push(`TO_CHAR(p.data_pagamento,'MM/YYYY')=$${params.length}`); }
      const { rows } = await pool.query(`
        SELECT p.*, f.nome AS funcionario_nome,
          COALESCE(json_agg(json_build_object(
            'retirada_id', pri.retirada_id,
            'valor_abatido', pri.valor_abatido,
            'data_retirada', r.dt_retirada,
            'descricao', r.descricao
          ) ORDER BY r.dt_retirada, r.id) FILTER (WHERE pri.id IS NOT NULL),'[]'::json) AS abatimentos
        FROM pagamentos_retiradas p
        JOIN funcionarios f ON f.id=p.funcionario_id
        LEFT JOIN pagamento_retirada_itens pri ON pri.pagamento_id=p.id
        LEFT JOIN retiradas r ON r.id=pri.retirada_id
        ${conds.length ? 'WHERE '+conds.join(' AND ') : ''}
        GROUP BY p.id,f.nome
        ORDER BY p.data_pagamento DESC,p.id DESC
        LIMIT 500
      `, params);
      res.json({ ok:true, data:rows });
    } catch (e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.post('/pagamentos', permitir('retiradas_pagamentos'), async (req, res) => {
    const lojaId = Number(req.user?.lojaId);
    const funcionarioId = Number(req.body.funcionarioId);
    const valorPago = Number(req.body.valorPago);
    if(/folha|vale/i.test(String(req.body.formaPagamento||'')))
      return res.status(422).json({ok:false,erro:'Para desconto em folha ou vale, use o relatório individual assinado.'});
    const criterio = req.body.criterio === 'selecionadas' ? 'selecionadas' : 'antigas';
    const idsInformados = req.body.retiradaIds ?? [];
    if (!Array.isArray(idsInformados) || idsInformados.some(id=>!Number.isSafeInteger(Number(id)) || Number(id)<=0))
      return res.status(400).json({ok:false,erro:'Seleção de retiradas inválida.'});
    const retiradaIds = [...new Set(idsInformados.map(Number))];
    const saldoEsperado = req.body.saldoEsperado == null ? null : Number(req.body.saldoEsperado);
    if (saldoEsperado !== null && (!Number.isFinite(saldoEsperado) || saldoEsperado<0))
      return res.status(400).json({ok:false,erro:'Saldo esperado inválido.'});
    if (!lojaId || !Number.isSafeInteger(funcionarioId) || funcionarioId<=0 || !Number.isFinite(valorPago) || valorPago <= 0)
      return res.status(400).json({ ok:false, erro:'Informe o funcionário e um valor maior que zero.' });
    if (criterio === 'selecionadas' && !retiradaIds.length)
      return res.status(400).json({ ok:false, erro:'Selecione ao menos uma retirada.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const params = [funcionarioId,lojaId];
      let filtroIds = '';
      if (criterio === 'selecionadas') {
        params.push(retiradaIds);
        filtroIds = `AND id = ANY($3::int[])`;
      }
      const { rows: pendentes } = await client.query(`
        SELECT id, dt_retirada, valor_total, politica_aquisicao_id,
               COALESCE(saldo_restante, CASE WHEN COALESCE(status,'pendente')='pago' THEN 0 ELSE valor_total END)::numeric AS saldo
          FROM retiradas
         WHERE funcionario_id=$1 AND loja_id=$2
           AND COALESCE(status,'pendente') <> 'pago'
           AND COALESCE(saldo_restante, valor_total) > 0
           ${filtroIds}
         ORDER BY dt_retirada ASC, id ASC
         FOR UPDATE
      `, params);
      if(await temDivergencia(client,lojaId,pendentes)){
        await client.query('ROLLBACK');
        return res.status(409).json({ok:false,erro:'Há retirada com divergência ainda aberta. Trate-a ou selecione outros lançamentos.'});
      }
      const saldoAlvo = pendentes.reduce((s, x) => s + Number(x.saldo || 0), 0);
      if (!pendentes.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok:false, erro:'Não existem retiradas pendentes para o critério informado.' });
      }
      if ((criterio==='selecionadas' && pendentes.length!==retiradaIds.length) ||
          (saldoEsperado!==null && Math.round(saldoEsperado*100)!==Math.round(saldoAlvo*100))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ok:false,erro:'O saldo ou a seleção mudou. Recarregue as retiradas antes de pagar.',saldo_aberto:saldoAlvo});
      }
      if (valorPago > saldoAlvo + 0.005) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          ok:false,
          erro:`O pagamento excede o saldo selecionado de R$ ${saldoAlvo.toFixed(2)}.`,
          saldo_aberto:saldoAlvo
        });
      }

      const { rows:[pagamento] } = await client.query(`
        INSERT INTO pagamentos_retiradas
          (funcionario_id,data_pagamento,valor_pago,forma_pagamento,observacao,usuario_id,loja_id)
        VALUES ($1,COALESCE($2::date,CURRENT_DATE),$3,$4,$5,$6,$7)
        RETURNING *
      `, [funcionarioId, req.body.dataPagamento || null, valorPago,
          req.body.formaPagamento || 'dinheiro', req.body.observacao || null, req.user?.id || null, lojaId]);

      let restante = valorPago;
      const abatimentos = [];
      for (const retirada of pendentes) {
        if (restante <= 0.005) break;
        const saldo = Number(retirada.saldo || 0);
        const abatido = Math.min(restante, saldo);
        const novoSaldo = Math.max(0, saldo - abatido);
        const novoStatus = novoSaldo <= 0.005 ? 'pago' : 'parcial';
        await client.query(`
          UPDATE retiradas SET saldo_restante=$1, status=$2,
            dt_pagamento=CASE WHEN $2='pago' THEN COALESCE($3::date,CURRENT_DATE) ELSE NULL END,
            pago_por=$4
          WHERE id=$5 AND loja_id=$6
        `, [novoSaldo.toFixed(2), novoStatus, req.body.dataPagamento || null, req.user?.id || null, retirada.id, lojaId]);
        await client.query(`
          INSERT INTO pagamento_retirada_itens(pagamento_id,retirada_id,valor_abatido,loja_id)
          VALUES($1,$2,$3,$4)
        `, [pagamento.id, retirada.id, abatido.toFixed(2), lojaId]);
        abatimentos.push({ retirada_id:retirada.id, valor_abatido:abatido, saldo_restante:novoSaldo });
        restante -= abatido;
      }
      await client.query('COMMIT');
      res.json({ ok:true, data:pagamento, abatimentos });
    } catch (e) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok:false, erro:e.message });
    } finally { client.release(); }
  });

  // ── GET /pendentes/count — resumo para o dashboard administrativo ─────────
  r.get('/pendentes/count', permitir('retiradas_visualizar_equipe'), async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT COUNT(*) AS total, COALESCE(SUM(${saldoAbertoSQL()}),0) AS valor
        FROM retiradas
        WHERE loja_id=$1 AND COALESCE(status,'pendente') <> 'pago'
      `,[req.user.lojaId]);
      const {rows:[p]}=await pool.query(`SELECT COUNT(*)::int AS total FROM retiradas_politica
        WHERE loja_id=$1 AND (status IN ('aguardando','cobrar_etiqueta') OR (divergencia_em IS NOT NULL AND resolvido_em IS NULL))`,[req.user.lojaId]);
      res.json({ok:true,total:parseInt(rows[0].total||0)+Number(p.total||0),valor:parseFloat(rows[0].valor||0),conferencia:Number(p.total||0)});
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── POST / ─────────────────────────────────────────────────────────────────
  r.post('/', permitir('retiradas_lancar_equipe'), async (req,res)=>{
    try{res.json({ok:true,...await politica.registrarComPolitica(pool,req,req.body||{})});}
    catch(e){res.status(e.status||500).json({ok:false,erro:e.message});}
  });

  r.get('/politica',async(req,res)=>{
    const args=[req.user.lojaId], partes=['p.loja_id=$1'];
    if(req.funcionarioEscopo){args.push(req.funcionarioEscopo.id);partes.push('p.funcionario_id=$'+args.length);}
    if(/^\d{2}\/\d{4}$/.test(req.query.mes||'')){
      args.push(req.query.mes);
      partes.push(req.funcionarioEscopo?'p.mes=$'+args.length:"(p.mes=$"+args.length+" OR p.status IN ('aguardando','cobrar_etiqueta') OR (p.divergencia_em IS NOT NULL AND p.resolvido_em IS NULL))");
    }
    try{
      const {rows}=await pool.query(`SELECT p.id,p.funcionario_id,f.nome AS funcionario_nome,p.modalidade,p.status,p.retirada_em,
        p.total_beneficio,p.total_etiqueta,p.pix_apos_aprovacao,p.recebido_em,p.itens,p.ciencia_em,p.divergencia,p.divergencia_em,p.resolucao,p.resolvido_em,p.motivo_decisao,
        p.criado_em,p.decidido_em,
        jsonb_array_length(p.historico_edicoes) AS versao,
        p.historico_edicoes->(-1)->>'motivo' AS motivo_edicao,
        p.historico_edicoes->(-1)->>'em' AS editado_em,
        g.nome AS gerente_nome,d.nome AS decisor_nome,p.canal,p.referencia
        FROM retiradas_politica p JOIN funcionarios f ON f.id=p.funcionario_id AND f.loja_id=p.loja_id
        LEFT JOIN usuarios g ON g.id=p.gerente_id LEFT JOIN usuarios d ON d.id=p.decisor_id
        WHERE ${partes.join(' AND ')} ORDER BY (p.status IN ('aguardando','cobrar_etiqueta')) DESC,p.criado_em DESC LIMIT 300`,args);
      if(req.funcionarioEscopo)for(const p of rows){delete p.referencia;p.itens=p.itens.map(({descricao,qtd,etiqueta,beneficio})=>({descricao,qtd,etiqueta,beneficio}));}
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/politica/:id/:acao',async(req,res)=>{
    const id=Number(req.params.id),acao=req.params.acao,body=req.body||{},loja=req.user.lojaId;
    if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({ok:false,erro:'Registro inválido.'});
    try{
      if(['editar','aprovar','aprovar_pix','recusar','receber_etiqueta'].includes(acao))await politica.decidirPolitica(pool,req,id,acao,body);
      else{
        const motivo=String(body.motivo||'').trim().slice(0,1000);
        if(acao==='resolver'&&!politica.dono(req.user))return res.status(403).json({ok:false,erro:'Somente o proprietário resolve divergências.'});
        if(['ciencia','divergencia'].includes(acao)&&!req.funcionarioProprio)return res.status(403).json({ok:false,erro:'Ação disponível somente para o titular.'});
        if(['divergencia','resolver'].includes(acao)&&!motivo)return res.status(400).json({ok:false,erro:'Informe a descrição da divergência ou da tratativa.'});
        const base='WHERE loja_id=$1 AND id=$2';
        let sql,args=[loja,id,req.user.id];
        if(acao==='ciencia'){
          sql=`UPDATE retiradas_politica SET ciencia_id=$3,ciencia_em=NOW() ${base} AND funcionario_id=$4 AND ciencia_em IS NULL
            AND status IN ('registrado','aprovado','pago_etiqueta') AND (divergencia_em IS NULL OR resolvido_em IS NOT NULL)`;
          args.push(req.funcionarioProprio.id);
        }else if(acao==='divergencia'){
          sql=`UPDATE retiradas_politica SET divergencia_id=$3,divergencia_em=NOW(),divergencia=$5 ${base} AND funcionario_id=$4 AND divergencia_em IS NULL`;
          args.push(req.funcionarioProprio.id,motivo);
        }else if(acao==='resolver'){
          sql=`UPDATE retiradas_politica SET resolvido_por=$3,resolvido_em=NOW(),resolucao=$4 ${base} AND divergencia_em IS NOT NULL AND resolvido_em IS NULL`;
          args.push(motivo);
        }else return res.status(400).json({ok:false,erro:'Ação inválida.'});
        const resultado=await pool.query(sql,args);
        if(!resultado.rowCount)return res.status(409).json({ok:false,erro:'Ação indisponível para este registro.'});
      }
      res.json({ok:true});
    }catch(e){res.status(e.status||500).json({ok:false,erro:e.message});}
  });

  r.get('/politica-restricoes',async(req,res)=>{
    if(!politica.dono(req.user))return res.status(403).json({ok:false,erro:'Acesso reservado ao proprietário.'});
    try{
      const {rows}=await pool.query(`SELECT r.tipo,r.alvo_id,r.motivo,
        CASE WHEN r.tipo='produto' THEN p.descricao ELSE f.nome END AS nome
        FROM retiradas_politica_restricoes r
        LEFT JOIN produtos p ON r.tipo='produto' AND p.id=r.alvo_id AND p.loja_id=r.loja_id
        LEFT JOIN funcionarios f ON r.tipo='funcionario' AND f.id=r.alvo_id AND f.loja_id=r.loja_id
        WHERE r.loja_id=$1 AND r.ativo ORDER BY r.tipo,nome`,[req.user.lojaId]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });
  r.post('/politica-restricoes',async(req,res)=>{
    if(!politica.dono(req.user))return res.status(403).json({ok:false,erro:'Ação reservada ao proprietário.'});
    const {tipo,codigo,alvoId,ativo}=req.body||{},motivo=String(req.body?.motivo||'').trim().slice(0,500),loja=req.user.lojaId;
    if(!['produto','funcionario'].includes(tipo)||typeof ativo!=='boolean'||!motivo)return res.status(400).json({ok:false,erro:'Informe a regra e o motivo.'});
    const query=tipo==='produto'
      ? 'SELECT id FROM produtos WHERE loja_id=$1 AND '+(ativo?'codigo=$2':'id=$2')
      : 'SELECT id FROM funcionarios WHERE loja_id=$1 AND id=$2';
    try{
      const {rows:[item]}=await pool.query(query,[loja,tipo==='produto'&&ativo?String(codigo||'').trim():Number(alvoId)||null]);
      if(!item)return res.status(404).json({ok:false,erro:'Cadastro não encontrado nesta loja.'});
      await pool.query(`INSERT INTO retiradas_politica_restricoes(loja_id,tipo,alvo_id,motivo,ativo,usuario_id)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(loja_id,tipo,alvo_id) DO UPDATE
        SET motivo=EXCLUDED.motivo,ativo=EXCLUDED.ativo,usuario_id=EXCLUDED.usuario_id,atualizado_em=NOW()`,[loja,tipo,item.id,motivo,ativo,req.user.id]);
      res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── PUT /:id ───────────────────────────────────────────────────────────────
  r.put('/:id', permitir('retiradas_editar'), async (req, res) => {
    const ret = req.body;
    try {
      await alterarRetirada(pool, req, Number(req.params.id), ret);
      res.json({ ok: true });
    } catch (e) { res.status(e.status || 500).json({ ok: false, erro: e.message }); }
  });

  // Marcação em lote: valida todos os IDs na loja antes de alterar qualquer linha.
  r.patch('/baixa-pdv-lote', permitir('retiradas_pdv'), async (req,res) => {
    const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(Number))] : [];
    const lojaId = Number(req.user?.lojaId);
    if (!lojaId || !ids.length || ids.length>500 || ids.some(id=>!Number.isSafeInteger(id)||id<=0))
      return res.status(400).json({ok:false,erro:'Selecione de 1 a 500 retiradas válidas.'});
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows} = await client.query(`SELECT id FROM retiradas WHERE loja_id=$1 AND id=ANY($2::int[]) ORDER BY id FOR UPDATE`,[lojaId,ids]);
      if(rows.length!==ids.length){
        await client.query('ROLLBACK');
        return res.status(409).json({ok:false,erro:'Uma retirada não está disponível nesta loja. Atualize a lista.'});
      }
      const result = await client.query(`UPDATE retiradas SET baixa_pdv=true,dt_baixa_pdv=CURRENT_DATE,baixa_pdv_por=$3
        WHERE loja_id=$1 AND id=ANY($2::int[]) AND COALESCE(baixa_pdv,false)=false RETURNING id`,[lojaId,ids,req.user?.id]);
      await client.query('COMMIT');
      res.json({ok:true,marcados:result.rowCount,ja_marcados:ids.length-result.rowCount,ids:result.rows.map(r=>r.id)});
    } catch(e){await client.query('ROLLBACK');res.status(500).json({ok:false,erro:e.message});}
    finally{client.release();}
  });

  // ── PATCH /:id/baixa-pdv — marca que a baixa foi feita no PDV ───────────────
  r.patch('/:id/baixa-pdv', permitir('retiradas_pdv'), async (req, res) => {
    const { desfazer } = req.body;
    try {
      await pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS baixa_pdv BOOLEAN DEFAULT false`).catch(()=>{});
      await pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS dt_baixa_pdv DATE`).catch(()=>{});
      await pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS baixa_pdv_por INTEGER`).catch(()=>{});
      if (desfazer) {
        await pool.query(
          `UPDATE retiradas SET baixa_pdv=false, dt_baixa_pdv=NULL, baixa_pdv_por=NULL WHERE id=$1`,
          [parseInt(req.params.id)]
        );
      } else {
        await pool.query(
          `UPDATE retiradas SET baixa_pdv=true, dt_baixa_pdv=CURRENT_DATE, baixa_pdv_por=$2 WHERE id=$1`,
          [parseInt(req.params.id), req.user?.id || null]
        );
      }
      res.json({ ok:true });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PATCH /:id/baixa — funcionário registra pagamento antecipado ────────────
  r.patch('/:id/baixa', permitir('retiradas_pagamentos'), async (req, res) => {
    const id = parseInt(req.params.id);
    const { dtPagamento, valorPago } = req.body;
    const obs = req.body.obs ?? null;
    const marcarPago = req.body.marcarPago !== false && req.body.marcarPago !== 'false';
    try {
      const { rows } = await pool.query(
        `SELECT usuario_id, funcionario_id, politica_aquisicao_id FROM retiradas WHERE id=$1 AND loja_id=$2`, [id,req.user.lojaId]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Retirada não encontrada' });

      if(rows[0].politica_aquisicao_id)return res.status(409).json({ok:false,erro:'Use o pagamento registrado no histórico ou o relatório assinado.'});

      // Garantir colunas existem (idempotente)
      await Promise.all([
        pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pendente'`).catch(()=>{}),
        pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS dt_pagamento DATE`).catch(()=>{}),
        pool.query(`ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS pago_por INTEGER`).catch(()=>{}),
      ]);
      // Garantir que obs nunca é undefined (causa 'could not determine data type of parameter $4')
      const novoStatus = marcarPago ? 'pago' : 'pendente';

      const obsVal = (obs != null && obs !== '') ? String(obs) : null;
      await pool.query(`
        UPDATE retiradas SET
          status       = $1,
          saldo_restante = CASE WHEN $1='pago' THEN 0 ELSE COALESCE(saldo_restante,valor_total) END,
          dt_pagamento = CASE WHEN $1='pago' THEN COALESCE($2::date, CURRENT_DATE) ELSE dt_pagamento END,
          pago_por     = CASE WHEN $1='pago' THEN $3 ELSE pago_por END,
          observacao   = CASE WHEN $4::text IS NOT NULL THEN COALESCE(observacao||' | ','') || $4::text ELSE observacao END
        WHERE id = $5
      `, [novoStatus, dtPagamento||null, req.user?.id, obsVal, id]);

      res.json({ ok:true, msg: novoStatus === 'pago' ? 'Retirada marcada como paga' : 'Retirada mantida pendente' });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PATCH /:id/reabrir — admin/gestor reabre retirada paga ─────────────────
  r.patch('/:id/reabrir', permitir('retiradas_pagamentos'), async (req, res) => {
    try {
      await alterarRetirada(pool, req, Number(req.params.id), {}, true);
      res.json({ ok:true });
    } catch(e) { res.status(e.status || 500).json({ ok:false, erro:e.message }); }
  });

  // ── DELETE /:id ────────────────────────────────────────────────────────────
  r.delete('/:id', permitir('retiradas_editar'), async (req, res) => {
    try {
      const d=await pool.query(`DELETE FROM retiradas WHERE id=$1 AND loja_id=$2 AND politica_aquisicao_id IS NULL`,[parseInt(req.params.id),req.user.lojaId]);
      if(!d.rowCount)return res.status(409).json({ok:false,erro:'Registro indisponível ou protegido pela política de retiradas.'});
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  return r;
};
