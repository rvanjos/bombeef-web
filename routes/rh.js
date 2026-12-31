/**
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Sistema de Gestão Interna Bom Beef Valinhos
 * Uso exclusivo. Reprodução, cópia ou redistribuição proibidas.
 * © 2024-2025 AR Boutique de Carnes LTDA
 */
/**
 * routes/rh.js — Módulo de RH (apenas admin)
 *
 * Tabelas:
 *   rh_fichas       — ficha mensal por funcionário (salário, VA, etc.)
 *   rh_apontamentos — horas extras, feriados, faltas, escalas
 *   rh_pagamentos   — entregas, grelhados, outros recebimentos
 */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const autenticar = require('../middleware/auth');
const { requireNivel } = autenticar;
const {carregarEscalas,resolverEscala,iso}=require('../lib/ponto-escala');
const emailAvisos=require('../lib/rh-email-avisos');
const {contarPendenciasProprias,resumirPendenciasProprias,garantirDocumentosGerais}=require('../lib/rh-documentos-pendentes');

module.exports = function (pool, app) {
  const r = express.Router();
  r.use(autenticar());

  const uploadDocumento = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req,file,cb) => {
      const permitidos=['application/pdf','image/jpeg','image/png'];
      if(!permitidos.includes(file.mimetype)) return cb(new Error('Formato não permitido. Use PDF, JPG ou PNG.'));
      cb(null,true);
    }
  });

  function s3Config(){
    const cfg={
      endpoint:process.env.RH_DOCS_S3_ENDPOINT,
      bucket:process.env.RH_DOCS_S3_BUCKET,
      region:process.env.RH_DOCS_S3_REGION||'auto',
      accessKey:process.env.RH_DOCS_S3_ACCESS_KEY_ID,
      secretKey:process.env.RH_DOCS_S3_SECRET_ACCESS_KEY,
      urlStyle:process.env.RH_DOCS_S3_URL_STYLE||'virtual-host'
    };
    if(!cfg.endpoint||!cfg.bucket||!cfg.accessKey||!cfg.secretKey) throw new Error('Armazenamento de documentos não configurado');
    return cfg;
  }
  const hmac=(key,data)=>crypto.createHmac('sha256',key).update(data).digest();
  const sha256=data=>crypto.createHash('sha256').update(data).digest('hex');
  async function s3Request(method,key,{body=null,contentType='application/octet-stream'}={}){
    const cfg=s3Config();
    const endpoint=new URL(cfg.endpoint);
    const encodedKey=String(key).split('/').map(encodeURIComponent).join('/');
    const basePath=(endpoint.pathname||'/').replace(/\/$/,'');
    let canonicalUri,url;
    if(cfg.urlStyle==='virtual-host'){
      canonicalUri=(basePath||'')+'/'+encodedKey;
      url=new URL(endpoint.protocol+'//'+cfg.bucket+'.'+endpoint.host+canonicalUri);
    }else{
      canonicalUri=(basePath||'')+'/'+encodeURIComponent(cfg.bucket)+'/'+encodedKey;
      url=new URL(endpoint.origin+canonicalUri);
    }
    const now=new Date();
    const amzDate=now.toISOString().replace(/[:-]|\.\d{3}/g,'');
    const dateStamp=amzDate.slice(0,8);
    const payloadHash=sha256(body||Buffer.alloc(0));
    const host=url.host;
    const headers={
      'host':host,
      'x-amz-content-sha256':payloadHash,
      'x-amz-date':amzDate
    };
    if(method==='PUT') headers['content-type']=contentType;
    const signedHeaderNames=Object.keys(headers).sort();
    const canonicalHeaders=signedHeaderNames.map(k=>k+':'+String(headers[k]).trim()+'\n').join('');
    const signedHeaders=signedHeaderNames.join(';');
    const canonicalRequest=[method,canonicalUri,'',canonicalHeaders,signedHeaders,payloadHash].join('\n');
    const scope=`${dateStamp}/${cfg.region}/s3/aws4_request`;
    const stringToSign=['AWS4-HMAC-SHA256',amzDate,scope,sha256(Buffer.from(canonicalRequest))].join('\n');
    const kDate=hmac(Buffer.from('AWS4'+cfg.secretKey),dateStamp);
    const kRegion=hmac(kDate,cfg.region);
    const kService=hmac(kRegion,'s3');
    const kSigning=hmac(kService,'aws4_request');
    const signature=crypto.createHmac('sha256',kSigning).update(stringToSign).digest('hex');
    const authorization=`AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const fetchHeaders={Authorization:authorization,'x-amz-content-sha256':payloadHash,'x-amz-date':amzDate};
    if(method==='PUT') fetchHeaders['Content-Type']=contentType;
    const resp=await fetch(url,{method,headers:fetchHeaders,body:method==='PUT'?body:undefined});
    if(!resp.ok) throw new Error('Falha no armazenamento ('+resp.status+')');
    return resp;
  }
  async function funcionarioDoUsuario(userId,lojaId){
    if(!userId||!Number.isSafeInteger(Number(lojaId))||Number(lojaId)<=0) return null;
    const {rows}=await pool.query(`
      SELECT f.id,f.nome,f.usuario_id
      FROM funcionarios f
      LEFT JOIN usuarios u ON u.id=$1
      WHERE f.ativo=true AND COALESCE(f.freelancer,false)=false
        AND (f.usuario_id=$1 OR (f.usuario_id IS NULL AND u.email IS NOT NULL AND LOWER(f.email)=LOWER(u.email)))
        AND f.loja_id=$2
      ORDER BY CASE WHEN f.usuario_id=$1 THEN 0 ELSE 1 END,f.id
      LIMIT 1
    `,[userId,Number(lojaId)]);
    const func=rows[0]||null;
    if(func && !func.usuario_id){
      await pool.query(`
        UPDATE funcionarios SET usuario_id=$1,atualizado_em=NOW()
        WHERE id=$2 AND loja_id=$3 AND usuario_id IS NULL
      `,[userId,func.id,Number(lojaId)]).catch(()=>{});
    }
    return func;
  }
  // Documentos trabalhistas são sensíveis: somente admin gerencia o conjunto.
  // Qualquer outro perfil, inclusive gestor operacional, acessa apenas o próprio vínculo.
  function gestorRH(req){ return req.user?.perfil==='admin'; }
  function podePublicarDocumento(req){return gestorRH(req)||(req.user?.perfil==='gestor'&&req.user?.permissoes?.rh_documentos_publicar===true);}
  // BB-SSE-AUTOPUBLISH — avisa os outros modulos quando algo muda aqui.
  // Roda em todas as rotas, mas so publica em mutacao bem-sucedida.
  const _pub = (c, d) => { try { app?.locals?.ssePublish?.(c, d); } catch(_) {} };
  r.use((req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok !== false && ['POST','PUT','DELETE','PATCH'].includes(req.method)) {
        _pub('rh', { type: 'rh_atualizado' });
      }
      return orig(body);
    };
    next();
  });

  // Histórico de acesso ao sistema — exclusivamente administrativo.
  r.get('/sessoes-login', autenticar('admin'), async (req, res) => {
    try {
      const { de, ate, usuario_id, status = 'todos' } = req.query;
      const params = [];
      const conds = [];
      if (de) { params.push(de); conds.push(`s.iniciado_em >= $${params.length}::date`); }
      if (ate) { params.push(ate); conds.push(`s.iniciado_em < ($${params.length}::date + INTERVAL '1 day')`); }
      if (usuario_id) { params.push(parseInt(usuario_id)); conds.push(`s.usuario_id = $${params.length}`); }
      if (status === 'ativas') conds.push(`s.encerrado_em IS NULL AND s.ultima_atividade >= NOW() - INTERVAL '2 minutes'`);
      if (status === 'encerradas') conds.push(`s.encerrado_em IS NOT NULL OR s.ultima_atividade < NOW() - INTERVAL '2 minutes'`);
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

      const { rows } = await pool.query(`
        SELECT s.id, s.usuario_id, u.nome, u.email, u.perfil,
               s.iniciado_em, s.ultima_atividade, s.encerrado_em, s.encerramento,
               CASE WHEN s.encerrado_em IS NULL AND s.ultima_atividade >= NOW() - INTERVAL '2 minutes'
                    THEN true ELSE false END AS ativa,
               GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(s.encerrado_em, s.ultima_atividade) - s.iniciado_em)))::bigint AS duracao_segundos
        FROM login_sessoes s
        JOIN usuarios u ON u.id = s.usuario_id
        ${where}
        ORDER BY s.iniciado_em DESC
        LIMIT 1000
      `, params);
      res.json({ ok: true, data: rows });
    } catch (e) {
      res.status(500).json({ ok: false, erro: e.message });
    }
  });


  // ── Rotas abertas para todos os perfis autenticados ──────────────────────────
  // (funcionários não-admin precisam acessar estas rotas)

  // Lista de funcionários — para o módulo rh-funcionario.html identificar o próprio registro
  r.get('/funcionarios', async (req, res) => {
    try {
      const camposFinanceiros = req.user?.perfil === 'admin'
        ? ', f.salario_base, f.vale_alimentacao, f.limite_retirada'
        : '';
      const { rows } = await pool.query(`
        SELECT f.id, f.nome, f.cargo, f.email, f.telefone,
               f.ativo,
               f.usuario_id
               ${camposFinanceiros}
        FROM funcionarios f
        WHERE f.ativo = true AND COALESCE(f.freelancer,false) = false
        ORDER BY f.nome ASC
      `);
      res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // Escala de domingos — somente leitura para todos
  r.get('/escalas/funcionarios', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT f.id, f.nome,
               e.data_inicio, e.tipo_escala, e.primeiro_dia, e.trabalha_fds
        FROM funcionarios f
        LEFT JOIN rh_escalas e ON e.funcionario_id = f.id AND e.loja_id=f.loja_id
        WHERE f.loja_id=$1 AND f.ativo = true AND COALESCE(f.freelancer,false) = false
        ORDER BY f.nome ASC
      `,[req.user.lojaId]);
      const vs=await carregarEscalas(pool,req.user.lojaId);
      const de=String(req.query.de||''),ate=String(req.query.ate||'');
      if(de&&ate){
        if(!/^\d{4}-\d{2}-\d{2}$/.test(de)||!/^\d{4}-\d{2}-\d{2}$/.test(ate)||!Number.isFinite(Date.parse(de))||!Number.isFinite(Date.parse(ate))||ate<de||Date.parse(ate)-Date.parse(de)>62*86400000)return res.status(400).json({ok:false,erro:'Período inválido'});
        for(const f of rows){f.calendario_escala={};for(let t=Date.parse(de);t<=Date.parse(ate);t+=86400000){const data=new Date(t).toISOString().slice(0,10),d=resolverEscala(vs.filter(v=>iso(v.vigencia_inicio)!=='1900-01-01'),f.id,req.user.lojaId,data);if(d)f.calendario_escala[data]=!d.folga;}}
      }
      res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // Meus lançamentos — cada funcionário vê apenas os seus
  r.get('/meus-lancamentos', async (req, res) => {
    const { mes_ref, funcionario_id } = req.query;
    if (!mes_ref || !funcionario_id) return res.status(400).json({ ok: false, erro: 'mes_ref e funcionario_id obrigatórios' });
    // Segurança: não-admin só pode ver seus próprios lançamentos
    const perfil = req.user?.perfil;
    const userId = req.user?.id;
    if (perfil !== 'admin') {
      // Verifica se o funcionario_id solicitado corresponde ao usuário logado
      const { rows: check } = await pool.query(
        `SELECT id FROM funcionarios WHERE id=$1 AND usuario_id=$2 AND COALESCE(freelancer,false)=false LIMIT 1`,
        [parseInt(funcionario_id), userId]
      ).catch(() => ({ rows: [] }));
      if (!check.length) return res.status(403).json({ ok: false, erro: 'Acesso negado' });
    }
    try {
      const { rows } = await pool.query(`
        SELECT * FROM (
          SELECT id, funcionario_id, mes_ref, tipo, descricao, quantidade,
                 valor_unitario, valor_total, data_ref, status, motivo_rejeicao,
                 criado_em, atualizado_em, 'apontamento'::text AS origem
          FROM rh_apontamentos
          UNION ALL
          SELECT id, funcionario_id, mes_ref, tipo, descricao, 1::numeric,
                 valor, valor, data_ref, status, motivo_rejeicao,
                 criado_em, atualizado_em, 'pagamento'::text AS origem
          FROM rh_pagamentos
        ) h
        WHERE funcionario_id = $1 AND mes_ref = $2
        ORDER BY criado_em DESC
      `, [parseInt(funcionario_id), mes_ref]);
      res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // Novo lançamento — funcionário envia para aprovação
  r.post('/lancamento', async (req, res) => {
    const { funcionario_id, mes_ref, tipo, descricao, quantidade, valor_unitario, data_ref, obs } = req.body;
    if (!funcionario_id || !mes_ref || !tipo) return res.status(400).json({ ok: false, erro: 'funcionario_id, mes_ref e tipo obrigatórios' });
    try {
      const funcionarioId = parseInt(funcionario_id);
      if (!Number.isInteger(funcionarioId)) {
        return res.status(400).json({ ok: false, erro: 'Funcionário inválido' });
      }
      // Funcionários comuns só podem lançar para o cadastro vinculado ao próprio login.
      // Somente admin pode registrar para integrantes da equipe.
      // O perfil gestor é usado pelos funcionários da operação e fica restrito ao próprio vínculo.
      if (req.user?.perfil !== 'admin') {
        const { rows: vinculados } = await pool.query(
          `SELECT id FROM funcionarios WHERE id=$1 AND usuario_id=$2 AND ativo=true AND COALESCE(freelancer,false)=false LIMIT 1`,
          [funcionarioId, req.user?.id]
        );
        if (!vinculados.length) return res.status(403).json({ ok: false, erro: 'Acesso negado para este funcionário' });
      }
      const qtd   = parseFloat(quantidade   || 0);
      const vUnit = parseFloat(valor_unitario || 0);
      const solicitante_nome = req.user?.nome || req.user?.email || 'Usuário';

      // Entrega e Grelhado vão para rh_pagamentos (tabela separada)
      const isPagamento = ['entrega', 'grelhado'].includes(tipo);

      if (isPagamento) {
        // Grelhado: valor salvo é o valor a receber (35% da taxa cobrada)
        const valorPagamento = tipo === 'grelhado'
          ? parseFloat((vUnit * 0.35).toFixed(2))
          : vUnit * (qtd || 1);

        const descFinal = descricao || (tipo === 'grelhado' ? 'Grelhado' : 'Entrega');
        const descComObs = obs ? descFinal + ' | ' + obs : descFinal;

        const solicitante_nome = req.user?.nome || req.user?.email || 'Usuário';
        const { rows } = await pool.query(`
          INSERT INTO rh_pagamentos
            (funcionario_id, mes_ref, tipo, descricao, valor, data_ref, status, solicitante_nome)
          VALUES ($1,$2,$3,$4,$5,$6,'pendente',$7)
          RETURNING id
        `, [funcionarioId, mes_ref, tipo, descComObs, valorPagamento, data_ref || null, solicitante_nome]);
        res.json({ ok: true, id: rows[0].id, tabela: 'rh_pagamentos', valor: valorPagamento });

      } else {
        // Demais tipos vão para rh_apontamentos
        const { rows } = await pool.query(`
          INSERT INTO rh_apontamentos
            (funcionario_id, mes_ref, tipo, descricao, quantidade, valor_unitario, valor_total, data_ref, status, solicitante_nome)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pendente',$9)
          RETURNING id
        `, [funcionarioId, mes_ref, tipo, descricao || null, qtd, vUnit, qtd * vUnit, data_ref || null, solicitante_nome]);
        res.json({ ok: true, id: rows[0].id, tabela: 'rh_apontamentos' });
      }
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── Documentos do funcionário ──────────────────────────────────────────────
  // Antes da barreira administrativa: leitura/ateste usam o vínculo próprio;
  // upload e arquivamento continuam exigindo admin nas respectivas rotas.
  // Aviso de login: inclusive administradores recebem apenas as próprias pendências.
  r.get('/documentos/meus-pendentes', async (req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    try{
      const resumo=await resumirPendenciasProprias(pool,req.user);
      res.json({ok:true,...resumo});
    }catch(_){res.status(500).json({ok:false,erro:'Não foi possível consultar seus documentos pendentes.'});}
  });

  r.get('/documentos', async (req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    try{
      const exibirConfirmacoes=gestorRH(req)&&req.query.escopo!=='meu';
      let funcionarioId=null;
      if(exibirConfirmacoes) funcionarioId=req.query.funcionario_id?Number(req.query.funcionario_id):null;
      else {
        const f=await funcionarioDoUsuario(req.user?.id,req.user?.lojaId);
        if(!f) return res.status(403).json({ok:false,erro:'Usuário não vinculado a funcionário'});
        funcionarioId=f.id;
      }
      const painel=exibirConfirmacoes&&req.query.painel==='1';
      const params=[funcionarioId,req.user.lojaId];
      const {rows}=await pool.query(`
        SELECT d.id,d.funcionario_id,d.tipo,d.titulo,d.competencia,d.observacao,
               d.arquivo_nome,d.arquivo_mime,d.arquivo_tamanho,d.exige_confirmacao,
               d.publicado_em, estado.visualizado_em,estado.confirmado_em,d.status,d.abrangencia,
               CASE WHEN $1::int IS NULL AND d.abrangencia='geral' THEN
                 (SELECT count(*)::int FROM jsonb_each(d.recebimentos) r WHERE r.value->>'confirmado_em' IS NOT NULL)
               END AS total_confirmacoes,
               ${exibirConfirmacoes ? `(
                 SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'usuario_id',c.usuario_id,'usuario_nome',u.nome,'confirmado_em',c.confirmado_em
                 ) ORDER BY c.confirmado_em,c.usuario_id),'[]'::jsonb)
                 FROM (
                   SELECT d.confirmado_por::text AS usuario_id,d.confirmado_em
                   WHERE d.abrangencia='individual' AND d.confirmado_em IS NOT NULL
                   UNION ALL
                   SELECT r.value->>'confirmado_por',(r.value->>'confirmado_em')::timestamptz
                   FROM jsonb_each(d.recebimentos) r
                   WHERE d.abrangencia='geral' AND r.value->>'confirmado_em' IS NOT NULL
                     AND ($1::int IS NULL OR r.key=$1::int::text)
                 ) c
                 LEFT JOIN usuarios u ON u.id=CASE WHEN c.usuario_id ~ '^[0-9]{1,10}$' THEN c.usuario_id::bigint END
               )` : "'[]'::jsonb"} AS confirmacoes,
               f.nome AS funcionario_nome,f.cargo,
               ${painel ? `(
                 SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'id',dest.id,'nome',dest.nome,'ativo',dest.ativo,
                   'telefone',dest.telefone,
                   'visualizado_em',CASE WHEN d.abrangencia='geral' THEN d.recebimentos->(dest.id::text)->>'visualizado_em' ELSE d.visualizado_em::text END,
                   'confirmado_em',CASE WHEN d.abrangencia='geral' THEN d.recebimentos->(dest.id::text)->>'confirmado_em' ELSE d.confirmado_em::text END
                 ) ORDER BY dest.nome,dest.id),'[]'::jsonb)
                 FROM funcionarios dest
                 WHERE dest.loja_id=d.loja_id AND (
                   (d.abrangencia='individual' AND dest.id=d.funcionario_id) OR
                   (d.abrangencia='geral' AND ((dest.ativo=true AND COALESCE(dest.freelancer,false)=false) OR d.recebimentos ? dest.id::text))
                 )
               )` : "'[]'::jsonb"} AS destinatarios,
               CASE
                 WHEN d.abrangencia='geral' AND $1::int IS NULL THEN 'geral'
                 WHEN estado.confirmado_em IS NOT NULL THEN 'confirmado'
                 WHEN estado.visualizado_em IS NOT NULL THEN 'visualizado'
                 ELSE 'pendente'
               END AS recebimento_status
        FROM rh_documentos_funcionario d
        LEFT JOIN funcionarios f ON f.id=d.funcionario_id AND f.loja_id=d.loja_id
        CROSS JOIN LATERAL (
          SELECT CASE WHEN d.abrangencia='geral' THEN (d.recebimentos->($1::int::text)->>'visualizado_em')::timestamptz ELSE d.visualizado_em END AS visualizado_em,
                 CASE WHEN d.abrangencia='geral' THEN (d.recebimentos->($1::int::text)->>'confirmado_em')::timestamptz ELSE d.confirmado_em END AS confirmado_em
        ) estado
        WHERE ${painel ? "d.status IN ('ativo','arquivado')" : "d.status='ativo'"}
          AND (d.abrangencia='geral' OR (f.id IS NOT NULL AND ($1::int IS NULL OR d.funcionario_id=$1)))
          AND d.loja_id=$2
        ORDER BY d.publicado_em DESC,d.id DESC
        LIMIT 500
      `,params);
      // O telefone bruto não sai desta consulta. Link somente para pendências ativas.
      if(painel){
        const {lembreteDocumentoRH}=require('../lib/comunicacao-whatsapp');
        for(const d of rows)d.destinatarios=(d.destinatarios||[]).map(({telefone,...dest})=>({
          ...dest,whatsapp:d.status==='ativo'?lembreteDocumentoRH({telefone,ativo:dest.ativo,visualizado:!!dest.visualizado_em,confirmado:!!dest.confirmado_em,exigeConfirmacao:d.exige_confirmacao}):null
        }));
      }
      res.json({ok:true,data:rows,...(painel?{limite:500}: {})});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/documentos/pendentes/count', async (req,res)=>{
    try{
      if(!gestorRH(req))return res.json({ok:true,total:await contarPendenciasProprias(pool,req.user)});
      const {rows:[x]}=await pool.query(`
        SELECT COUNT(*)::int AS total
        FROM rh_documentos_funcionario d
        JOIN funcionarios f ON f.loja_id=d.loja_id AND f.ativo=true AND COALESCE(f.freelancer,false)=false
          AND (d.abrangencia='geral' OR f.id=d.funcionario_id)
        WHERE d.status='ativo' AND d.exige_confirmacao=true AND d.loja_id=$1
          AND CASE WHEN d.abrangencia='geral' THEN d.recebimentos->(f.id::text)->>'confirmado_em' IS NULL
                   ELSE d.confirmado_em IS NULL END
      `,[req.user.lojaId]);
      res.json({ok:true,total:Number(x?.total||0)});
    }catch(e){res.json({ok:false,total:0,erro:e.message});}
  });

  r.get('/documentos/publicacao',async(req,res)=>{
    if(!podePublicarDocumento(req))return res.json({ok:true,permitido:false,data:[]});
    try{const {rows}=await pool.query(`SELECT id,nome,cargo FROM funcionarios WHERE loja_id=$1 AND ativo=true AND COALESCE(freelancer,false)=false ORDER BY nome`,[req.user.lojaId]);res.json({ok:true,permitido:true,data:rows});}catch(_){res.status(500).json({ok:false,erro:'Não foi possível consultar os destinatários'});}
  });

  r.post('/documentos/upload', (req,res,next)=>{
    if(!podePublicarDocumento(req)) return res.status(403).json({ok:false,erro:'Sem permissão para publicar documentos'});
    uploadDocumento.single('arquivo')(req,res,err=>err?res.status(400).json({ok:false,erro:err.message}):next());
  }, async (req,res)=>{
    const abrangencia=req.body.abrangencia ?? 'individual';
    const geral=abrangencia==='geral';
    const funcionarioId=geral?null:Number(req.body.funcionario_id);
    const tipo=String(req.body.tipo||'outro');
    const tipos=['holerite','aviso_ferias','recibo_ferias','atestado','advertencia','outro'];
    if(!['individual','geral'].includes(abrangencia)||(!geral&&(!Number.isSafeInteger(funcionarioId)||funcionarioId<=0))||(geral&&(tipo!=='outro'||req.body.funcionario_id))||!tipos.includes(tipo)||!req.file) return res.status(400).json({ok:false,erro:'Confira o destinatário e o arquivo. Documentos gerais aceitam apenas comunicados sem destinatário individual.'});
    const titulo=String(req.body.titulo||req.file.originalname||'Documento').trim();
    const competencia=String(req.body.competencia||'').trim()||null;
    const observacao=String(req.body.observacao||'').trim()||null;
    const exigeConfirmacao=String(req.body.exige_confirmacao||'true')!=='false';
    const hash=sha256(req.file.buffer);
    const ext=(req.file.originalname.split('.').pop()||'bin').replace(/[^a-zA-Z0-9]/g,'').toLowerCase();
    const key='rh/'+(geral?'geral-'+req.user.lojaId:String(funcionarioId))+'/'+new Date().getFullYear()+'/'+crypto.randomUUID()+'.'+ext;
    try{
      if(!geral){
        const {rows:[func]}=await pool.query(`
          SELECT id FROM funcionarios
          WHERE id=$1 AND loja_id=$2 AND ativo=true AND COALESCE(freelancer,false)=false
          LIMIT 1
        `,[funcionarioId,req.user.lojaId]);
        if(!func) return res.status(404).json({ok:false,erro:'Funcionário não encontrado'});
      }
      await s3Request('PUT',key,{body:req.file.buffer,contentType:req.file.mimetype});
      const {rows}=await pool.query(`
        INSERT INTO rh_documentos_funcionario(
          funcionario_id,tipo,titulo,competencia,observacao,arquivo_nome,arquivo_mime,
          arquivo_tamanho,arquivo_hash_sha256,storage_key,exige_confirmacao,publicado_por,abrangencia,loja_id
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING id,funcionario_id,tipo,titulo,competencia,arquivo_nome,arquivo_tamanho,exige_confirmacao,publicado_em
      `,[funcionarioId,tipo,titulo,competencia,observacao,req.file.originalname,req.file.mimetype,
          req.file.size,hash,key,exigeConfirmacao,req.user?.id||null,abrangencia,req.user.lojaId]);
      let notificacao_email;
      try{notificacao_email=await emailAvisos.enfileirar(pool,rows[0],req.user.lojaId);}catch(_){notificacao_email={erro:'Não foi possível agendar o aviso por e-mail'};}
      res.json({ok:true,data:rows[0],notificacao_email});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/documentos/:id/arquivo', async (req,res)=>{
    try{
      const {rows}=await pool.query(`
        SELECT d.*,f.usuario_id
        FROM rh_documentos_funcionario d
        LEFT JOIN funcionarios f ON f.id=d.funcionario_id AND f.loja_id=d.loja_id
        WHERE (d.abrangencia='geral' OR f.id IS NOT NULL) AND d.id=$1 AND (d.status='ativo' OR ($3::boolean AND d.status='arquivado'))
          AND d.loja_id=$2
        LIMIT 1
      `,[Number(req.params.id),req.user.lojaId,gestorRH(req)]);
      const doc=rows[0];
      if(!doc||Number(doc.loja_id)!==Number(req.user.lojaId)) return res.status(404).json({ok:false,erro:'Documento não encontrado'});
      const proprio=!gestorRH(req)?await funcionarioDoUsuario(req.user?.id,req.user?.lojaId):null;
      if(!gestorRH(req)){
        if(!proprio || (doc.abrangencia!=='geral' && Number(proprio.id)!==Number(doc.funcionario_id))) return res.status(403).json({ok:false,erro:'Acesso negado'});
      }
      const s3=await s3Request('GET',doc.storage_key);
      const buf=Buffer.from(await s3.arrayBuffer());
      if(proprio && doc.abrangencia==='geral'){
        await pool.query(`
          UPDATE rh_documentos_funcionario
          SET recebimentos=jsonb_set(recebimentos,ARRAY[$3::int::text],jsonb_build_object('visualizado_em',NOW()))
          WHERE id=$1 AND loja_id=$2 AND status='ativo' AND abrangencia='geral'
            AND recebimentos->($3::int::text) IS NULL
        `,[doc.id,req.user.lojaId,proprio.id]);
      }else if(proprio && !doc.visualizado_em){
        await pool.query(`UPDATE rh_documentos_funcionario SET visualizado_em=NOW() WHERE id=$1 AND funcionario_id=$2 AND loja_id=$3 AND visualizado_em IS NULL`,[doc.id,doc.funcionario_id,req.user.lojaId]);
      }
      res.setHeader('Content-Type',doc.arquivo_mime||'application/octet-stream');
      res.setHeader('Content-Disposition',`inline; filename*=UTF-8''${encodeURIComponent(doc.arquivo_nome)}`);
      res.setHeader('Cache-Control','private, no-store');
      res.send(buf);
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/documentos/:id/confirmar', async (req,res)=>{
    try{
      const f=await funcionarioDoUsuario(req.user?.id,req.user?.lojaId);
      if(!f) return res.status(403).json({ok:false,erro:'Usuário não vinculado a funcionário'});
      const ip=req.headers['x-forwarded-for']?.split(',')[0]?.trim()||req.socket?.remoteAddress||null;
      const ua=String(req.headers['user-agent']||'').slice(0,300)||null;
      const {rows}=await pool.query(`
        UPDATE rh_documentos_funcionario
        SET visualizado_em=COALESCE(visualizado_em,NOW()),
            confirmado_em=COALESCE(confirmado_em,NOW()),
            confirmado_por=CASE WHEN confirmado_em IS NULL THEN $1 ELSE confirmado_por END,
            confirmacao_ip=CASE WHEN confirmado_em IS NULL THEN $2 ELSE confirmacao_ip END,
            confirmacao_user_agent=CASE WHEN confirmado_em IS NULL THEN $3 ELSE confirmacao_user_agent END
        WHERE id=$4 AND funcionario_id=$5 AND status='ativo'
          AND (visualizado_em IS NOT NULL OR exige_confirmacao=false)
          AND loja_id=$6
        RETURNING id,confirmado_em
      `,[req.user?.id||null,ip,ua,Number(req.params.id),f.id,req.user.lojaId]);
      const resultado=rows[0] || (await pool.query(`
        UPDATE rh_documentos_funcionario
        SET recebimentos=jsonb_set(recebimentos,ARRAY[$5::int::text],
          CASE WHEN recebimentos->($5::int::text)->>'confirmado_em' IS NOT NULL
            THEN recebimentos->($5::int::text)
            ELSE COALESCE(recebimentos->($5::int::text),'{}'::jsonb)
              || jsonb_build_object('confirmado_em',NOW(),'confirmado_por',$1::int,'confirmacao_ip',$2::text,'confirmacao_user_agent',$3::text)
          END)
        WHERE id=$4 AND loja_id=$6 AND status='ativo' AND abrangencia='geral'
          AND (recebimentos->($5::int::text)->>'visualizado_em' IS NOT NULL OR exige_confirmacao=false)
        RETURNING id, recebimentos->($5::int::text)->>'confirmado_em' AS confirmado_em
      `,[req.user.id,ip,ua,Number(req.params.id),f.id,req.user.lojaId])).rows[0];
      if(!resultado) return res.status(409).json({ok:false,erro:'Abra o documento antes de confirmar o recebimento.'});
      res.json({ok:true,data:resultado,mensagem:'Recebimento confirmado. Esta confirmação registra somente o recebimento e acesso ao documento.'});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/documentos/:id/arquivar', async (req,res)=>{
    if(!gestorRH(req)) return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    try{
      const {rows}=await pool.query(`
        UPDATE rh_documentos_funcionario SET status='arquivado'
        WHERE id=$1 AND status='ativo' AND loja_id=$2
        RETURNING id
      `,[Number(req.params.id),req.user.lojaId]);
      if(!rows.length) return res.status(404).json({ok:false,erro:'Documento não encontrado'});
      res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── Somente admin a partir daqui ─────────────────────────────────────────────
  r.use((req, res, next) => {
    if (req.user?.perfil !== 'admin')
      return res.status(403).json({ ok: false, erro: 'Acesso restrito ao administrador' });
    next();
  });

  // ── GET /historico — histórico de aprovações e rejeições (admin) ─────────────
  r.get('/historico', async (req, res) => {
    const { mes_ref, status, funcionario_id } = req.query;
    const conds = [], params = [];
    if (mes_ref)       { params.push(mes_ref);           conds.push(`h.mes_ref=$${params.length}`); }
    if (status)        { params.push(status);            conds.push(`h.status=$${params.length}`); }
    if (funcionario_id){ params.push(parseInt(funcionario_id)); conds.push(`h.funcionario_id=$${params.length}`); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    try {
      const { rows } = await pool.query(`
        SELECT h.*, f.nome AS funcionario_nome, f.cargo
        FROM (
          SELECT id, funcionario_id, mes_ref, tipo, descricao, quantidade,
                 valor_unitario, valor_total, data_ref, status, solicitante_nome,
                 aprovador_id, motivo_rejeicao, criado_em, atualizado_em,
                 'apontamento'::text AS origem
          FROM rh_apontamentos
          UNION ALL
          SELECT id, funcionario_id, mes_ref, tipo, descricao, 1::numeric AS quantidade,
                 valor AS valor_unitario, valor AS valor_total, data_ref, status,
                 solicitante_nome, aprovador_id, motivo_rejeicao, criado_em,
                 atualizado_em, 'pagamento'::text AS origem
          FROM rh_pagamentos
        ) h
        JOIN funcionarios f ON f.id = h.funcionario_id AND COALESCE(f.freelancer,false)=false
        ${where}
        ORDER BY h.atualizado_em DESC
        LIMIT 500
      `, params);
      res.json({ ok: true, data: rows });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── Init ───────────────────────────────────────────────────────────────────
  async function initTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rh_fichas (
        id                  SERIAL PRIMARY KEY,
        funcionario_id      INTEGER NOT NULL,
        mes_ref             TEXT NOT NULL,           -- MM/YYYY
        salario_base        NUMERIC(10,2) DEFAULT 0,
        vale_alimentacao    NUMERIC(10,2) DEFAULT 0,
        escala_domingo      INTEGER DEFAULT 0,       -- qtd domingos trabalhados
        valor_domingo       NUMERIC(10,2) DEFAULT 0, -- valor por domingo
        observacao          TEXT,
        criado_em           TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em       TIMESTAMPTZ DEFAULT NOW(),
        loja_id             INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        UNIQUE(loja_id, funcionario_id, mes_ref)
      )
    `).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS rh_apontamentos (
        id                  SERIAL PRIMARY KEY,
        funcionario_id      INTEGER NOT NULL,
        mes_ref             TEXT NOT NULL,
        tipo                TEXT NOT NULL CHECK (tipo IN ('hora_extra','feriado','falta','desconto','bonus','outro','adicional_noturno','comissao')),
        descricao           TEXT,
        quantidade          NUMERIC(6,2) DEFAULT 0,
        valor_unitario      NUMERIC(10,2) DEFAULT 0,
        valor_total         NUMERIC(10,2) DEFAULT 0,
        data_ref            DATE,
        status              TEXT NOT NULL DEFAULT 'aprovado' CHECK (status IN ('pendente','aprovado','rejeitado')),
        solicitante_id      INTEGER,  -- usuario_id que criou o lançamento
        solicitante_nome    TEXT,
        aprovador_id        INTEGER,  -- usuario_id que aprovou/rejeitou
        motivo_rejeicao     TEXT,
        criado_em           TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em       TIMESTAMPTZ DEFAULT NOW(),
        loja_id             INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});

    // Migrações: adicionar colunas de aprovação se não existirem
    for (const col of [
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'aprovado'",
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS solicitante_id INTEGER",
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS solicitante_nome TEXT",
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS aprovador_id INTEGER",
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS motivo_rejeicao TEXT",
      "ALTER TABLE rh_apontamentos ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMPTZ DEFAULT NOW()",
    ]) { await pool.query(col).catch(() => {}); }
    // Atualizar constraint de tipo para incluir novos tipos
    await pool.query(`ALTER TABLE rh_apontamentos DROP CONSTRAINT IF EXISTS rh_apontamentos_tipo_check`).catch(()=>{});
    await pool.query(`ALTER TABLE rh_apontamentos ADD CONSTRAINT rh_apontamentos_tipo_check CHECK (tipo IN ('hora_extra','feriado','falta','desconto','bonus','outro','adicional_noturno','comissao'))`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS rh_pagamentos (
        id                  SERIAL PRIMARY KEY,
        funcionario_id      INTEGER NOT NULL,
        mes_ref             TEXT NOT NULL,
        tipo                TEXT NOT NULL CHECK (tipo IN ('entrega','grelhado','comissao','outro')),
        descricao           TEXT,
        valor               NUMERIC(10,2) DEFAULT 0,
        data_ref            DATE,
        status              TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','aprovado','rejeitado')),
        solicitante_nome    TEXT,
        aprovador_id        INTEGER,
        motivo_rejeicao     TEXT,
        criado_em           TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em       TIMESTAMPTZ DEFAULT NOW(),
        loja_id             INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS rh_meta_fds_config (
        id            INTEGER NOT NULL DEFAULT 1 CHECK (id=1),
        faixas        JSONB NOT NULL DEFAULT '[{"meta":18000,"premio":75},{"meta":24000,"premio":100}]'::jsonb,
        modo_rateio   TEXT NOT NULL DEFAULT 'todos'
                      CHECK (modo_rateio IN ('todos','participou','proporcional')),
        atualizado_por INTEGER,
        atualizado_em TIMESTAMPTZ DEFAULT NOW(),
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        UNIQUE(loja_id, id)
      )
    `).catch(() => {});
    await pool.query(`
      INSERT INTO rh_meta_fds_config(id) VALUES(1) ON CONFLICT(loja_id, id) DO NOTHING
    `).catch(() => {});
    // Garante colunas novas em tabela existente
    for (const [col, def] of [
      ['status',           "TEXT NOT NULL DEFAULT 'pendente'"],
      ['solicitante_nome', 'TEXT'],
      ['aprovador_id',     'INTEGER'],
      ['motivo_rejeicao',  'TEXT'],
      ['atualizado_em',    'TIMESTAMPTZ DEFAULT NOW()'],
    ]) await pool.query(`ALTER TABLE rh_pagamentos ADD COLUMN IF NOT EXISTS ${col} ${def}`).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS rh_documentos_funcionario (
        id SERIAL PRIMARY KEY,
        funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id),
        tipo TEXT NOT NULL CHECK(tipo IN ('holerite','aviso_ferias','recibo_ferias','atestado','advertencia','outro')),
        titulo TEXT NOT NULL,
        competencia TEXT,
        observacao TEXT,
        arquivo_nome TEXT NOT NULL,
        arquivo_mime TEXT NOT NULL,
        arquivo_tamanho BIGINT NOT NULL DEFAULT 0,
        arquivo_hash_sha256 TEXT NOT NULL,
        storage_key TEXT NOT NULL UNIQUE,
        exige_confirmacao BOOLEAN NOT NULL DEFAULT true,
        publicado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        publicado_por INTEGER,
        visualizado_em TIMESTAMPTZ,
        confirmado_em TIMESTAMPTZ,
        confirmado_por INTEGER,
        confirmacao_ip TEXT,
        confirmacao_user_agent TEXT,
        status TEXT NOT NULL DEFAULT 'ativo' CHECK(status IN ('ativo','arquivado')),
        loja_id INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(e=>console.warn('[rh] rh_documentos_funcionario:',e.message));
    await garantirDocumentosGerais(pool);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_rh_docs_func_status ON rh_documentos_funcionario(loja_id,funcionario_id,status,publicado_em DESC)`).catch(()=>{});

        // Adiciona colunas extras em funcionarios se não existirem
    for (const [col, def] of [
      ['cargo', 'TEXT'],
      ['salario_base', 'NUMERIC(10,2) DEFAULT 0'],
      ['vale_alimentacao', 'NUMERIC(10,2) DEFAULT 0'],
      ['freelancer', 'BOOLEAN NOT NULL DEFAULT false'],
    ]) await pool.query(`ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS ${col} ${def}`).catch(() => {});
  }
  // Aguarda 2s para garantir que config.js já criou a tabela funcionarios
  setTimeout(() => {
    // Cria tabela rh_escalas se não existir
  pool.query(`
    CREATE TABLE IF NOT EXISTS rh_escalas (
      id              SERIAL PRIMARY KEY,
      funcionario_id  INTEGER NOT NULL,
      data_inicio     DATE NOT NULL,
      tipo_escala     TEXT DEFAULT 'F',
      primeiro_dia    TEXT DEFAULT 'trabalho',
      trabalha_fds    TEXT DEFAULT 'ambos',
      criado_em       TIMESTAMPTZ DEFAULT NOW(),
      atualizado_em   TIMESTAMPTZ DEFAULT NOW(),
      loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
      UNIQUE(loja_id, funcionario_id)
    )
  `).catch(e => console.warn('[rh] rh_escalas:', e.message));

  // Garante coluna sexo em funcionarios
  pool.query(`ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS sexo TEXT DEFAULT 'F'`).catch(() => {});
  pool.query(`ALTER TABLE rh_escalas ADD COLUMN IF NOT EXISTS trabalha_fds TEXT DEFAULT 'ambos'`).catch(() => {});

  initTables().catch(e => console.error('[rh] initTables:', e.message));
  }, 2000);

  // ── GET /ficha?funcionario_id=X&mes=MM/YYYY ────────────────────────────────
  r.get('/ficha', async (req, res) => {
    const { funcionario_id, mes } = req.query;
    if (!funcionario_id || !mes) return res.status(400).json({ ok: false, erro: 'funcionario_id e mes obrigatórios' });
    try {
      // Ficha base
      const { rows: fichas } = await pool.query(`
        SELECT * FROM rh_fichas WHERE funcionario_id = $1 AND mes_ref = $2
      `, [funcionario_id, mes]);

      // Apontamentos
      const { rows: apontamentos } = await pool.query(`
        SELECT * FROM rh_apontamentos
        WHERE funcionario_id = $1 AND mes_ref = $2 AND status = 'aprovado'
        ORDER BY data_ref ASC, id ASC
      `, [funcionario_id, mes]);

      // Pagamentos extras
      const { rows: pagamentos } = await pool.query(`
        SELECT * FROM rh_pagamentos
        WHERE funcionario_id = $1 AND mes_ref = $2 AND status = 'aprovado'
        ORDER BY data_ref ASC, id ASC
      `, [funcionario_id, mes]);

      // Retiradas do mês
      const { rows: retiradas } = await pool.query(`
        SELECT COALESCE(SUM(valor_total), 0) AS total
        FROM retiradas WHERE funcionario_id = $1 AND mes = $2
          AND to_jsonb(retiradas)->>'politica_aquisicao_id' IS NULL
      `, [funcionario_id, mes]);

      // Dados base do funcionário
      const { rows: func } = await pool.query(`
        SELECT id, nome, cargo,
               COALESCE(salario_base, 0) AS salario_base,
               COALESCE(vale_alimentacao, 0) AS vale_alimentacao,
               limite_retirada
        FROM funcionarios WHERE id = $1 AND COALESCE(freelancer,false)=false
      `, [funcionario_id]);

      res.json({
        ok: true,
        funcionario: func[0] || null,
        ficha: fichas[0] || null,
        apontamentos,
        pagamentos,
        total_retiradas: parseFloat(retiradas[0]?.total || 0),
      });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /ficha — cria ou atualiza ficha mensal ────────────────────────────
  r.post('/ficha', async (req, res) => {
    const { funcionario_id, mes_ref, salario_base, vale_alimentacao,
            escala_domingo, valor_domingo, observacao } = req.body;
    if (!funcionario_id || !mes_ref) return res.status(400).json({ ok: false, erro: 'funcionario_id e mes_ref obrigatórios' });
    try {
      const { rows } = await pool.query(`
        INSERT INTO rh_fichas
          (funcionario_id, mes_ref, salario_base, vale_alimentacao, escala_domingo, valor_domingo, observacao, atualizado_em)
        VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
        ON CONFLICT (loja_id, funcionario_id, mes_ref) DO UPDATE SET
          salario_base     = $3,
          vale_alimentacao = $4,
          escala_domingo   = $5,
          valor_domingo    = $6,
          observacao       = $7,
          atualizado_em    = NOW()
        RETURNING *
      `, [funcionario_id, mes_ref,
          parseFloat(salario_base || 0), parseFloat(vale_alimentacao || 0),
          parseInt(escala_domingo || 0), parseFloat(valor_domingo || 0),
          observacao || null]);
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /apontamento ──────────────────────────────────────────────────────
  r.post('/apontamento', async (req, res) => {
    const { funcionario_id, mes_ref, tipo, descricao, quantidade, valor_unitario, data_ref } = req.body;
    if (!funcionario_id || !mes_ref || !tipo) return res.status(400).json({ ok: false, erro: 'funcionario_id, mes_ref e tipo obrigatórios' });
    const qtd = parseFloat(quantidade || 0);
    const vUnit = parseFloat(valor_unitario || 0);
    try {
      const { rows } = await pool.query(`
        INSERT INTO rh_apontamentos
          (funcionario_id, mes_ref, tipo, descricao, quantidade, valor_unitario, valor_total, data_ref)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
      `, [funcionario_id, mes_ref, tipo, descricao || null, qtd, vUnit, qtd * vUnit, data_ref || null]);
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── PUT /apontamento/:id — editar apontamento ────────────────────────────────
  r.put('/apontamento/:id', async (req, res) => {
    const { tipo, descricao, quantidade, valor_unitario, data_ref } = req.body;
    try {
      const qtd  = parseFloat(quantidade  || 0);
      const vUnit = parseFloat(valor_unitario || 0);
      await pool.query(`
        UPDATE rh_apontamentos SET
          tipo = COALESCE($1, tipo),
          descricao = $2,
          quantidade = $3,
          valor_unitario = $4,
          valor_total = $5,
          data_ref = $6,
          atualizado_em = NOW()
        WHERE id = $7
      `, [tipo||null, descricao||null, qtd, vUnit, qtd*vUnit, data_ref||null, parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── DELETE /apontamento/:id ────────────────────────────────────────────────
  r.delete('/apontamento/:id', async (req, res) => {
    try {
      await pool.query(`DELETE FROM rh_apontamentos WHERE id = $1`, [parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /pagamento ────────────────────────────────────────────────────────
  r.post('/pagamento', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const { funcionario_id, mes_ref, tipo, descricao, valor, data_ref } = req.body;
    if (!funcionario_id || !mes_ref || !tipo) return res.status(400).json({ ok: false, erro: 'funcionario_id, mes_ref e tipo obrigatórios' });
    try {
      const { rows } = await pool.query(`
        INSERT INTO rh_pagamentos
          (funcionario_id, mes_ref, tipo, descricao, valor, data_ref, status, aprovador_id)
        VALUES ($1,$2,$3,$4,$5,$6,'aprovado',$7) RETURNING *
      `, [funcionario_id, mes_ref, tipo, descricao || null, parseFloat(valor || 0), data_ref || null, req.user?.id || null]);
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── DELETE /pagamento/:id ──────────────────────────────────────────────────
  r.delete('/pagamento/:id', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    try {
      await pool.query(`DELETE FROM rh_pagamentos WHERE id = $1`, [parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /resumo-mes?mes=MM/YYYY — todos funcionários no mês ───────────────
  r.get('/resumo-mes', async (req, res) => {
    const { mes } = req.query;
    if (!mes) return res.status(400).json({ ok: false, erro: 'mes obrigatório' });
    try {
      const { rows } = await pool.query(`
        SELECT
          f.id, f.nome, f.cargo,
          COALESCE(fi.salario_base,    0) AS salario_base,
          COALESCE(fi.vale_alimentacao,0) AS vale_alimentacao,
          COALESCE(fi.escala_domingo,  0)                    AS escala_domingo,
          COALESCE(fi.valor_domingo,   0)                    AS valor_domingo,
          COALESCE((SELECT SUM(valor_total) FROM rh_apontamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND tipo NOT IN ('falta','desconto')
                    AND status='aprovado'), 0) AS total_acrescimos,
          COALESCE((SELECT SUM(valor_total) FROM rh_apontamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND tipo IN ('falta','desconto')
                    AND status='aprovado'), 0)     AS total_descontos,
          COALESCE((SELECT SUM(valor)       FROM rh_pagamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND status='aprovado'), 0)                 AS total_extras,
          COALESCE((SELECT SUM(valor_total) FROM retiradas
                    WHERE funcionario_id=f.id AND mes=$1
                      AND to_jsonb(retiradas)->>'politica_aquisicao_id' IS NULL), 0)                                          AS total_retiradas
        FROM funcionarios f
        LEFT JOIN rh_fichas fi ON fi.funcionario_id = f.id AND fi.mes_ref = $1
        WHERE f.ativo = true AND COALESCE(f.freelancer,false) = false
        ORDER BY f.nome ASC
      `, [mes]);

      const data = rows.map(r => {
        const base     = parseFloat(r.salario_base);
        const va       = parseFloat(r.vale_alimentacao);
        const domingos = parseFloat(r.escala_domingo) * parseFloat(r.valor_domingo);
        const acres    = parseFloat(r.total_acrescimos);
        const desc     = parseFloat(r.total_descontos);
        const extras   = parseFloat(r.total_extras);
        const retiradas= parseFloat(r.total_retiradas);
        const bruto    = base + va + domingos + acres + extras - desc;
        const liquido  = bruto - retiradas;
        return { ...r, domingos, bruto, liquido,
          salario_base: base, vale_alimentacao: va,
          total_acrescimos: acres, total_descontos: desc,
          total_extras: extras, total_retiradas: retiradas };
      });

      res.json({ ok: true, data, mes });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── PUT /funcionario/:id — atualiza salário/VA base ───────────────────────
  r.put('/funcionario/:id', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const { salario_base, vale_alimentacao, cargo } = req.body;
    try {
      await pool.query(`
        UPDATE funcionarios SET
          salario_base     = COALESCE($1, salario_base),
          vale_alimentacao = COALESCE($2, vale_alimentacao),
          cargo            = COALESCE($3, cargo),
          atualizado_em    = NOW()
        WHERE id = $4
      `, [salario_base !== undefined ? parseFloat(salario_base) : null,
          vale_alimentacao !== undefined ? parseFloat(vale_alimentacao) : null,
          cargo || null,
          parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /escalas?mes=MM/YYYY ──────────────────────────────────────────────
  r.get('/escalas', async (req, res) => {
    const { mes } = req.query;
    try {
      // Busca configurações de escala de todos os funcionários
      const { rows: configs } = await pool.query(`
        SELECT e.*, f.nome, f.cargo,
               CASE WHEN f.cargo ILIKE '%propri%' OR f.cargo ILIKE '%gerente%' OR f.cargo ILIKE '%homem%' OR f.sexo = 'M' THEN 'M' ELSE 'F' END AS sexo_calc
        FROM rh_escalas e
        JOIN funcionarios f ON f.id = e.funcionario_id
        WHERE f.ativo = true AND COALESCE(f.freelancer,false) = false
        ORDER BY f.nome ASC
      `).catch(() => ({ rows: [] }));
      res.json({ ok: true, data: configs });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /escalas ─────────────────────────────────────────────────────────
  r.post('/escalas', async (req, res) => {
    res.status(409).json({ok:false,erro:'Configure horários e rodízio em RH → Jornada e Ausências, com data de vigência.'});
  });

  // ── Premiação por meta de faturamento do fim de semana ───────────────────
  function somenteAdmin(req, res, next) {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    next();
  }

  function trabalhaNoDia(func, data) {
    if (!func.data_inicio) return null;
    const inicioIso = func.data_inicio instanceof Date
      ? func.data_inicio.toISOString().slice(0,10)
      : String(func.data_inicio).match(/^\d{4}-\d{2}-\d{2}/)?.[0];
    if (!inicioIso) return null;
    const inicio = new Date(`${inicioIso}T12:00:00`);
    const dia = new Date(`${data}T12:00:00`);
    if (Number.isNaN(inicio.getTime()) || Number.isNaN(dia.getTime())) return null;
    if (dia < inicio) return false;
    const dow = dia.getDay();
    const fds = func.trabalha_fds || 'ambos';
    if (fds === 'nao' || (fds === 'domingo' && dow !== 0) || (fds === 'sabado' && dow !== 6)) return false;
    if (dow === 6) return true;
    if (dow !== 0) return false;

    const primDom = new Date(inicio);
    for (let i=0; i<7 && primDom.getDay() !== 0; i++) {
      primDom.setDate(primDom.getDate() + 1);
    }
    if (primDom.getDay() !== 0) return null;
    if (dia < primDom) return false;
    const semanas = Math.round((dia - primDom) / 604800000);
    const tipo = func.tipo_escala || 'F';
    const primeiro = func.primeiro_dia || 'trabalho';
    if (tipo === 'M') {
      const ciclo = primeiro === 'trabalho' ? [true,true,false] : [false,true,true];
      return ciclo[((semanas % 3) + 3) % 3];
    }
    return semanas % 2 === 0 ? primeiro === 'trabalho' : primeiro !== 'trabalho';
  }

  function dataIsoLocal(data) {
    return `${data.getFullYear()}-${String(data.getMonth()+1).padStart(2,'0')}-${String(data.getDate()).padStart(2,'0')}`;
  }

  r.get('/meta-fds/config', somenteAdmin, async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT faixas, modo_rateio, atualizado_em FROM rh_meta_fds_config WHERE id=1`);
      res.json({ ok:true, data:rows[0] || { faixas:[{meta:18000,premio:75},{meta:24000,premio:100}], modo_rateio:'todos' } });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.put('/meta-fds/config', somenteAdmin, async (req, res) => {
    const modo = req.body.modo_rateio;
    const faixas = Array.isArray(req.body.faixas) ? req.body.faixas
      .map(f => ({ meta:Number(f.meta), premio:Number(f.premio) }))
      .filter(f => Number.isFinite(f.meta) && Number.isFinite(f.premio) && f.meta > 0 && f.premio >= 0)
      .sort((a,b) => a.meta-b.meta) : [];
    if (!['todos','participou','proporcional'].includes(modo) || !faixas.length)
      return res.status(400).json({ ok:false, erro:'Informe ao menos uma faixa válida e uma forma de cálculo' });
    if (new Set(faixas.map(f => f.meta)).size !== faixas.length)
      return res.status(400).json({ ok:false, erro:'Não repita o mesmo valor de meta' });
    try {
      await pool.query(`
        INSERT INTO rh_meta_fds_config(id,faixas,modo_rateio,atualizado_por,atualizado_em)
        VALUES(1,$1::jsonb,$2,$3,NOW())
        ON CONFLICT(loja_id, id) DO UPDATE SET faixas=$1::jsonb, modo_rateio=$2, atualizado_por=$3, atualizado_em=NOW()
      `, [JSON.stringify(faixas), modo, req.user.id]);
      res.json({ ok:true, data:{faixas,modo_rateio:modo} });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  r.get('/meta-fds/calcular', somenteAdmin, async (req, res) => {
    const mes = String(req.query.mes || ''); // YYYY-MM
    if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ ok:false, erro:'Mês inválido' });
    try {
      const [ano, mesNum] = mes.split('-').map(Number);
      if (mesNum < 1 || mesNum > 12) return res.status(400).json({ ok:false, erro:'Mês inválido' });
      const inicio = new Date(ano, mesNum-1, 1, 12);
      const fim = new Date(ano, mesNum, 1, 12);
      const sabados = [];
      for (const d=new Date(inicio); d<fim; d.setDate(d.getDate()+1)) {
        if (d.getDay()===6) {
          const sab=dataIsoLocal(d), domObj=new Date(d); domObj.setDate(domObj.getDate()+1);
          sabados.push({sabado:sab,domingo:dataIsoLocal(domObj)});
        }
      }
      const datas = sabados.flatMap(x => [x.sabado,x.domingo]);
      const [{rows:fatRows},{rows:funcs},{rows:cfgRows},{rows:ausRows}] = await Promise.all([
        pool.query(`
          SELECT data_inicio::text AS data, COALESCE(SUM(fat_liquido),0)::numeric AS valor
          FROM faturamento_periodos
          WHERE tipo_periodo='dia' AND data_inicio = ANY($1::date[])
          GROUP BY data_inicio
        `, [datas]),
        pool.query(`
          SELECT f.id,f.nome,f.cargo,e.data_inicio,e.tipo_escala,e.primeiro_dia,e.trabalha_fds
          FROM funcionarios f LEFT JOIN rh_escalas e ON e.funcionario_id=f.id
          WHERE f.ativo=true AND COALESCE(f.freelancer,false)=false ORDER BY f.nome
        `),
        pool.query(`SELECT faixas,modo_rateio FROM rh_meta_fds_config WHERE id=1`),
        pool.query(`
          SELECT funcionario_id,tipo,data_inicio::text,data_fim::text
          FROM ponto_ausencias
          WHERE status='ativo'
            AND data_inicio <= $2::date
            AND data_fim >= $1::date
            AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
                 OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        `,[dataIsoLocal(inicio),dataIsoLocal(new Date(ano,mesNum,0,12))])
      ]);
      const cfg = cfgRows[0] || {faixas:[{meta:18000,premio:75},{meta:24000,premio:100}],modo_rateio:'todos'};
      const faixas = [...(cfg.faixas||[])].sort((a,b)=>Number(a.meta)-Number(b.meta));
      const fat = Object.fromEntries(fatRows.map(x => [String(x.data).slice(0,10),Number(x.valor)]));
      const ausenciaNoDia=(funcId,data)=>{
        const a=ausRows.find(x=>Number(x.funcionario_id)===Number(funcId)
          && data>=String(x.data_inicio).slice(0,10)
          && data<=String(x.data_fim).slice(0,10));
        return a||null;
      };
      const versoes=await carregarEscalas(pool,req.user.lojaId);
      const trabalhaVigente=(f,data)=>{const d=resolverEscala(versoes.filter(v=>iso(v.vigencia_inicio)!=='1900-01-01'),f.id,req.user.lojaId,data);return d?!d.folga:trabalhaNoDia(f,data);};
      const finais = sabados.map(fds => {
        const fatSab=Number(fat[fds.sabado]||0), fatDom=Number(fat[fds.domingo]||0), total=fatSab+fatDom;
        const faixa=[...faixas].reverse().find(f=>total>=Number(f.meta));
        const premio=faixa?Number(faixa.premio):0;
        const pessoas=funcs.map(f => {
          const ausSab=ausenciaNoDia(f.id,fds.sabado), ausDom=ausenciaNoDia(f.id,fds.domingo);
          const sab=ausSab?false:trabalhaVigente(f,fds.sabado);
          const dom=ausDom?false:trabalhaVigente(f,fds.domingo);
          const dias=[sab,dom].filter(Boolean).length;
          const afastadoFimSemana=!!ausSab&&!!ausDom;
          let fator=cfg.modo_rateio==='todos'
            ? (afastadoFimSemana?0:1)
            : cfg.modo_rateio==='participou' ? (dias>0?1:0) : dias/2;
          if (!premio) fator=0;
          return {
            id:f.id,nome:f.nome,cargo:f.cargo||'',trabalhou_sabado:sab,trabalhou_domingo:dom,
            ausente_sabado:ausSab?ausSab.tipo:null,ausente_domingo:ausDom?ausDom.tipo:null,
            afastado_fim_semana:afastadoFimSemana,
            sem_escala:sab===null&&dom===null,fator,valor:Number((premio*fator).toFixed(2))
          };
        });
        return {...fds,faturamento_sabado:fatSab,faturamento_domingo:fatDom,total,
          meta_atingida:faixa?Number(faixa.meta):null,premio_base:premio,
          dados_completos:Object.prototype.hasOwnProperty.call(fat,fds.sabado)&&Object.prototype.hasOwnProperty.call(fat,fds.domingo),
          pessoas,total_premiacao:Number(pessoas.reduce((s,p)=>s+p.valor,0).toFixed(2))};
      });
      res.json({ok:true,data:{mes,config:cfg,finais,resumo:{
        finais_analisados:finais.length, metas_batidas:finais.filter(x=>x.premio_base>0).length,
        total_faturamento:Number(finais.reduce((s,x)=>s+x.total,0).toFixed(2)),
        total_premiacao:Number(finais.reduce((s,x)=>s+x.total_premiacao,0).toFixed(2))
      }}});
    } catch(e) { res.status(500).json({ok:false,erro:e.message}); }
  });

  // ── POST /apontamento com data ─────────────────────────────────────────────
  // (já existe, mas vamos adicionar suporte a múltiplas datas via array)
  r.post('/apontamentos-lote', async (req, res) => {
    const { funcionario_id, mes_ref, tipo, descricao, datas, horas } = req.body;
    if (!funcionario_id || !mes_ref || !tipo || !datas?.length)
      return res.status(400).json({ ok: false, erro: 'Campos obrigatórios faltando' });
    try {
      const inseridos = [];
      for (const data of datas) {
        const { rows } = await pool.query(`
          INSERT INTO rh_apontamentos
            (funcionario_id, mes_ref, tipo, descricao, quantidade, valor_unitario, valor_total, data_ref)
          VALUES ($1,$2,$3,$4,$5,0,0,$6) RETURNING *
        `, [funcionario_id, mes_ref, tipo, descricao || null, parseFloat(horas || 0), data]);
        inseridos.push(rows[0]);
      }
      res.json({ ok: true, inseridos: inseridos.length });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /lancamentos-pendentes/count ─────────────────────────────────────
  r.get('/lancamentos-pendentes/count', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          (SELECT COUNT(*) FROM rh_apontamentos a JOIN funcionarios f ON f.id=a.funcionario_id
            WHERE a.status='pendente' AND COALESCE(f.freelancer,false)=false) +
          (SELECT COUNT(*) FROM rh_pagamentos p JOIN funcionarios f ON f.id=p.funcionario_id
            WHERE p.status='pendente' AND COALESCE(f.freelancer,false)=false) AS total
      `);
      res.json({ ok: true, total: parseInt(rows[0].total || 0) });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /lancamentos-pendentes ───────────────────────────────────────────
  r.get('/lancamentos-pendentes', async (req, res) => {
    try {
      const { rows: aponts } = await pool.query(`
        SELECT a.*, f.nome AS funcionario_nome, f.cargo, 'apontamento' AS origem
        FROM rh_apontamentos a JOIN funcionarios f ON f.id=a.funcionario_id AND COALESCE(f.freelancer,false)=false
        WHERE a.status='pendente' ORDER BY a.criado_em DESC
      `);
      const { rows: pags } = await pool.query(`
        SELECT p.*, f.nome AS funcionario_nome, f.cargo, 'pagamento' AS origem,
               p.valor AS valor_total, 1 AS quantidade, p.valor AS valor_unitario
        FROM rh_pagamentos p JOIN funcionarios f ON f.id=p.funcionario_id AND COALESCE(f.freelancer,false)=false
        WHERE p.status='pendente' ORDER BY p.criado_em DESC
      `);
      res.json({ ok: true, data: [...aponts, ...pags].sort((a,b) => new Date(b.criado_em)-new Date(a.criado_em)) });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /lancamento/:id/editar ──────────────────────────────────────────
  r.post('/lancamento/:id/editar', async (req, res) => {
    const { descricao, valor, data_ref, origem } = req.body;
    try {
      if (origem === 'pagamento') {
        await pool.query(
          `UPDATE rh_pagamentos SET descricao=$1, valor=$2, data_ref=$3, atualizado_em=NOW() WHERE id=$4`,
          [descricao||null, parseFloat(valor)||0, data_ref||null, parseInt(req.params.id)]
        );
      } else {
        const v = parseFloat(valor)||0;
        await pool.query(
          `UPDATE rh_apontamentos SET descricao=$1, valor_total=$2, data_ref=$3, atualizado_em=NOW() WHERE id=$4`,
          [descricao||null, v, data_ref||null, parseInt(req.params.id)]
        );
      }
      res.json({ ok: true });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /lancamento/:id/aprovar ─────────────────────────────────────────
  r.post('/lancamento/:id/aprovar', async (req, res) => {
    const { origem } = req.body; // 'pagamento' ou undefined (apontamento)
    try {
      if (origem === 'pagamento') {
        const { rows } = await pool.query(`
          UPDATE rh_pagamentos SET status='aprovado', aprovador_id=$1, atualizado_em=NOW()
          WHERE id=$2 RETURNING *
        `, [req.user?.id||null, parseInt(req.params.id)]);
        if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
        return res.json({ ok: true, data: rows[0] });
      }
      const { rows } = await pool.query(`
        UPDATE rh_apontamentos SET status='aprovado', aprovador_id=$1, atualizado_em=NOW()
        WHERE id=$2 RETURNING *
      `, [req.user?.id||null, parseInt(req.params.id)]);
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /lancamento/:id/rejeitar ────────────────────────────────────────
  r.post('/lancamento/:id/rejeitar', async (req, res) => {
    const { motivo, origem } = req.body;
    try {
      if (origem === 'pagamento') {
        const { rows } = await pool.query(`
          UPDATE rh_pagamentos SET status='rejeitado', aprovador_id=$1,
            motivo_rejeicao=$2, atualizado_em=NOW()
          WHERE id=$3 RETURNING *
        `, [req.user?.id||null, motivo||null, parseInt(req.params.id)]);
        if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
        return res.json({ ok: true, data: rows[0] });
      }
      const { rows } = await pool.query(`
        UPDATE rh_apontamentos SET status='rejeitado', aprovador_id=$1,
          motivo_rejeicao=$2, atualizado_em=NOW()
        WHERE id=$3 RETURNING *
      `, [req.user?.id||null, motivo||null, parseInt(req.params.id)]);
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  r.get('/relatorio', async (req, res) => {
    const { mes, ids } = req.query;
    if (!mes) return res.status(400).json({ ok: false, erro: 'mes obrigatório' });
    try {
      const idsArr = ids ? ids.split(',').map(Number).filter(Boolean) : null;
      const whereFunc = idsArr ? `AND f.id = ANY($2::int[])` : '';
      const params = idsArr ? [mes, idsArr] : [mes];

      const { rows } = await pool.query(`
        SELECT
          f.id, f.nome, f.cargo,
          COALESCE(fi.salario_base, 0)     AS salario_base,
          COALESCE(fi.vale_alimentacao, 0) AS vale_alimentacao,
          COALESCE(fi.observacao, '')      AS observacao,
          COALESCE((SELECT SUM(valor_total) FROM rh_apontamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND tipo NOT IN ('falta','desconto')
                    AND status='aprovado'), 0) AS total_acrescimos,
          COALESCE((SELECT SUM(valor_total) FROM rh_apontamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND tipo IN ('falta','desconto')
                    AND status='aprovado'), 0) AS total_descontos,
          COALESCE((SELECT SUM(valor) FROM rh_pagamentos
                    WHERE funcionario_id=f.id AND mes_ref=$1 AND status='aprovado'), 0) AS total_extras,
          COALESCE((SELECT SUM(valor_total) FROM retiradas
                    WHERE funcionario_id=f.id AND mes=$1
                      AND to_jsonb(retiradas)->>'politica_aquisicao_id' IS NULL), 0) AS total_retiradas
        FROM funcionarios f
        LEFT JOIN rh_fichas fi ON fi.funcionario_id=f.id AND fi.mes_ref=$1
        WHERE f.ativo=true AND COALESCE(f.freelancer,false)=false ${whereFunc}
        ORDER BY f.nome ASC
      `, params);

      // Busca detalhes de cada funcionário
      const funcIds = rows.map(r => r.id);

      // Apontamentos (horas extras, faltas, metas/bônus, etc.)
      const { rows: aponts } = await pool.query(`
        SELECT *, rh_apontamentos.data_ref::text AS data_ref
        FROM rh_apontamentos
        WHERE funcionario_id = ANY($1::int[]) AND mes_ref = $2
          AND status = 'aprovado'
        ORDER BY funcionario_id, rh_apontamentos.data_ref ASC NULLS LAST, id ASC
      `, [funcIds, mes]);

      // Pagamentos (entregas, grelhados) — tabela separada
      const { rows: pagamentos } = await pool.query(`
        SELECT *, rh_pagamentos.data_ref::text AS data_ref
        FROM rh_pagamentos
        WHERE funcionario_id = ANY($1::int[]) AND mes_ref = $2 AND status = 'aprovado'
        ORDER BY funcionario_id, rh_pagamentos.data_ref ASC NULLS LAST, id ASC
      `, [funcIds, mes]);

      // Retiradas de produtos
      const { rows: retiradas } = await pool.query(`
        SELECT r.*, p.descricao AS produto_nome,
               p.preco_custo AS produto_custo, p.preco_venda AS produto_venda
        FROM retiradas r
        LEFT JOIN produtos p ON p.id = r.produto_id
        WHERE r.funcionario_id = ANY($1::int[]) AND r.mes = $2
          AND to_jsonb(r)->>'politica_aquisicao_id' IS NULL
        ORDER BY r.funcionario_id, r.dt_retirada ASC
      `, [funcIds, mes]);

      const data = rows.map(r => ({
        ...r,
        salario_base:      parseFloat(r.salario_base),
        vale_alimentacao:  parseFloat(r.vale_alimentacao),
        total_acrescimos:  parseFloat(r.total_acrescimos),
        total_descontos:   parseFloat(r.total_descontos),
        total_extras:      parseFloat(r.total_extras),
        total_retiradas:   parseFloat(r.total_retiradas),
        apontamentos:      aponts.filter(a => a.funcionario_id === r.id),
        pagamentos:        pagamentos.filter(p => p.funcionario_id === r.id),
        retiradas_detalhe: retiradas.filter(ret => ret.funcionario_id === r.id),
      }));

      res.json({ ok: true, data, mes });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  return r;
};
