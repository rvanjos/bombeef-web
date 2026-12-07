/**
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Sistema de Gestão Interna Bom Beef Valinhos
 * Uso exclusivo. Reprodução, cópia ou redistribuição proibidas.
 * © 2024-2025 AR Boutique de Carnes LTDA
 */
/**
 * routes/validade.js — M4: Controle de Validades
 *
 * Rotas:
 *   GET    /api/validade              → lista itens
 *   POST   /api/validade              → cadastra item
 *   PUT    /api/validade/:id          → atualiza (conferência, ação, código)
 *   DELETE /api/validade/:id          → remove
 *   POST   /api/validade/import       → importa planilha XLSX
 *   POST   /api/validade/:id/vincular → vincula produto_id pelo código
 *   GET    /api/validade/kpis         → KPIs de validade
 */

const express  = require('express');
const multer   = require('multer');
const XLSX     = require('xlsx');
const autenticar = require('../middleware/auth');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: (parseInt(process.env.UPLOAD_MAX_MB) || 15) * 1024 * 1024 },
});

const events = require('../lib/events');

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
        _pub('validade', { type: 'validade_atualizado' });
      }
      return orig(body);
    };
    next();
  });


  // ── Init tabela ────────────────────────────────────────────────────────────
  async function initTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS validade_items (
        id                  SERIAL PRIMARY KEY,
        produto_id          INTEGER,
        codigo              TEXT,
        descricao           TEXT NOT NULL,
        data_validade       DATE,
        lote                TEXT,
        acao_antes_vencer   TEXT,
        ultima_conferencia  DATE,
        responsavel         TEXT,
        qtd_unidades        INTEGER DEFAULT 0,
        peso_total_kg       NUMERIC(8,3),
        preco_custo         NUMERIC(10,4) DEFAULT 0,
        status              TEXT DEFAULT 'ok',
        dias_alerta         INTEGER DEFAULT 7,
        localizacao         TEXT,
        observacao          TEXT,
        criado_em           TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em       TIMESTAMPTZ DEFAULT NOW(),
        loja_id             INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});

    // Garante colunas novas
    const needed = [
      ['preco_custo',   'NUMERIC(10,4) DEFAULT 0'],
      ['localizacao',   'TEXT'],
      ['qtd_unidades',  'INTEGER DEFAULT 0'],
      ['dias_alerta',   'INTEGER DEFAULT 7'],
      ['atualizado_em',  'TIMESTAMPTZ DEFAULT NOW()'],
      ['resolucao',      'TEXT'],
      ['dt_resolucao',   'DATE'],
      ['obs_resolucao',  'TEXT'],
      ['encerrado_por',  'TEXT'],
      ['status',         "TEXT DEFAULT 'ativo'"],
      ['desc_original',  'TEXT'],
      ['peso_total_kg',  'NUMERIC(8,3)'],
      ['data_recebimento','DATE'],
    ];
    for (const [col, def] of needed) {
      await pool.query(`ALTER TABLE validade_items ADD COLUMN IF NOT EXISTS ${col} ${def}`).catch(() => {});
    }

    // Remove constraint de status que pode conflitar
    await pool.query(`ALTER TABLE validade_items DROP CONSTRAINT IF EXISTS validade_items_status_check`).catch(() => {});

    // Tabela de confirmações de validade
    await pool.query(`
      CREATE TABLE IF NOT EXISTS validade_confirmacoes (
        id              SERIAL PRIMARY KEY,
        item_id         INTEGER NOT NULL,
        usuario_id      INTEGER,
        usuario_nome    TEXT,
        acao_hash       TEXT,
        confirmado_em   TIMESTAMPTZ DEFAULT NOW(),
        loja_id          INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_val_conf_item ON validade_confirmacoes(item_id)`).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS validade_internos (
        id              SERIAL PRIMARY KEY,
        nome            TEXT NOT NULL,
        marca           TEXT,
        lote            TEXT,
        data_abertura   DATE NOT NULL,
        prazo_dias      INTEGER NOT NULL DEFAULT 30 CHECK (prazo_dias > 0),
        data_validade   DATE NOT NULL,
        dias_alerta     INTEGER NOT NULL DEFAULT 5,
        localizacao     TEXT,
        responsavel     TEXT,
        observacao      TEXT,
        status          TEXT NOT NULL DEFAULT 'ativo',
        encerrado_em    TIMESTAMPTZ,
        encerrado_por   TEXT,
        criado_por      TEXT,
        criado_em       TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em   TIMESTAMPTZ DEFAULT NOW(),
        loja_id          INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_val_int_status_data ON validade_internos(status, data_validade)`).catch(() => {});
    await pool.query(`
      CREATE TABLE IF NOT EXISTS validade_interno_anexos (
        id            SERIAL PRIMARY KEY,
        interno_id    INTEGER NOT NULL REFERENCES validade_internos(id) ON DELETE CASCADE,
        nome_arquivo  TEXT NOT NULL,
        mime_type     TEXT NOT NULL,
        tamanho_bytes INTEGER NOT NULL,
        conteudo      BYTEA NOT NULL,
        descricao     TEXT,
        criado_por    TEXT,
        criado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_val_int_anexos_item ON validade_interno_anexos(interno_id, criado_em DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_validade_interno_anexos_loja ON validade_interno_anexos(loja_id)`);
    await pool.query(`ALTER TABLE validade_interno_anexos ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE validade_interno_anexos FORCE ROW LEVEL SECURITY`);
    await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON validade_interno_anexos`);
    await pool.query(`CREATE POLICY bb_isolamento_loja ON validade_interno_anexos
      USING (current_setting('app.bb_system',true)='1' OR (NULLIF(current_setting('app.loja_id',true),'') IS NOT NULL AND loja_id=NULLIF(current_setting('app.loja_id',true),'')::integer))
      WITH CHECK (current_setting('app.bb_system',true)='1' OR (NULLIF(current_setting('app.loja_id',true),'') IS NOT NULL AND loja_id=NULLIF(current_setting('app.loja_id',true),'')::integer))`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS validade_documentos (
        id             SERIAL PRIMARY KEY,
        nome           TEXT NOT NULL,
        descricao      TEXT,
        data_emissao   DATE,
        data_validade  DATE NOT NULL,
        dias_alerta    INTEGER NOT NULL DEFAULT 30 CHECK (dias_alerta >= 0),
        nome_arquivo   TEXT,
        mime_type      TEXT,
        tamanho_bytes  INTEGER,
        conteudo       BYTEA,
        criado_por     TEXT,
        criado_em      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        loja_id        INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_validade_documentos_data ON validade_documentos(data_validade)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_validade_documentos_loja ON validade_documentos(loja_id)`);
    await pool.query(`ALTER TABLE validade_documentos ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE validade_documentos FORCE ROW LEVEL SECURITY`);
    await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON validade_documentos`);
    await pool.query(`CREATE POLICY bb_isolamento_loja ON validade_documentos
      USING (current_setting('app.bb_system',true)='1' OR (NULLIF(current_setting('app.loja_id',true),'') IS NOT NULL AND loja_id=NULLIF(current_setting('app.loja_id',true),'')::integer))
      WITH CHECK (current_setting('app.bb_system',true)='1' OR (NULLIF(current_setting('app.loja_id',true),'') IS NOT NULL AND loja_id=NULLIF(current_setting('app.loja_id',true),'')::integer))`);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_val_codigo    ON validade_items(codigo);
      CREATE INDEX IF NOT EXISTS idx_val_validade  ON validade_items(data_validade);
      CREATE INDEX IF NOT EXISTS idx_val_status    ON validade_items(status);
    `).catch(() => {});
  }
  initTable().catch(e => console.error('[validade] initTable:', e.message));

  const tiposDocumento = new Set([
    'application/pdf','image/png','image/jpeg','image/webp',
    'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]);
  function validarDocumento(req,res){
    if(!req.file)return true;
    if(!tiposDocumento.has(req.file.mimetype)){res.status(400).json({ok:false,erro:'Formato não permitido. Envie PDF, imagem, Word ou Excel'});return false;}
    if(req.file.size>15*1024*1024){res.status(400).json({ok:false,erro:'O arquivo deve ter no máximo 15 MB'});return false;}
    return true;
  }

  // ── Documentos sanitários, licenças e certificados ─────────────────────
  r.get('/documentos', async (_req,res)=>{
    try{
      const {rows}=await pool.query(`SELECT id,nome,descricao,data_emissao,data_validade,dias_alerta,nome_arquivo,mime_type,tamanho_bytes,criado_por,criado_em,atualizado_em,
        (data_validade-CURRENT_DATE) AS dias_restantes,
        CASE WHEN data_validade<CURRENT_DATE THEN 'vencido' WHEN data_validade<=CURRENT_DATE+(dias_alerta||' days')::interval THEN 'alerta' ELSE 'valido' END AS situacao
        FROM validade_documentos ORDER BY data_validade ASC,nome ASC`);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/documentos',upload.single('arquivo'),async(req,res)=>{
    if(!validarDocumento(req,res))return;
    const v=req.body||{};
    if(!String(v.nome||'').trim()||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(v.dataValidade||'')))return res.status(400).json({ok:false,erro:'Nome e data de validade são obrigatórios'});
    if(v.dataEmissao&&v.dataEmissao>v.dataValidade)return res.status(400).json({ok:false,erro:'A emissão não pode ser posterior à validade'});
    try{
      const {rows}=await pool.query(`INSERT INTO validade_documentos(nome,descricao,data_emissao,data_validade,dias_alerta,nome_arquivo,mime_type,tamanho_bytes,conteudo,criado_por)
        VALUES($1,$2,$3::date,$4::date,$5,$6,$7,$8,$9,$10) RETURNING id`,[
        String(v.nome).trim(),String(v.descricao||'').trim()||null,v.dataEmissao||null,v.dataValidade,Math.max(0,parseInt(v.diasAlerta||30)),
        req.file?.originalname||null,req.file?.mimetype||null,req.file?.size||null,req.file?.buffer||null,req.user?.nome||req.user?.email||null]);
      res.json({ok:true,data:rows[0]});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.put('/documentos/:id',upload.single('arquivo'),async(req,res)=>{
    if(!validarDocumento(req,res))return;
    const v=req.body||{};
    if(!String(v.nome||'').trim()||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(v.dataValidade||'')))return res.status(400).json({ok:false,erro:'Nome e data de validade são obrigatórios'});
    if(v.dataEmissao&&v.dataEmissao>v.dataValidade)return res.status(400).json({ok:false,erro:'A emissão não pode ser posterior à validade'});
    try{
      const {rowCount}=await pool.query(`UPDATE validade_documentos SET nome=$1,descricao=$2,data_emissao=$3::date,data_validade=$4::date,dias_alerta=$5,
        nome_arquivo=CASE WHEN $6::text IS NULL THEN nome_arquivo ELSE $6 END,mime_type=CASE WHEN $6::text IS NULL THEN mime_type ELSE $7 END,
        tamanho_bytes=CASE WHEN $6::text IS NULL THEN tamanho_bytes ELSE $8 END,conteudo=CASE WHEN $6::text IS NULL THEN conteudo ELSE $9 END,atualizado_em=NOW() WHERE id=$10`,[
        String(v.nome).trim(),String(v.descricao||'').trim()||null,v.dataEmissao||null,v.dataValidade,Math.max(0,parseInt(v.diasAlerta||30)),
        req.file?.originalname||null,req.file?.mimetype||null,req.file?.size||null,req.file?.buffer||null,req.params.id]);
      if(!rowCount)return res.status(404).json({ok:false,erro:'Documento não encontrado'});res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/documentos/:id/download',async(req,res)=>{
    try{
      const {rows}=await pool.query(`SELECT nome_arquivo,mime_type,conteudo FROM validade_documentos WHERE id=$1`,[req.params.id]);
      if(!rows.length||!rows[0].conteudo)return res.status(404).json({ok:false,erro:'Arquivo não encontrado'});
      const d=rows[0],original=String(d.nome_arquivo||'documento').replace(/[\r\n"]/g,'_');
      const ascii=original.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^\x20-\x7e]/g,'_');
      res.setHeader('Content-Type',d.mime_type||'application/octet-stream');res.setHeader('Content-Disposition',`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(original)}`);res.send(d.conteudo);
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.delete('/documentos/:id',async(req,res)=>{
    try{const d=await pool.query(`DELETE FROM validade_documentos WHERE id=$1`,[req.params.id]);if(!d.rowCount)return res.status(404).json({ok:false,erro:'Documento não encontrado'});res.json({ok:true});}
    catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── Produtos internos abertos para uso na produção ───────────────────────
  r.get('/internos', async (req, res) => {
    try {
      const historico = req.query.historico === '1';
      const { rows } = await pool.query(`
        SELECT *,
          (data_validade - CURRENT_DATE) AS dias_restantes,
          CASE WHEN status != 'ativo' THEN status
               WHEN data_validade < CURRENT_DATE THEN 'vencido'
               WHEN data_validade <= CURRENT_DATE + (dias_alerta || ' days')::interval THEN 'alerta'
               ELSE 'ok' END AS situacao
        FROM validade_internos
        WHERE ($1::boolean = true OR status='ativo')
        ORDER BY CASE WHEN status='ativo' THEN 0 ELSE 1 END, data_validade ASC, nome ASC
      `, [historico]);
      const { rows:modelos } = await pool.query(`
        SELECT DISTINCT ON (LOWER(nome)) nome, prazo_dias, dias_alerta, localizacao
        FROM validade_internos ORDER BY LOWER(nome), criado_em DESC
      `);
      res.json({ ok:true, data:rows, modelos });
    } catch (e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.post('/internos', async (req, res) => {
    const v=req.body||{};
    const prazo=parseInt(v.prazoDias||0);
    if(!String(v.nome||'').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(String(v.dataAbertura||'')) || prazo<1) {
      return res.status(400).json({ok:false,erro:'Produto, data de abertura e prazo são obrigatórios'});
    }
    try {
      const {rows}=await pool.query(`
        INSERT INTO validade_internos
          (nome,marca,lote,data_abertura,prazo_dias,data_validade,dias_alerta,localizacao,responsavel,observacao,criado_por)
        VALUES ($1,$2,$3,$4::date,$5,$4::date+$5::integer,$6,$7,$8,$9,$10)
        RETURNING *
      `,[String(v.nome).trim(),v.marca||null,v.lote||null,v.dataAbertura,prazo,
        Math.max(0,parseInt(v.diasAlerta??5)),v.localizacao||null,v.responsavel||null,
        v.observacao||null,req.user?.nome||req.user?.email||null]);
      res.json({ok:true,data:rows[0]});
    } catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.put('/internos/:id', async (req,res)=>{
    const v=req.body||{}; const prazo=parseInt(v.prazoDias||0);
    if(!String(v.nome||'').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(String(v.dataAbertura||'')) || prazo<1) {
      return res.status(400).json({ok:false,erro:'Produto, data de abertura e prazo são obrigatórios'});
    }
    try{
      const {rowCount}=await pool.query(`UPDATE validade_internos SET
        nome=$1,marca=$2,lote=$3,data_abertura=$4::date,prazo_dias=$5,data_validade=$4::date+$5::integer,
        dias_alerta=$6,localizacao=$7,responsavel=$8,observacao=$9,atualizado_em=NOW()
        WHERE id=$10`,[String(v.nome).trim(),v.marca||null,v.lote||null,v.dataAbertura,prazo,
        Math.max(0,parseInt(v.diasAlerta??5)),v.localizacao||null,v.responsavel||null,v.observacao||null,req.params.id]);
      if(!rowCount)return res.status(404).json({ok:false,erro:'Item não encontrado'});
      res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.patch('/internos/:id/status', async (req,res)=>{
    const status=String(req.body?.status||'');
    if(!['ativo','consumido','descartado'].includes(status))return res.status(400).json({ok:false,erro:'Status inválido'});
    try{
      const {rowCount}=await pool.query(`UPDATE validade_internos SET status=$1,
        encerrado_em=CASE WHEN $1='ativo' THEN NULL ELSE NOW() END,
        encerrado_por=CASE WHEN $1='ativo' THEN NULL ELSE $2 END, atualizado_em=NOW() WHERE id=$3`,
        [status,req.user?.nome||req.user?.email||null,req.params.id]);
      if(!rowCount)return res.status(404).json({ok:false,erro:'Item não encontrado'});
      res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/internos/:id/anexos', async (req,res)=>{
    try {
      const {rows}=await pool.query(`SELECT id,interno_id,nome_arquivo,mime_type,tamanho_bytes,descricao,criado_por,criado_em FROM validade_interno_anexos WHERE interno_id=$1 ORDER BY criado_em DESC`,[req.params.id]);
      res.json({ok:true,data:rows});
    } catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/internos/:id/anexos', upload.single('arquivo'), async (req,res)=>{
    const permitidos=new Set(['application/pdf','image/png','image/jpeg','image/webp']);
    if(!req.file)return res.status(400).json({ok:false,erro:'Selecione um arquivo'});
    if(!permitidos.has(req.file.mimetype))return res.status(400).json({ok:false,erro:'Envie PDF, PNG, JPG ou WEBP'});
    if(req.file.size>10*1024*1024)return res.status(400).json({ok:false,erro:'O arquivo deve ter no máximo 10 MB'});
    try {
      const existe=await pool.query(`SELECT 1 FROM validade_internos WHERE id=$1`,[req.params.id]);
      if(!existe.rowCount)return res.status(404).json({ok:false,erro:'Produto interno não encontrado'});
      const {rows}=await pool.query(`INSERT INTO validade_interno_anexos(interno_id,nome_arquivo,mime_type,tamanho_bytes,conteudo,descricao,criado_por) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,nome_arquivo,mime_type,tamanho_bytes,descricao,criado_por,criado_em`,[req.params.id,req.file.originalname,req.file.mimetype,req.file.size,req.file.buffer,String(req.body?.descricao||'').trim()||null,req.user?.nome||req.user?.email||null]);
      res.json({ok:true,data:rows[0]});
    } catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/internos/anexos/:anexoId/download', async (req,res)=>{
    try {
      const {rows}=await pool.query(`SELECT nome_arquivo,mime_type,conteudo FROM validade_interno_anexos WHERE id=$1`,[req.params.anexoId]);
      if(!rows.length)return res.status(404).json({ok:false,erro:'Documento não encontrado'});
      const a=rows[0];
      const nomeOriginal=String(a.nome_arquivo||'documento').replace(/[\r\n"]/g,'_');
      const nomeAscii=nomeOriginal.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^\x20-\x7E]/g,'_');
      res.setHeader('Content-Type',a.mime_type||'application/octet-stream');
      res.setHeader('Content-Disposition',`attachment; filename="${nomeAscii}"; filename*=UTF-8''${encodeURIComponent(nomeOriginal)}`);
      res.send(a.conteudo);
    } catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.delete('/internos/anexos/:anexoId', async (req,res)=>{
    try { const d=await pool.query(`DELETE FROM validade_interno_anexos WHERE id=$1`,[req.params.anexoId]); if(!d.rowCount)return res.status(404).json({ok:false,erro:'Documento não encontrado'}); res.json({ok:true}); }
    catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── Helper: atualiza status baseado na data ────────────────────────────────
  async function atualizarStatus() {
    const res = await pool.query(`
      UPDATE validade_items SET
        status = CASE
          WHEN data_validade < CURRENT_DATE THEN 'vencido'
          WHEN data_validade <= CURRENT_DATE + (COALESCE(dias_alerta, 7) || ' days')::INTERVAL THEN 'alerta'
          ELSE 'ok'
        END,
        atualizado_em = NOW()
      WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
        AND data_validade IS NOT NULL
      RETURNING id, status
    `);
    const vendidosSobrescritos = res.rows.filter(r => r.status === 'vendido');
    if (vendidosSobrescritos.length) {
      console.error('[atualizarStatus] ⚠️ SOBRESCREVEU vendidos:', vendidosSobrescritos);
    }
    console.log(`[atualizarStatus] atualizou ${res.rowCount} itens. statuses: ${JSON.stringify(res.rows.map(r=>r.status).reduce((a,s)=>{a[s]=(a[s]||0)+1;return a},{}))}` );
  }

  // ── GET /kpis ──────────────────────────────────────────────────────────────
  r.get('/kpis', async (req, res) => {
    try {
      await atualizarStatus();
      const { rows } = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'ok')        AS ok,
          COUNT(*) FILTER (WHERE status = 'alerta')    AS alerta,
          COUNT(*) FILTER (WHERE status = 'vencido')   AS vencidos,
          COUNT(*) FILTER (WHERE status = 'descartado' AND data_validade >= DATE_TRUNC('month', NOW())) AS descartados_mes,
          COUNT(*) FILTER (WHERE codigo IS NULL OR codigo = '') AS sem_codigo
        FROM validade_items
        WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL OR data_validade >= DATE_TRUNC('month', NOW())
      `);
      res.json({ ok: true, data: {
        ok:            parseInt(rows[0].ok),
        alerta:        parseInt(rows[0].alerta),
        vencidos:      parseInt(rows[0].vencidos),
        descartadosMes: parseInt(rows[0].descartados_mes),
        semCodigo:     parseInt(rows[0].sem_codigo),
      }});
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /dedup — remove duplicatas (temporário) ──────────────────────────────
  r.post('/dedup', async (req, res) => {
    try {
      // Encontra e remove duplicatas mantendo o registro mais antigo (menor id)
      const { rows: dups } = await pool.query(`
        SELECT codigo, descricao, data_validade, array_agg(id ORDER BY id ASC) AS ids
        FROM validade_items
        WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
        GROUP BY codigo, descricao, data_validade
        HAVING COUNT(*) > 1
      `);

      let arquivados = 0;
      for (const dup of dups) {
        // Mantém o primeiro ativo e arquiva os demais sem apagar do banco.
        const idsArquivar = dup.ids.slice(1);
        if (idsArquivar.length) {
          const r = await pool.query(`
            UPDATE validade_items SET
              status='arquivado',
              resolucao='duplicata',
              obs_resolucao=COALESCE(obs_resolucao,'Arquivado automaticamente como duplicata'),
              dt_resolucao=COALESCE(dt_resolucao,CURRENT_DATE),
              encerrado_por=COALESCE(encerrado_por,'sistema'),
              atualizado_em=NOW()
            WHERE id = ANY($1::int[])
          `, [idsArquivar]);
          arquivados += r.rowCount;
        }
      }
      res.json({ ok: true, duplicatas: dups.length, arquivados, removidos:0 });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /dedup-check — conta duplicatas ────────────────────────────────────
  r.get('/dedup-check', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT codigo, descricao, data_validade, COUNT(*) as qtd, array_agg(id ORDER BY id) as ids
        FROM validade_items
        WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
        GROUP BY codigo, descricao, data_validade
        HAVING COUNT(*) > 1
        ORDER BY qtd DESC LIMIT 20
      `);
      res.json({ ok: true, data: rows, total: rows.length });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET / ──────────────────────────────────────────────────────────────────
  r.get('/', async (req, res) => {
    try {
      await atualizarStatus();
      const { status, busca, semCodigo } = req.query;
      const conds = [], params = [];

      if (semCodigo === 'true') conds.push(`(codigo IS NULL OR codigo = '')`);
      if (status && status !== 'todos') { params.push(status); conds.push(`status = $${params.length}`); }
      if (busca) {
        params.push(`%${busca}%`);
        conds.push(`(descricao ILIKE $${params.length} OR codigo ILIKE $${params.length} OR lote ILIKE $${params.length})`);
      }
      conds.push(`status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL`);

      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const { rows } = await pool.query(
        `SELECT vi.*, p.descricao AS prod_descricao, p.preco_custo, p.categoria, p.setor
         FROM validade_items vi
         LEFT JOIN produtos p ON p.loja_id=vi.loja_id AND
           (p.id=vi.produto_id OR (vi.produto_id IS NULL AND p.codigo=vi.codigo))
         ${where} ORDER BY vi.data_validade ASC NULLS LAST, vi.descricao ASC`,
        params
      );
      // Serializa datas como strings YYYY-MM-DD para o frontend
      const data = rows.map(r => ({
        ...r,
        data_recebimento: r.data_recebimento instanceof Date
          ? r.data_recebimento.toISOString().slice(0, 10)
          : r.data_recebimento ? String(r.data_recebimento).slice(0, 10) : null,
        data_validade: r.data_validade instanceof Date
          ? r.data_validade.toISOString().slice(0, 10)
          : r.data_validade ? String(r.data_validade).slice(0, 10) : null,
        ultima_conferencia: r.ultima_conferencia instanceof Date
          ? r.ultima_conferencia.toISOString().slice(0, 10)
          : r.ultima_conferencia ? String(r.ultima_conferencia).slice(0, 10) : null,
      }));
      res.json({ ok: true, data, total: data.length });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /:id — carrega um item individual para edição ──────────────────────
  r.get('/:id(\\d+)', async (req, res) => {
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ ok:false, erro:'ID inválido' });
    try {
      const { rows } = await pool.query(
        `SELECT vi.*, p.descricao AS prod_descricao, p.preco_custo AS produto_preco_custo, p.categoria
           FROM validade_items vi
           LEFT JOIN produtos p ON p.id = vi.produto_id
          WHERE vi.id=$1
          LIMIT 1`,
        [id]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Item de validade não encontrado' });
      const r0 = rows[0];
      const fmt = v => v instanceof Date ? v.toISOString().slice(0,10) : v ? String(v).slice(0,10) : null;
      res.json({
        ok:true,
        data:{
          ...r0,
          preco_custo: r0.preco_custo ?? r0.produto_preco_custo ?? 0,
          data_recebimento: fmt(r0.data_recebimento),
          data_validade: fmt(r0.data_validade),
          ultima_conferencia: fmt(r0.ultima_conferencia),
          dt_resolucao: fmt(r0.dt_resolucao),
        }
      });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PUT /:id/reativar ────────────────────────────────────────────────────────
  r.put('/:id/reativar', async (req, res) => {
    const id = parseInt(req.params.id);
    try {
      const { rows } = await pool.query(`
        UPDATE validade_items
        SET status = 'ok',
            resolucao = NULL,
            obs_resolucao = NULL,
            dt_resolucao = NULL,
            encerrado_por = NULL,
            atualizado_em = NOW()
        WHERE id = $1
        RETURNING id, descricao, status
      `, [id]);
      if (!rows.length) return res.status(404).json({ ok: false, erro: 'Item não encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /alertas-confirmacao — produtos ≤7 dias com ação não confirmada ──────
  r.get('/alertas-confirmacao', async (req, res) => {
    try {
      const usuario_id = req.user?.id || req.usuario?.id || 0;
      const { rows } = await pool.query(`
        SELECT
          v.id, v.descricao, v.lote, v.qtd_unidades,
          TO_CHAR(v.data_validade, 'YYYY-MM-DD') AS data_validade,
          v.localizacao AS local_estoque, v.acao_antes_vencer,
          v.peso_total_kg,
          (v.data_validade::date - CURRENT_DATE) AS dias_restantes,
          MD5(v.acao_antes_vencer) AS acao_hash
        FROM validade_items v
        WHERE v.status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
          AND v.acao_antes_vencer IS NOT NULL AND v.acao_antes_vencer != ''
          AND v.data_validade IS NOT NULL
          AND v.data_validade::date <= CURRENT_DATE + INTERVAL '7 days'
          AND NOT EXISTS (
            SELECT 1 FROM validade_confirmacoes vc
            WHERE vc.item_id = v.id
              AND vc.usuario_id = $1
              AND vc.acao_hash = MD5(v.acao_antes_vencer)
          )
        ORDER BY v.data_validade ASC
      `, [usuario_id || 0]);
      res.json({ ok: true, data: rows });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /confirmar-acoes — registra confirmação do usuário ──────────────────
  r.post('/confirmar-acoes', async (req, res) => {
    const { ids, usuario_nome } = req.body;
    const usuario_id = req.usuario?.id;
    if (!ids?.length) return res.json({ ok: true });
    try {
      // Busca hash atual de cada item
      const { rows: itens } = await pool.query(
        `SELECT id, MD5(acao_antes_vencer) AS acao_hash FROM validade_items WHERE id = ANY($1::int[])`,
        [ids]
      );
      for (const item of itens) {
        await pool.query(
          `INSERT INTO validade_confirmacoes (item_id, usuario_id, usuario_nome, acao_hash)
           VALUES ($1, $2, $3, $4)`,
          [item.id, usuario_id || null, usuario_nome || null, item.acao_hash]
        );
      }
      res.json({ ok: true, confirmados: itens.length });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /confirmacoes — histórico de confirmações (admin) ────────────────────
  r.get('/confirmacoes', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT vc.*, vi.descricao, vi.data_validade, vi.acao_antes_vencer
        FROM validade_confirmacoes vc
        LEFT JOIN validade_items vi ON vi.id = vc.item_id
        ORDER BY vc.confirmado_em DESC
        LIMIT 200
      `);
      res.json({ ok: true, data: rows });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /alertas-dashboard ─────────────────────────────────────────────────
  // Retorna produtos com ação cadastrada E próximos do vencimento (até 7 dias)
  r.get('/alertas-dashboard', async (req, res) => {
    try {
      await atualizarStatus();
      const diasAlerta = parseInt(req.query.dias || '7');
      const { rows } = await pool.query(`
        SELECT
          id, codigo, descricao, lote,
          qtd_unidades,
          TO_CHAR(data_validade, 'YYYY-MM-DD') AS data_validade,
          status, localizacao AS local_estoque, acao_antes_vencer,
          peso_total_kg,
          (CURRENT_DATE - data_validade::date) AS dias_vencido,
          (data_validade::date - CURRENT_DATE) AS dias_restantes
        FROM validade_items
        WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
          AND acao_antes_vencer IS NOT NULL
          AND acao_antes_vencer != ''
          AND data_validade IS NOT NULL
          AND data_validade::date <= CURRENT_DATE + ($1 || ' days')::INTERVAL
        ORDER BY data_validade ASC, descricao ASC
      `, [diasAlerta]);
      res.json({ ok: true, data: rows, total: rows.length });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST / ─────────────────────────────────────────────────────────────────
  r.post('/', async (req, res) => {
    const v = req.body;
    if (!v.descricao) return res.status(400).json({ ok: false, erro: 'descricao obrigatória' });
    try {
      // Tenta vincular produto pelo código
      let prodId = null;
      if (v.codigo) {
        const p = await pool.query(`SELECT id FROM produtos WHERE codigo = $1`, [v.codigo.trim()]);
        if (p.rows.length) prodId = p.rows[0].id;
      }
      const { rows } = await pool.query(`
        INSERT INTO validade_items
          (produto_id, codigo, descricao, data_validade, lote, acao_antes_vencer,
           ultima_conferencia, responsavel, qtd_unidades, dias_alerta, localizacao, observacao,
           peso_total_kg, data_recebimento, preco_custo)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        RETURNING *
      `, [
        prodId, v.codigo?.trim() || null, v.descricao.trim(),
        v.dataValidade || null, v.lote || null, v.acaoAntesVencer || null,
        v.ultimaConferencia || null, v.responsavel || null,
        parseInt(v.qtdUnidades || 0), parseInt(v.diasAlerta || 7),
        v.localizacao || null, v.observacao || null,
        v.pesoTotalKg ? parseFloat(v.pesoTotalKg) : null,
        v.dataRecebimento || null,
        v.precoCusto !== undefined && v.precoCusto !== null && v.precoCusto !== '' ? parseFloat(v.precoCusto) : 0,
      ]);
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── PUT /:id ───────────────────────────────────────────────────────────────
  r.put('/:id', async (req, res) => {
    const v = req.body;
    try {
      // Se tem código, busca produto para obter nome oficial e produto_id
      let prodId = v.produtoId || null;
      let descFinal = v.descricao || null;
      let descOriginal = null;
      if (v.codigo) {
        const p = await pool.query(
          `SELECT id, descricao FROM produtos WHERE codigo = $1 AND ativo = true LIMIT 1`,
          [v.codigo.trim()]
        );
        if (p.rows.length) {
          prodId = p.rows[0].id;
          // Salva nome original antes de sobrescrever (só se ainda não foi salvo)
          const cur = await pool.query(`SELECT descricao, desc_original FROM validade_items WHERE id=$1`, [parseInt(req.params.id)]);
          if (cur.rows.length && !cur.rows[0].desc_original) {
            descOriginal = cur.rows[0].descricao; // nome atual vira original
          }
          descFinal = p.rows[0].descricao; // sempre usa nome do cadastro
        }
      }

      const id = parseInt(req.params.id);
      const { rows, rowCount } = await pool.query(`
        UPDATE validade_items SET
          produto_id          = COALESCE($1, produto_id),
          codigo              = COALESCE($2, codigo),
          descricao           = COALESCE($3, descricao),
          desc_original       = COALESCE(desc_original, $15),
          data_validade       = COALESCE($4, data_validade),
          lote                = $5,
          acao_antes_vencer   = $6,
          ultima_conferencia  = $7,
          responsavel         = $8,
          qtd_unidades        = COALESCE($9, qtd_unidades),
          peso_total_kg       = $10,
          dias_alerta         = COALESCE($11, dias_alerta),
          localizacao         = $12,
          observacao          = $13,
          preco_custo         = COALESCE($17, preco_custo),
          data_recebimento    = $16,
          atualizado_em       = NOW()
        WHERE id = $14
        RETURNING *
      `, [
        prodId, v.codigo?.trim() || null, descFinal,
        v.dataValidade || null,
        v.lote === undefined ? null : (String(v.lote||'').trim() || null),
        v.acaoAntesVencer === undefined ? null : (String(v.acaoAntesVencer||'').trim() || null),
        v.ultimaConferencia || null,
        v.responsavel === undefined ? null : (String(v.responsavel||'').trim() || null),
        v.qtdUnidades !== undefined ? parseInt(v.qtdUnidades) : null,
        v.pesoTotalKg === null || v.pesoTotalKg === '' || v.pesoTotalKg === undefined ? null : parseFloat(v.pesoTotalKg),
        v.diasAlerta !== undefined ? parseInt(v.diasAlerta) : null,
        v.localizacao === undefined ? null : (String(v.localizacao||'').trim() || null),
        v.observacao === undefined ? null : (String(v.observacao||'').trim() || null),
        id, descOriginal,
        v.dataRecebimento || null,
        v.precoCusto !== undefined && v.precoCusto !== null && v.precoCusto !== '' ? parseFloat(v.precoCusto) : null,
      ]);
      if (!rowCount) return res.status(404).json({ ok:false, erro:'Item de validade não encontrado para atualização' });
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /:id/vincular ─────────────────────────────────────────────────────
  r.post('/:id/vincular', async (req, res) => {
    const { codigo } = req.body;
    if (!codigo) return res.status(400).json({ ok: false, erro: 'codigo obrigatório' });
    try {
      const { rows: prod } = await pool.query(
        `SELECT id, descricao, preco_custo, preco_venda FROM produtos WHERE codigo = $1`, [codigo.trim()]
      );
      if (!prod.length) return res.status(404).json({ ok: false, erro: 'Produto não encontrado com este código' });

      // Busca descrição atual para salvar como original (auditoria)
      const { rows: cur } = await pool.query(
        `SELECT descricao FROM validade_items WHERE id=$1`, [parseInt(req.params.id)]
      );
      const descAtual = cur[0]?.descricao || null;

      await pool.query(`
        UPDATE validade_items
        SET produto_id    = $1,
            codigo        = $2,
            descricao     = $3,
            desc_original = COALESCE(desc_original, $4),
            preco_custo   = $5,
            atualizado_em = NOW()
        WHERE id = $6
      `, [prod[0].id, codigo.trim(), prod[0].descricao,
          descAtual, parseFloat(prod[0].preco_custo||0), parseInt(req.params.id)]);

      res.json({ ok: true, produto: { ...prod[0], codigo: codigo.trim(), desc_original: descAtual } });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /auto-vincular — vincula itens sem código por nome ────────────────
  // Tenta casar cada item sem código com um produto do catálogo pelo nome
  r.post('/auto-vincular', async (req, res) => {
    try {
      // Busca todos os itens sem código
      const { rows: semCod } = await pool.query(
        `SELECT id, descricao FROM validade_items
         WHERE (codigo IS NULL OR codigo = '') AND status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL`
      );
      if (!semCod.length) return res.json({ ok: true, vinculados: 0, nao_encontrados: 0, detalhes: [] });

      // Busca todos os produtos ativos para casar
      const { rows: prods } = await pool.query(
        `SELECT id, codigo, descricao, preco_custo FROM produtos WHERE ativo = true`
      );

      // Função de normalização para comparação
      const norm = s => s.toUpperCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '') // remove acentos
        .replace(/[^A-Z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ').trim();

      // Índice de produtos pelo nome normalizado
      const prodIdx = {};
      for (const p of prods) {
        prodIdx[norm(p.descricao)] = p;
      }

      let vinculados = 0;
      const detalhes = [];

      for (const item of semCod) {
        const nItem = norm(item.descricao);
        // 1. Match exato
        let prod = prodIdx[nItem];
        // 2. Se não achou, tenta match parcial: produto cujo nome está contido no item ou vice-versa
        if (!prod) {
          for (const [nProd, p] of Object.entries(prodIdx)) {
            if (nItem.includes(nProd) || nProd.includes(nItem)) {
              // Prefere o match mais longo (mais específico)
              if (!prod || nProd.length > norm(prod.descricao).length) prod = p;
            }
          }
        }
        if (prod) {
          await pool.query(
            `UPDATE validade_items SET
               produto_id    = $1, codigo = $2,
               desc_original = COALESCE(desc_original, descricao),
               descricao     = $3, preco_custo = $4,
               atualizado_em = NOW()
             WHERE id = $5`,
            [prod.id, prod.codigo, prod.descricao, parseFloat(prod.preco_custo||0), item.id]
          );
          vinculados++;
          detalhes.push({ id: item.id, item: item.descricao, produto: prod.descricao, codigo: prod.codigo });
        } else {
          detalhes.push({ id: item.id, item: item.descricao, produto: null, codigo: null });
        }
      }

      res.json({ ok: true, vinculados, nao_encontrados: semCod.length - vinculados, detalhes });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /vincular-multiplos — vincula lista de ids com mesmo código ────────
  r.post('/vincular-multiplos', async (req, res) => {
    const { ids, codigo } = req.body;
    if (!ids?.length || !codigo) return res.status(400).json({ ok: false, erro: 'ids e codigo obrigatórios' });
    try {
      const { rows: prod } = await pool.query(
        `SELECT id, descricao, preco_custo FROM produtos WHERE codigo = $1 AND ativo = true LIMIT 1`,
        [codigo.trim()]
      );
      if (!prod.length) return res.status(404).json({ ok: false, erro: 'Produto não encontrado' });
      const p = prod[0];
      let count = 0;
      for (const id of ids) {
        await pool.query(
          `UPDATE validade_items SET
             produto_id    = $1, codigo = $2,
             desc_original = COALESCE(desc_original, descricao),
             descricao     = $3, preco_custo = $4,
             atualizado_em = NOW()
           WHERE id = $5`,
          [p.id, codigo.trim(), p.descricao, parseFloat(p.preco_custo||0), parseInt(id)]
        );
        count++;
      }
      res.json({ ok: true, vinculados: count, produto: p.descricao });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /encerrar-multiplos — marca vários como vendido/descartado/vencido ──
  r.post('/encerrar-multiplos', async (req, res) => {
    const { ids, resolucao } = req.body;
    if (!ids?.length) return res.status(400).json({ ok: false, erro: 'Informe os IDs' });
    const idsNum = ids.map(Number).filter(n => !isNaN(n) && n > 0);
    if (!idsNum.length) return res.status(400).json({ ok: false, erro: 'IDs inválidos' });
    const motivo = resolucao || 'vendido';
    // Para resolucao='vencimento', o status vira 'descartado' para entrar no histórico
    const novoStatus = motivo === 'vencimento' ? 'descartado' : motivo;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE validade_items
        SET status=$1, resolucao=$2, dt_resolucao=CURRENT_DATE, atualizado_em=NOW()
        WHERE id=ANY($3::int[])
        RETURNING id, status, resolucao, atualizado_em
      `, [novoStatus, motivo, idsNum]);
      console.log(`[validade] encerrar-multiplos: ids=${idsNum} motivo=${motivo} status=${novoStatus} rowCount=${result.rowCount}`);
      if (result.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, erro: 'Nenhum item encontrado com esses IDs' });
      }

      const divergenciasEstoque = [];
      // ── F1-07: se foi descarte por vencimento → gera perdas automaticamente
      if (novoStatus === 'descartado') {
          // Busca dados dos itens encerrados para gerar as perdas
          const { rows: itensDesc } = await client.query(`
            SELECT vi.id, vi.descricao, vi.codigo, vi.qtd_unidades,
                   vi.produto_id, vi.lote,
                   p.preco_custo
            FROM validade_items vi
            LEFT JOIN produtos p ON p.id = vi.produto_id
            WHERE vi.id = ANY($1::int[])
          `, [idsNum]);

          for (const item of itensDesc) {
            const dtHoje = new Date().toISOString().slice(0, 10);
            const mes    = dtHoje.slice(5, 7) + '/' + dtHoje.slice(0, 4);
            const qtd    = Math.abs(parseInt(item.qtd_unidades || 0));
            const valor  = parseFloat(item.preco_custo || 0) * qtd;

            // Cria registro em perdas (sem duplicar se já existir)
            const jaExiste = await client.query(
              `SELECT id FROM perdas WHERE validade_item_id = $1 LIMIT 1`,
              [item.id]
            );
            if (!jaExiste.rows.length) {
              await client.query(`
                INSERT INTO perdas
                  (validade_item_id, produto_id, descricao, motivo,
                   qtd_unidades, valor_perda, dt_perda, mes, usuario_id)
                VALUES ($1,$2,$3,'vencimento',$4,$5,$6,$7,$8)
              `, [item.id, item.produto_id || null,
                  item.descricao || item.codigo || 'Item vencido',
                  qtd, valor, dtHoje, mes, req.user?.id || null]);
            }

            // Registra a baixa de estoque somente até o saldo cadastral disponível.
            // A baixa da validade e a perda NÃO podem ser bloqueadas por divergência de estoque:
            // o item físico foi descartado e precisa sair do controle mesmo quando o cadastro está zerado/negativo.
            if (item.produto_id && qtd > 0) {
              const lock = await client.query('SELECT estoque FROM produtos WHERE id=$1 FOR UPDATE', [item.produto_id]);
              if (!lock.rows.length) {
                divergenciasEstoque.push({
                  itemId: item.id,
                  codigo: item.codigo,
                  solicitado: qtd,
                  disponivel: null,
                  baixadoEstoque: 0,
                  motivo: 'Produto não encontrado no cadastro de estoque'
                });
              } else {
                const estoqueAtual = parseFloat(lock.rows[0].estoque || 0);
                const disponivel = Math.max(0, estoqueAtual);
                const baixaEstoque = Math.min(qtd, disponivel);

                if (baixaEstoque > 0) {
                  const parcial = baixaEstoque < qtd;
                  const obs = 'Vencimento: ' + (item.descricao || item.codigo)
                    + (parcial ? ` | Baixa parcial de estoque: ${baixaEstoque} de ${qtd}; divergência cadastral` : '');
                  await client.query(`
                    INSERT INTO movimentos_estoque
                      (produto_id, produto_codigo, tipo_movimento, origem, origem_id,
                       quantidade, estoque_anterior, estoque_posterior, usuario_id, observacao)
                    SELECT p.id, p.codigo, 'VALIDADE', 'validade', $1,
                           -$2::numeric,
                           p.estoque,
                           GREATEST(0, p.estoque - $2::numeric),
                           $3, $4
                    FROM produtos p WHERE p.id = $5
                  `, [item.id, baixaEstoque, req.user?.id || null, obs, item.produto_id]);

                  await client.query(`
                    UPDATE produtos
                    SET estoque = GREATEST(0, estoque - $1), atualizado_em = NOW()
                    WHERE id = $2
                  `, [baixaEstoque, item.produto_id]);
                }

                if (baixaEstoque < qtd) {
                  divergenciasEstoque.push({
                    itemId: item.id,
                    codigo: item.codigo,
                    solicitado: qtd,
                    disponivel: estoqueAtual,
                    baixadoEstoque: baixaEstoque,
                    motivo: 'Estoque cadastral menor que a quantidade descartada'
                  });
                }
              }
            }
          }

      }
      await client.query('COMMIT');
      if (novoStatus === 'descartado') events.emit(app, 'VALIDADE_DESCARTADA', { ids:idsNum, motivo });
      res.json({
        ok: true,
        atualizados: result.rowCount,
        motivo,
        divergenciasEstoque,
        alerta: divergenciasEstoque.length
          ? `Baixa concluída. ${divergenciasEstoque.length} item(ns) tinham divergência de estoque e não impediram o descarte.`
          : null
      });
    } catch(e) {
      await client.query('ROLLBACK').catch(()=>{});
      res.status(500).json({ ok: false, erro: e.message });
    } finally { client.release(); }
  });

  // ── DELETE /multiplos — exclui vários itens de uma vez ──────────────────────
  r.delete('/multiplos', async (req, res) => {
    const idsRaw = req.body?.ids;
    if (!idsRaw?.length) return res.status(400).json({ ok: false, erro: 'Informe os IDs' });
    const ids = idsRaw.map(Number).filter(n => !isNaN(n) && n > 0);
    if (!ids.length) return res.status(400).json({ ok: false, erro: 'IDs inválidos' });
    try {
      const r = await pool.query(`
        UPDATE validade_items SET
          status='arquivado',
          resolucao='exclusao_manual',
          obs_resolucao=COALESCE(obs_resolucao,'Arquivado pela ação Excluir selecionados'),
          dt_resolucao=COALESCE(dt_resolucao,CURRENT_DATE),
          encerrado_por=COALESCE(encerrado_por,$2),
          atualizado_em=NOW()
        WHERE id=ANY($1::int[])
      `, [ids, req.user?.nome || req.user?.email || 'usuario']);
      res.json({ ok: true, arquivados: r.rowCount, removidos:0 });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── DELETE /limpar-tudo — admin apaga todos os itens de validade ────────────
  r.delete('/limpar-tudo', async (req, res) => {
    if (req.user?.perfil !== 'admin')
      return res.status(403).json({ ok: false, erro: 'Acesso restrito ao administrador' });
    try {
      const r = await pool.query(`
        UPDATE validade_items SET
          status='arquivado',
          resolucao='arquivamento_admin',
          obs_resolucao=COALESCE(obs_resolucao,'Arquivado por limpeza administrativa'),
          dt_resolucao=COALESCE(dt_resolucao,CURRENT_DATE),
          encerrado_por=COALESCE(encerrado_por,$1),
          atualizado_em=NOW()
        WHERE dt_resolucao IS NULL
      `, [req.user?.nome || req.user?.email || 'admin']);
      res.json({ ok: true, arquivados: r.rowCount, removidos:0 });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── DELETE /:id — encerra com motivo ──────────────────────────────────────
  r.delete('/:id', async (req, res) => {
    const { resolucao, obs_resolucao, encerrado_por, dt_resolucao } = req.body || {};
    // Mesmo mapeamento da rota em lote (/baixa): só 'vencimento' vira 'descartado'
    // (que é o que dispara a geração de perda). Os demais motivos ficam como estão —
    // o item some da lista ativa por causa do dt_resolucao, não do status.
    const motivo = resolucao || 'outro';
    const novoStatus = motivo === 'vencimento' ? 'descartado' : motivo;
    try {
      await pool.query(
        `UPDATE validade_items SET
           status=$1, resolucao=$2, obs_resolucao=$3,
           encerrado_por=$4, dt_resolucao=COALESCE($5::date,CURRENT_DATE),
           atualizado_em=NOW()
         WHERE id=$6`,
        [novoStatus, resolucao||'outro', obs_resolucao||null, encerrado_por||null,
         dt_resolucao||null, parseInt(req.params.id)]
      );
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /historico ─────────────────────────────────────────────────────────
  // ── GET /analise-financeira — valor em risco + ranking (F2.5) ────────────
  r.get('/analise-financeira', async (req, res) => {
    try {
      await atualizarStatus();

      const [risco, ranking, perdas_mes, perdas_12m] = await Promise.all([
        // Valor financeiro em risco por faixa de vencimento
        pool.query(`
          SELECT
            SUM(CASE WHEN data_validade < CURRENT_DATE
              THEN COALESCE(peso_total_kg, qtd_unidades * 0.001) * COALESCE(preco_custo, 0) ELSE 0 END) AS valor_vencido,
            SUM(CASE WHEN data_validade BETWEEN CURRENT_DATE AND CURRENT_DATE+3
              THEN COALESCE(peso_total_kg, qtd_unidades * 0.001) * COALESCE(preco_custo, 0) ELSE 0 END) AS valor_critico_3d,
            SUM(CASE WHEN data_validade BETWEEN CURRENT_DATE+4 AND CURRENT_DATE+7
              THEN COALESCE(peso_total_kg, qtd_unidades * 0.001) * COALESCE(preco_custo, 0) ELSE 0 END) AS valor_alerta_7d,
            SUM(CASE WHEN data_validade BETWEEN CURRENT_DATE+8 AND CURRENT_DATE+15
              THEN COALESCE(peso_total_kg, qtd_unidades * 0.001) * COALESCE(preco_custo, 0) ELSE 0 END) AS valor_atencao_15d,
            COUNT(*) FILTER (WHERE data_validade < CURRENT_DATE) AS qtd_vencidos,
            COUNT(*) FILTER (WHERE data_validade BETWEEN CURRENT_DATE AND CURRENT_DATE+3) AS qtd_criticos,
            COUNT(*) FILTER (WHERE data_validade BETWEEN CURRENT_DATE+4 AND CURRENT_DATE+7) AS qtd_alertas,
            COUNT(*) FILTER (WHERE data_validade BETWEEN CURRENT_DATE+8 AND CURRENT_DATE+15) AS qtd_atencao
          FROM validade_items
          WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
        `),
        // Ranking de produtos com maior valor em risco (próximos 15 dias)
        pool.query(`
          SELECT
            descricao,
            codigo,
            data_validade,
            status,
            COALESCE(peso_total_kg, qtd_unidades * 0.001) AS qtd,
            COALESCE(preco_custo, 0) AS preco_custo,
            ROUND(COALESCE(peso_total_kg, qtd_unidades * 0.001) * COALESCE(preco_custo, 0), 2) AS valor_risco,
            (data_validade::date - CURRENT_DATE) AS dias_restantes,
            acao_antes_vencer,
            localizacao
          FROM validade_items
          WHERE status NOT IN ('descartado','vendido','devolucao') AND dt_resolucao IS NULL
            AND data_validade <= CURRENT_DATE + 15
            AND COALESCE(preco_custo, 0) > 0
          ORDER BY valor_risco DESC
          LIMIT 20
        `),
        // Perdas do mês atual (vinculadas a movimentos_estoque)
        pool.query(`
          SELECT
            COALESCE(SUM(valor_perda),0) AS total_mes,
            COUNT(*) AS qtd_mes
          FROM perdas
          WHERE mes = TO_CHAR(NOW(),'MM/YYYY')
        `),
        // Perdas dos últimos 12 meses (para tendência)
        pool.query(`
          SELECT
            mes,
            COALESCE(SUM(valor_perda),0) AS total,
            COUNT(*) AS qtd
          FROM perdas
          GROUP BY mes
          ORDER BY
            SPLIT_PART(mes,'/',2)::int DESC,
            SPLIT_PART(mes,'/',1)::int DESC
          LIMIT 12
        `),
      ]);

      const r = risco.rows[0];
      const valorVencido  = parseFloat(r.valor_vencido || 0);
      const valorCritico  = parseFloat(r.valor_critico_3d || 0);
      const valorAlerta   = parseFloat(r.valor_alerta_7d || 0);
      const valorAtencao  = parseFloat(r.valor_atencao_15d || 0);
      const totalRisco    = valorVencido + valorCritico + valorAlerta;

      // Sugestões operacionais para os itens críticos
      const sugestoes = ranking.rows.map(item => {
        const dias = parseInt(item.dias_restantes || 0);
        let sugestao = null;
        const qtdNum = parseFloat(item.qtd || 0);

        if (dias < 0)       sugestao = 'Descartar imediatamente — produto vencido';
        else if (dias <= 2) sugestao = 'Exposição prioritária urgente ou descarte hoje';
        else if (dias <= 5) sugestao = qtdNum > 5 ? 'Estoque elevado — sugerir promoção ou exposição prioritária' : 'Monitorar — considerar promoção';
        else if (dias <= 7) sugestao = 'Programar promoção ou uso antecipado';
        else                sugestao = 'Planejar uso ou promoção nos próximos dias';

        return { ...item, sugestao };
      });

      res.json({ ok: true, data: {
        valor_em_risco: {
          vencido:      valorVencido,
          critico_3d:   valorCritico,
          alerta_7d:    valorAlerta,
          atencao_15d:  valorAtencao,
          total_urgente: totalRisco,
          qtd_vencidos:  parseInt(r.qtd_vencidos || 0),
          qtd_criticos:  parseInt(r.qtd_criticos || 0),
          qtd_alertas:   parseInt(r.qtd_alertas || 0),
          qtd_atencao:   parseInt(r.qtd_atencao || 0),
        },
        ranking_risco: sugestoes,
        perdas: {
          total_mes:   parseFloat(perdas_mes.rows[0]?.total_mes || 0),
          qtd_mes:     parseInt(perdas_mes.rows[0]?.qtd_mes || 0),
          evolucao_12m: perdas_12m.rows,
        },
      }});
    } catch(e) {
      console.error('[validade/analise-financeira]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  r.get('/historico', async (req, res) => {
    try {
      const { resolucao, de, ate, busca } = req.query;
      // Histórico = encerrados (descartado/vendido/devolucao) + vencidos ainda ativos
      const conds = [`(status IN ('descartado','vendido','devolucao') OR dt_resolucao IS NOT NULL OR status = 'vencido')`], params = [];
      if (resolucao && resolucao !== 'todos') {
        if (resolucao === 'vencimento') {
          // Filtra por resolucao='vencimento' OU status='vencido' (não encerrado ainda)
          params.push('%'); // dummy para manter índice
          conds.push(`(resolucao='vencimento' OR status='vencido')`);
        } else {
          params.push(resolucao); conds.push(`resolucao=$${params.length}`);
        }
      }
      if (de)  { params.push(de);  conds.push(`COALESCE(dt_resolucao, data_validade)>=$${params.length}::date`); }
      if (ate) { params.push(ate); conds.push(`COALESCE(dt_resolucao, data_validade)<=$${params.length}::date`); }
      if (busca) {
        params.push(`%${busca}%`);
        conds.push(`(descricao ILIKE $${params.length} OR COALESCE(codigo,'') ILIKE $${params.length})`);
      }
      // Remove o dummy param se foi adicionado para vencimento
      const cleanParams = params.filter(p => p !== '%');
      const cleanConds  = conds.map(c => c.replace('$'+(params.indexOf('%')+1), "'vencimento'")).filter(c => !c.includes('$NaN'));
      // Monta query mais simples sem o dummy
      const conds2 = [`(status IN ('descartado','vendido','devolucao') OR dt_resolucao IS NOT NULL OR status = 'vencido')`], params2 = [];
      if (resolucao && resolucao !== 'todos') {
        if (resolucao === 'vencimento') {
          conds2.push(`(resolucao='vencimento' OR status='vencido')`);
        } else {
          params2.push(resolucao); conds2.push(`resolucao=$${params2.length}`);
        }
      }
      if (de)  { params2.push(de);  conds2.push(`COALESCE(dt_resolucao, data_validade)>=$${params2.length}::date`); }
      if (ate) { params2.push(ate); conds2.push(`COALESCE(dt_resolucao, data_validade)<=$${params2.length}::date`); }
      if (busca) {
        params2.push(`%${busca}%`);
        conds2.push(`(descricao ILIKE $${params2.length} OR COALESCE(codigo,'') ILIKE $${params2.length})`);
      }
      const { rows } = await pool.query(
        `SELECT * FROM validade_items WHERE ${conds2.join(' AND ')}
         ORDER BY COALESCE(dt_resolucao, data_validade) DESC NULLS LAST, atualizado_em DESC`, params2
      );
      const fmt = v => v instanceof Date ? v.toISOString().slice(0,10) : v ? String(v).slice(0,10) : null;
      const data = rows.map(r => ({
        ...r,
        data_validade: fmt(r.data_validade),
        dt_resolucao:  fmt(r.dt_resolucao),
        ultima_conferencia: fmt(r.ultima_conferencia),
      }));
      res.json({ ok: true, data, total: data.length });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── PUT /historico/:id — editar item do histórico ──────────────────────────
  r.put('/historico/:id', async (req, res) => {
    const { descricao, codigo, data_validade, dt_resolucao, resolucao, obs_resolucao, qtd_unidades, peso_total_kg, preco_custo, lote } = req.body;
    try {
      await pool.query(`
        UPDATE validade_items SET
          descricao       = COALESCE($1, descricao),
          codigo          = $2,
          data_validade   = COALESCE($3::date, data_validade),
          dt_resolucao    = COALESCE($4::date, dt_resolucao),
          resolucao       = COALESCE($5, resolucao),
          obs_resolucao   = $6,
          qtd_unidades    = COALESCE($7, qtd_unidades),
          peso_total_kg   = COALESCE($8, peso_total_kg),
          preco_custo     = COALESCE($9, preco_custo),
          lote            = $10,
          atualizado_em   = NOW()
        WHERE id = $11
      `, [descricao||null, codigo||null, data_validade||null, dt_resolucao||null,
          resolucao||null, obs_resolucao||null, qtd_unidades||null, peso_total_kg||null,
          preco_custo||null, lote||null, parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /import ───────────────────────────────────────────────────────────
  r.post('/import', upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });

      // Escolhe a aba: preferência para 'Pereciveis', 'Perecíveis', 'Validade', senão a primeira
      const abaPref = ['Pereciveis','Perecíveis','Perecivel','Perecível','Validade','Ativos'];
      let sheetName = wb.SheetNames[0];
      for (const pref of abaPref) {
        const found = wb.SheetNames.find(n => n.toLowerCase().includes(pref.toLowerCase()));
        if (found) { sheetName = found; break; }
      }
      const sheet = wb.Sheets[sheetName];
      const rows  = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

      if (rows.length < 2) return res.status(422).json({ ok: false, erro: 'Planilha vazia' });

      const header = rows[0].map(c => String(c).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/\n/g,' ').trim());
      const col = (nomes) => {
        for (const n of nomes) {
          const i = header.findIndex(h => h.includes(n.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'')));
          if (i >= 0) return i;
        }
        return -1;
      };

      // Colunas — compatível com formato Bom Beef (DATA VALIDADE, Produto, CÓDIGO, etc.)
      const colVal     = col(['data validade','validade','vencimento','vence','exp']);
      const colDesc    = col(['produto','descrição','descricao','item','nome']);
      const colCod     = col(['código','codigo','cod','sku']);
      const colQtdPec  = col(['quantidade de peças','qtd peças','quantidade de pecas','peças (no estoque)','peças']);
      const colQtdKg   = col(['quantidade estoque (em kg)','quantidade\nestoque','em kg','kg']);
      const colLocal   = col(['local','localização','localizacao','posição']);
      const colAcao    = col(['ação antes','acao antes','ação','acao','action']);
      const colConf    = col(['última conferência','ultima conferencia','conferência','conferencia','ultima conf']);
      const colLote    = col(['lote','batch']);
      const colResp    = col(['responsável','responsavel','resp']);
      // Qtd: usa peças se tiver, senão kg
      const colQtd     = colQtdPec >= 0 ? colQtdPec : col(['qtd','quantidade','qty','unid']);

      if (colDesc < 0) {
        return res.status(422).json({ ok: false, erro: 'Coluna de descrição/produto não encontrada', cabecalho: header, aba: sheetName });
      }
      if (colVal < 0) {
        return res.status(422).json({ ok: false, erro: 'Coluna de data de validade não encontrada', cabecalho: header, aba: sheetName });
      }

      const client = await pool.connect();
      let inseridos = 0, erros = 0, duplicatas = 0, jaResolvidos = 0;
      const detalheErros = [];

      try {
        await client.query('BEGIN');
        for (let i = 1; i < rows.length; i++) {
          const row  = rows[i];
          const desc = String(row[colDesc] ?? '').trim();
          if (!desc) continue;

          const cod   = colCod  >= 0 ? String(row[colCod]  ?? '').trim() || null : null;
          const qtdRaw = colQtd >= 0 ? row[colQtd] : 0;
          const qtdNum = typeof qtdRaw === 'number' ? qtdRaw
                       : parseFloat(String(qtdRaw||'0').replace(',','.'));
          const qtd = isNaN(qtdNum) ? 0 : Math.round(qtdNum);
          const resp  = colResp >= 0 ? String(row[colResp]  ?? '').trim() || null : null;
          const acao  = colAcao >= 0 ? String(row[colAcao]  ?? '').trim() || null : null;
          const lote  = colLote >= 0 ? String(row[colLote]  ?? '').trim() || null : null;
          const local = colLocal>= 0 ? String(row[colLocal] ?? '').trim() || null : null;

          const parseDate = (v) => {
            if (!v) return null;
            if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
            const s = String(v).trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
            if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s.split('/').reverse().join('-');
            if (/^\d{2}\/\d{4}$/.test(s)) {
              const [mm, yyyy] = s.split('/');
              return `${yyyy}-${mm}-${String(new Date(parseInt(yyyy), parseInt(mm), 0).getDate()).padStart(2,'0')}`;
            }
            // Excel serial date number
            if (/^\d{5}$/.test(s)) {
              const d = new Date((parseInt(s) - 25569) * 86400 * 1000);
              return d.toISOString().slice(0,10);
            }
            return null;
          };

          const dataVal  = colVal  >= 0 ? parseDate(row[colVal])  : null;
          const dataConf = colConf >= 0 ? parseDate(row[colConf]) : null;

          // Tenta vincular produto
          let prodId = null;
          if (cod) {
            const p = await client.query(`SELECT id FROM produtos WHERE codigo = $1`, [cod]);
            if (p.rows.length) prodId = p.rows[0].id;
          }

          // Verifica duplicata: mesmo produto (desc ou codigo) + mesma data de validade.
          // IMPORTANTE: considera TAMBEM os itens ja resolvidos (vendido/devolucao/
          // descartado). Antes eles eram ignorados aqui, entao reimportar a mesma
          // planilha ressuscitava como novo um item que o usuario tinha acabado de
          // baixar — ele "voltava" sozinho. Se um lote novo de verdade chegar com a
          // mesma validade, o caminho e o botao Reativar no Historico.
          const dupCheck = await client.query(`
            SELECT id, status FROM validade_items
            WHERE data_validade=$1::date
              AND (descricao=$2 OR ($3::text IS NOT NULL AND codigo=$3))
            ORDER BY (status IN ('vendido','descartado','devolucao')) ASC
            LIMIT 1
          `, [dataVal, desc, cod||null]);
          if(dupCheck.rows.length){
            if(['vendido','descartado','devolucao'].includes(dupCheck.rows[0].status)) jaResolvidos++;
            else duplicatas++;
            continue;
          }

          try {
            await client.query(`
              INSERT INTO validade_items
                (produto_id, codigo, descricao, data_validade, lote, acao_antes_vencer,
                 ultima_conferencia, responsavel, qtd_unidades, localizacao)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            `, [prodId, cod, desc, dataVal, lote, acao, dataConf, resp, qtd, local]);
            inseridos++;
          } catch (e) {
            erros++;
            detalheErros.push({ linha: i + 1, descricao: desc, erro: e.message });
          }
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK'); throw e;
      } finally { client.release(); }

      res.json({ ok: true, inseridos, erros, duplicatas, jaResolvidos, detalheErros });
    } catch (e) {
      res.status(500).json({ ok: false, erro: 'Erro ao processar planilha: ' + e.message });
    }
  });

  // ── GET /:id — um item avulso ──────────────────────────────────────────────
  // Declarada por ULTIMO de proposito: rotas especificas (/kpis, /historico,
  // /analise-financeira...) precisam casar antes, senao o Express trataria o
  // nome delas como id.
  r.get('/:id(\\d+)', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM validade_items WHERE id = $1`, [parseInt(req.params.id)]
      );
      if (!rows.length) return res.status(404).json({ ok: false, erro: 'Item não encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  return r;
};
