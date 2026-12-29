/**
 * routes/ponto.js — Controle de Ponto Eletrônico
 * Integrado ao módulo RH — Bom Beef Valinhos
 */
const express = require('express');
const autenticar = require('../middleware/auth');
const {funcionarioDoPonto}=require('../lib/ponto-identidade');
const {validarEscala,resolverEscala,initEscalas,carregarEscalas,salvarEscala,iso,calendarioEscala,resumirSemana,alertasEntreDias}=require('../lib/ponto-escala');
const {validarPeriodo,editarAusencia}=require('../lib/ponto-ausencia');

module.exports = function(pool) {
  const r = express.Router();
  r.use(autenticar());

  // ── Init tabelas ───────────────────────────────────────────────────────────
  async function initTables() {
    // Adiciona colunas de jornada à tabela de funcionários
    const alters = [
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS horario_entrada TIME DEFAULT '08:00'`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS horario_saida   TIME DEFAULT '18:00'`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS intervalo_min   INTEGER DEFAULT 60`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS jornada_horas   NUMERIC(4,2) DEFAULT 8`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS tolerancia_min  INTEGER DEFAULT 10`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS dias_folga      TEXT[] DEFAULT ARRAY[]::TEXT[]`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS usa_ponto       BOOLEAN DEFAULT true`,
      `ALTER TABLE funcionarios ADD COLUMN IF NOT EXISTS freelancer      BOOLEAN NOT NULL DEFAULT false`,
    ];
    for (const sql of alters) await pool.query(sql).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ponto_registros (
        id                SERIAL PRIMARY KEY,
        funcionario_id    INTEGER NOT NULL REFERENCES funcionarios(id),
        data_ref          DATE NOT NULL DEFAULT CURRENT_DATE,
        entrada           TIMESTAMPTZ,
        saida_intervalo   TIMESTAMPTZ,
        retorno_intervalo TIMESTAMPTZ,
        saida             TIMESTAMPTZ,
        entrada_manual    BOOLEAN DEFAULT FALSE,
        saida_manual      BOOLEAN DEFAULT FALSE,
        justificativa     TEXT,
        observacao        TEXT,
        status            TEXT DEFAULT 'ok' CHECK(status IN('ok','pendente','ajustado','falta','justificado')),
        criado_por        TEXT,
        atualizado_em     TIMESTAMPTZ DEFAULT NOW(),
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(e=>console.error('[ponto] criar ponto_registros:', e.message));

    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_ponto_loja_func_data ON ponto_registros(loja_id, funcionario_id, data_ref)`).catch(()=>{});

    // Tabela de auditoria — registra CADA batida com usuário logado, IP e timestamp
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ponto_auditoria (
        id              SERIAL PRIMARY KEY,
        ponto_id        INTEGER REFERENCES ponto_registros(id),
        funcionario_id  INTEGER,
        tipo            TEXT NOT NULL,
        horario_batida  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        usuario_login   TEXT,
        usuario_nome    TEXT,
        usuario_perfil  TEXT,
        ip_address      TEXT,
        user_agent      TEXT,
        manual          BOOLEAN DEFAULT FALSE,
        obs             TEXT,
        loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )`).catch(()=>{});

    // Colunas de auditoria extras no registro (quem registrou entrada/saída especificamente)
    const audCols = [
      ['entrada_por', 'TEXT'],
      ['saida_por', 'TEXT'],
      ['entrada_em', 'TIMESTAMPTZ'],
      ['saida_em', 'TIMESTAMPTZ'],
      // Apuração/approval de jornada — colunas aditivas, sem apagar histórico.
      ['extra_minutos', 'INTEGER NOT NULL DEFAULT 0'],
      ['intervalo_suprimido_min', 'INTEGER NOT NULL DEFAULT 0'],
      ['aprovacao_status', "TEXT NOT NULL DEFAULT 'nao_aplicavel'"],
      ['aprovacao_por', 'INTEGER'],
      ['aprovacao_em', 'TIMESTAMPTZ'],
      ['aprovacao_obs', 'TEXT'],
      ['troca_folga', 'BOOLEAN NOT NULL DEFAULT false'],
      ['troca_folga_data', 'DATE'],
      ['troca_folga_obs', 'TEXT'],
      ['entrada_antecipada_motivo', 'TEXT'],
      ['intervalo_curto_confirmado', 'BOOLEAN NOT NULL DEFAULT false'],
      ['intervalo_curto_motivo', 'TEXT'],
      ['almoco_corrido_confirmado', 'BOOLEAN NOT NULL DEFAULT false'],
      ['almoco_corrido_justificativa', 'TEXT'],
    ];
    for (const [col, tipo] of audCols) {
      await pool.query(`ALTER TABLE ponto_registros ADD COLUMN IF NOT EXISTS ${col} ${tipo}`)
        .catch(e => console.warn('[ponto] alter col', col, e.message));
    }
    // Garante índice único necessário para ON CONFLICT
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_ponto_loja_func_data ON ponto_registros(loja_id, funcionario_id, data_ref)`)
      .catch(e => console.warn('[ponto] idx:', e.message));

    // Tabela de jornada por dia da semana (0=dom, 1=seg ... 6=sab)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ponto_jornada_dia (
        id              SERIAL PRIMARY KEY,
        funcionario_id  INTEGER NOT NULL REFERENCES funcionarios(id),
        dia_semana      INTEGER NOT NULL CHECK(dia_semana BETWEEN 0 AND 6),
        folga           BOOLEAN DEFAULT false,
        horario_entrada TIME,
        horario_saida   TIME,
        jornada_horas   NUMERIC(4,2),
        intervalo_min   INTEGER,
        loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        UNIQUE(loja_id, funcionario_id, dia_semana)
      )
    `).catch(()=>{});

    // Períodos de férias e afastamentos vinculados ao ponto/RH.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ponto_ausencias (
        id SERIAL PRIMARY KEY,
        funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id),
        tipo TEXT NOT NULL CHECK(tipo IN ('ferias','afastamento','licenca','atestado','outro')),
        data_inicio DATE NOT NULL,
        data_fim DATE NOT NULL,
        motivo TEXT,
        observacao TEXT,
        status TEXT NOT NULL DEFAULT 'ativo' CHECK(status IN ('ativo','cancelado')),
        criado_por INTEGER,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        cancelado_por INTEGER,
        cancelado_em TIMESTAMPTZ,
        loja_id INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        CHECK(data_fim >= data_inicio)
      )
    `).catch(e=>console.warn('[ponto] criar ponto_ausencias:',e.message));
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ponto_ausencias_func_periodo ON ponto_ausencias(funcionario_id,data_inicio,data_fim)`).catch(()=>{});
    await pool.query(`ALTER TABLE ponto_ausencias ADD COLUMN IF NOT EXISTS versao INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE ponto_ausencias ADD COLUMN IF NOT EXISTS historico_edicoes JSONB NOT NULL DEFAULT '[]'::jsonb`);

    // Corrige FK diretamente: drop qualquer FK em funcionario_id e recria apontando para funcionarios
    try {
      // Busca TODAS as FKs da coluna funcionario_id em ponto_registros
      const { rows: fks } = await pool.query(`
        SELECT kcu.constraint_name
        FROM information_schema.key_column_usage kcu
        JOIN information_schema.table_constraints tc
          ON tc.constraint_name = kcu.constraint_name
        WHERE kcu.table_name = 'ponto_registros'
          AND kcu.column_name = 'funcionario_id'
          AND tc.constraint_type = 'FOREIGN KEY'
      `);
      for (const fk of fks) {
        await pool.query(`ALTER TABLE ponto_registros DROP CONSTRAINT IF EXISTS "${fk.constraint_name}"`);
        console.log('[ponto] FK dropada:', fk.constraint_name);
      }
      // Recria apontando para funcionarios (tabela real com os dados)
      await pool.query(`
        ALTER TABLE ponto_registros
        ADD CONSTRAINT ponto_registros_funcionario_id_fkey
        FOREIGN KEY (funcionario_id) REFERENCES funcionarios(id)
      `);
      console.log('[ponto] FK recriada -> funcionarios OK');
    } catch(e) {
      console.warn('[ponto] fix FK:', e.message);
    }
  }
  const inicializacao=initTables().then(()=>initEscalas(pool));
  inicializacao.then(() => {
    console.log('[ponto] tabelas OK');
  }).catch(e => {
    console.error('[ponto] initTables ERRO:', e.message);
  });

  r.use(async(req,res,next)=>{try{await inicializacao;next();}catch(_){res.status(503).json({ok:false,erro:'Configuração de escalas indisponível'});}});
  async function escalaDia(funcionarioId,lojaId,data,versoes){return resolverEscala(versoes||await carregarEscalas(pool,lojaId),funcionarioId,lojaId,data);}
  function aplicarDia(p,d){if(d)Object.assign(p,{horario_entrada:d.horario_entrada,horario_saida:d.horario_saida,jornada_horas:d.jornada_horas,intervalo_min:d.intervalo_min,folga_jornada_dia:d.folga,escala_id:d.escala_id});return p;}

  // ── GET /funcionarios — lista funcionários para o grid de ponto ──────────────
  // Usa tabela funcionarios (unificada)
  r.get('/funcionarios', async (req, res) => {
    try {
      const admin=req.user?.perfil==='admin';
      const vinculo=admin?null:await funcionarioDoPonto(pool,req.user);
      if(vinculo?.erro)return res.json({ok:true,data:[],aviso:vinculo.erro});
      const filtroUsuario = admin ? '' : 'AND id=$2';
      const paramsUsuario = admin ? [req.user.lojaId] : [req.user.lojaId,vinculo.funcionario.id];
      let rows;
      try {
        const r = await pool.query(`
          SELECT id, nome, cargo, email, ativo,
                 COALESCE(horario_entrada,'08:00'::time) AS horario_entrada,
                 COALESCE(horario_saida,'18:00'::time)   AS horario_saida,
                 COALESCE(jornada_horas,8)               AS jornada_horas,
                 COALESCE(intervalo_min,60)              AS intervalo_min,
                 COALESCE(tolerancia_min,10)             AS tolerancia_min,
                 COALESCE(dias_folga,ARRAY[]::TEXT[])    AS dias_folga,
                 COALESCE(usa_ponto,true)                AS usa_ponto
          FROM funcionarios WHERE loja_id=$1 AND ativo=true AND COALESCE(usa_ponto,true)=true AND COALESCE(freelancer,false)=false ${filtroUsuario} ORDER BY nome
        `, paramsUsuario);
        rows = r.rows;
      } catch(_) {
        // dias_folga ainda não existe — fallback
        const r2 = await pool.query(`
          SELECT id, nome, cargo, email, ativo,
                 COALESCE(horario_entrada,'08:00'::time) AS horario_entrada,
                 COALESCE(horario_saida,'18:00'::time)   AS horario_saida,
                 COALESCE(jornada_horas,8)               AS jornada_horas,
                 COALESCE(intervalo_min,60)              AS intervalo_min,
                 COALESCE(tolerancia_min,10)             AS tolerancia_min
          FROM funcionarios WHERE loja_id=$1 AND ativo=true AND COALESCE(usa_ponto,true)=true AND COALESCE(freelancer,false)=false ${filtroUsuario} ORDER BY nome
        `, paramsUsuario);
        rows = r2.rows.map(r => ({ ...r, dias_folga:[] }));
      }
      const vs=await carregarEscalas(pool,req.user.lojaId);
      rows.forEach(f=>aplicarDia(f,resolverEscala(vs,f.id,req.user.lojaId,dataSaoPaulo())));
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Helpers ────────────────────────────────────────────────────────────────
  const FUSO_NEGOCIO = 'America/Sao_Paulo';
  function dataSaoPaulo(data=new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone:FUSO_NEGOCIO, year:'numeric', month:'2-digit', day:'2-digit'
    }).formatToParts(data).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  function horaSaoPaulo(data=new Date()) {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone:FUSO_NEGOCIO, hour:'2-digit', minute:'2-digit', hour12:false
    }).format(data);
  }
  function timestampSaoPaulo(valor) {
    if (!valor) return null;
    if (valor instanceof Date) return valor;
    const texto=String(valor).trim();
    if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(texto)) return new Date(texto);
    const normalizado=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(texto)
      ? `${texto}${texto.length===16?':00':''}-03:00` : texto;
    const data=new Date(normalizado);
    if (Number.isNaN(data.getTime())) throw new Error('Data ou horário inválido');
    return data;
  }
  function minutosSaoPaulo(data) {
    const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{
      timeZone:FUSO_NEGOCIO,hour:'2-digit',minute:'2-digit',hour12:false
    }).formatToParts(new Date(data)).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
    return Number(p.hour)*60+Number(p.minute);
  }
  function calcHoras(entrada, saida, saidaInt, retornoInt, intervaloMin) {
    if (!entrada || !saida) return null;
    const ms = new Date(saida) - new Date(entrada);
    const totalMin = ms / 60000;
    // Intervalo LIVRE: desconta apenas o tempo real de intervalo batido.
    // Se não bateu saída/retorno: não desconta nada (o funcionário
    // pode fazer o almoço em qualquer momento, basta cumprir as horas totais).
    const intReal = (saidaInt && retornoInt)
      ? (new Date(retornoInt) - new Date(saidaInt)) / 60000
      : 0;
    return Math.max(0, (totalMin - intReal) / 60);
  }

  function calcStatus(horasTrab, jornadaHoras, entrada, horarioEntrada, toleranciaMin) {
    if (!entrada) return 'falta';
    const previsto = new Date(`1970-01-01T${horarioEntrada}:00`);
    const atraso   = minutosSaoPaulo(entrada) - (previsto.getHours()*60+previsto.getMinutes());
    if (atraso > (toleranciaMin||10)) return 'atraso';
    if (horasTrab !== null && calcularExtraMinutos(horasTrab, jornadaHoras) > 0) return 'hora_extra';
    return 'ok';
  }

  // Regra operacional: até 30 minutos de excedente total diário não gera extra.
  // Acima do limite, apura o excedente integral; marcações originais são preservadas.
  function calcularExtraMinutos(horasTrab, jornadaHoras, trocaFolga=false) {
    if (trocaFolga || horasTrab === null || horasTrab === undefined) return 0;
    const excedente = Math.max(0, Math.round(Number(horasTrab)*60 - Number(jornadaHoras ?? 8)*60));
    return excedente > 30 ? excedente : 0;
  }

  function minutosEntreBatidas(inicio, fim) {
    // Compara as batidas em HH:mm sem alterar os horários originais.
    return Math.max(0, Math.floor(new Date(fim)/60000) - Math.floor(new Date(inicio)/60000));
  }

  function calcularIntervaloSuprimido(saidaInt, retornoInt, intervaloMin) {
    if (!saidaInt || !retornoInt) return 0;
    return Math.max(0, Number(intervaloMin??60) - minutosEntreBatidas(saidaInt, retornoInt));
  }

  function intervaloApurado(p,previsto) {
    if(p.saida_intervalo&&p.retorno_intervalo)
      return calcularIntervaloSuprimido(p.saida_intervalo,p.retorno_intervalo,previsto);
    return p.almoco_corrido_confirmado?Number(previsto??60):0;
  }

  async function atualizarApuracaoPonto(pontoId,versoes) {
    const { rows } = await pool.query(`
      SELECT p.*,
        COALESCE(jd.horario_entrada,f.horario_entrada) AS horario_entrada_efetivo,
        COALESCE(jd.horario_saida,f.horario_saida) AS horario_saida_efetivo,
        COALESCE(jd.intervalo_min,f.intervalo_min,60) AS intervalo_min_efetivo,
        CASE
          WHEN jd.id IS NOT NULL THEN
            CASE WHEN COALESCE(jd.folga,false) THEN 0
                 ELSE COALESCE(jd.jornada_horas,f.jornada_horas,8) END
          WHEN f.horario_entrada IS NOT NULL AND f.horario_saida IS NOT NULL THEN
            GREATEST(0,
              EXTRACT(EPOCH FROM (f.horario_saida-f.horario_entrada))/3600.0
              - COALESCE(f.intervalo_min,60)/60.0
            )
          ELSE COALESCE(f.jornada_horas,8)
        END AS jornada_horas_efetiva
      FROM ponto_registros p
      JOIN funcionarios f ON f.id=p.funcionario_id
      LEFT JOIN ponto_jornada_dia jd
        ON jd.funcionario_id=p.funcionario_id
       AND jd.dia_semana=EXTRACT(DOW FROM p.data_ref)::int
       AND jd.loja_id=p.loja_id
      WHERE p.id=$1
      LIMIT 1
    `, [pontoId]);
    const p=rows[0];
    if(!p) return null;
    const escala=await escalaDia(p.funcionario_id,p.loja_id,p.data_ref,versoes);
    if(escala)Object.assign(p,{horario_entrada_efetivo:escala.horario_entrada,horario_saida_efetivo:escala.horario_saida,jornada_horas_efetiva:escala.jornada_horas,intervalo_min_efetivo:escala.intervalo_min});
    const horas=calcHoras(p.entrada,p.saida,p.saida_intervalo,p.retorno_intervalo,p.intervalo_min_efetivo);
    const extra=calcularExtraMinutos(horas,p.jornada_horas_efetiva,p.troca_folga,p.entrada,p.saida,p.horario_entrada_efetivo,p.horario_saida_efetivo);
    // As batidas atuais prevalecem sobre a confirmação antiga de almoço corrido.
    const intervalo=intervaloApurado(p,p.intervalo_min_efetivo);
    const horarioPrevisto=String(p.horario_entrada_efetivo||'').slice(0,5);
    const antecipacao=p.entrada && /^\d{2}:\d{2}$/.test(horarioPrevisto)
      ? Number(horarioPrevisto.slice(0,2))*60+Number(horarioPrevisto.slice(3,5))-minutosSaoPaulo(p.entrada) : 0;
    const antecipacaoRelevante=!!p.entrada_antecipada_motivo && antecipacao>15;
    const precisaAprovacao=!p.troca_folga && (extra>0 || intervalo>0 || antecipacaoRelevante);
    const novoStatus=precisaAprovacao
      ? (['aprovado','rejeitado'].includes(p.aprovacao_status) ? 'pendente' : 'pendente')
      : 'nao_aplicavel';
    const { rows: upd } = await pool.query(`
      UPDATE ponto_registros SET
        extra_minutos=$1,
        status=CASE WHEN status='hora_extra' AND $1=0 THEN 'ok' ELSE status END,
        intervalo_suprimido_min=$2,
        aprovacao_status=$3,
        aprovacao_por=CASE WHEN $3='pendente' THEN NULL ELSE aprovacao_por END,
        aprovacao_em=CASE WHEN $3='pendente' THEN NULL ELSE aprovacao_em END,
        atualizado_em=NOW()
      WHERE id=$4
      RETURNING *
    `,[extra,intervalo,novoStatus,pontoId]);
    return upd[0];
  }

  async function recalcularPendenciasRecentes(lojaId) {
    const { rows } = await pool.query(`
      SELECT id FROM ponto_registros
      WHERE COALESCE(aprovacao_status,'nao_aplicavel') IN ('nao_aplicavel','pendente')
        AND loja_id=$1
        AND data_ref >= CURRENT_DATE - INTERVAL '62 days'
        AND (entrada IS NOT NULL OR saida_intervalo IS NOT NULL OR retorno_intervalo IS NOT NULL OR saida IS NOT NULL)
        AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
             OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
      ORDER BY data_ref DESC
      LIMIT 500
    `,[lojaId]);
    const versoes=rows.length?await carregarEscalas(pool,lojaId):[];
    for (const x of rows) await atualizarApuracaoPonto(x.id,versoes);
  }

  async function ausenciaAtiva(funcionarioId, dataRef) {
    const { rows } = await pool.query(`
      SELECT id,tipo,data_inicio,data_fim,motivo,observacao
      FROM ponto_ausencias
      WHERE funcionario_id=$1 AND status='ativo'
        AND $2::date BETWEEN data_inicio AND data_fim
        AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
             OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
      ORDER BY data_inicio DESC LIMIT 1
    `,[funcionarioId,dataRef]);
    return rows[0]||null;
  }

  async function podeRegistrarPara(req, funcionarioId) {
    const id=Number(funcionarioId);
    if(!Number.isSafeInteger(id)||id<=0||!req.user?.lojaId)return false;
    if(req.user.perfil==='admin'){
      const {rows}=await pool.query(`SELECT id FROM funcionarios WHERE id=$1 AND loja_id=$2 AND ativo=true AND COALESCE(usa_ponto,true)=true AND COALESCE(freelancer,false)=false`,[id,req.user.lojaId]);
      return rows.length===1;
    }
    const {funcionario}=await funcionarioDoPonto(pool,req.user);
    return !!funcionario && funcionario.usa_ponto!==false && Number(funcionario.id)===id;
  }

  // ── Bater ponto (funcionário) ──────────────────────────────────────────────
  r.post('/bater', async (req, res) => {
    const { funcionario_id, tipo } = req.body;
    const allowed = ['entrada','saida_intervalo','retorno_intervalo','saida'];
    if (!funcionario_id || !allowed.includes(tipo)) {
      return res.status(400).json({ ok:false, erro:'Parâmetros inválidos' });
    }

    const agora     = new Date();
    const dataRef   = dataSaoPaulo(agora);
    const usuario   = req.user?.nome    || 'Sistema';
    const login     = req.user?.email   || req.user?.nome || 'desconhecido';
    const perfil    = req.user?.perfil  || '—';
    const ip        = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '—';
    const userAgent = req.headers['user-agent'] || '—';

    try {
      if (!(await podeRegistrarPara(req, funcionario_id))) {
        return res.status(403).json({ ok:false, erro:'Você só pode registrar o próprio ponto' });
      }

      const ausencia = await ausenciaAtiva(funcionario_id,dataRef);
      if (ausencia) {
        return res.status(409).json({
          ok:false, afastamento_ativo:true, tipo_afastamento:ausencia.tipo,
          erro:'Há um período de '+ausencia.tipo+' ativo para esta data. O ponto não precisa ser registrado enquanto durar esse período.'
        });
      }

      let motivoEntrada=null;
      if(tipo==='entrada'){
        const dia=await escalaDia(funcionario_id,req.user.lojaId,dataRef);
        const {rows:[base]}=dia?{rows:[]} : await pool.query(`
          SELECT COALESCE(jd.folga,false) AS folga,
                 COALESCE(jd.horario_entrada,f.horario_entrada) AS horario_entrada
          FROM funcionarios f LEFT JOIN ponto_jornada_dia jd
            ON jd.funcionario_id=f.id AND jd.loja_id=f.loja_id AND jd.dia_semana=EXTRACT(DOW FROM $2::date)
          WHERE f.id=$1 AND f.loja_id=$3
        `,[funcionario_id,dataRef,req.user.lojaId]);
        const previsto=dia||base;
        const horario=String(previsto?.horario_entrada||'').slice(0,5);
        if(!previsto?.folga && /^\d{2}:\d{2}$/.test(horario)){
          const faltam=Math.ceil((timestampSaoPaulo(dataRef+'T'+horario)-agora)/60000);
          if(faltam>15){
            motivoEntrada=String(req.body.motivo_entrada_antecipada||'').trim().slice(0,500);
            if(req.body.confirmar_entrada_antecipada!==true || !motivoEntrada){
              return res.status(409).json({ok:false,confirmacao_necessaria:true,tipo:'entrada_antecipada',
                aviso:`Sua jornada começa às ${horario}. Faltam ${faltam} min. Aguarde o horário previsto. Se já começou a trabalhar, confirme o horário real e informe o motivo para análise.`});
            }
          }
        }
      }

      if (tipo === 'saida') {
        const { rows:[atual] } = await pool.query(`
          SELECT p.*,
                 COALESCE(jd.intervalo_min,f.intervalo_min,60) AS intervalo_min,
                 COALESCE(jd.horario_entrada,f.horario_entrada) AS horario_entrada,
                 COALESCE(jd.horario_saida,f.horario_saida) AS horario_saida,
                 CASE
                   WHEN jd.id IS NOT NULL THEN CASE WHEN COALESCE(jd.folga,false) THEN 0 ELSE COALESCE(jd.jornada_horas,f.jornada_horas,8) END
                   WHEN f.horario_entrada IS NOT NULL AND f.horario_saida IS NOT NULL THEN
                     GREATEST(0,EXTRACT(EPOCH FROM (f.horario_saida-f.horario_entrada))/3600.0-COALESCE(f.intervalo_min,60)/60.0)
                   ELSE COALESCE(f.jornada_horas,8)
                 END AS jornada_horas
          FROM ponto_registros p
          JOIN funcionarios f ON f.id=p.funcionario_id
          LEFT JOIN ponto_jornada_dia jd
            ON jd.funcionario_id=p.funcionario_id
           AND jd.dia_semana=EXTRACT(DOW FROM p.data_ref)::int
           AND jd.loja_id=p.loja_id
          WHERE p.funcionario_id=$1 AND p.data_ref=$2 LIMIT 1
        `,[funcionario_id,dataRef]);
        if(atual)aplicarDia(atual,await escalaDia(funcionario_id,req.user.lojaId,dataRef));
        const exigeIntervalo=Number(atual?.intervalo_min||0)>0;
        const semMarcacao=exigeIntervalo && !atual?.saida_intervalo && !atual?.retorno_intervalo;
        if (semMarcacao) {
          if (req.body.confirmar_almoco_corrido !== true) {
            return res.status(409).json({
              ok:false,confirmacao_necessaria:true,tipo:'intervalo_nao_registrado',
              aviso:'Não há registro de saída e retorno do almoço hoje. Confirme se você trabalhou no horário de almoço ou corrija o ponto se esqueceu de registrar o intervalo.'
            });
          }
          if (!String(req.body.justificativa_almoco_corrido||'').trim()) {
            return res.status(400).json({ok:false,erro:'Informe a justificativa do almoço corrido antes de registrar a saída.'});
          }
        }

        if (atual?.entrada) {
          const horasProjetadas=calcHoras(atual.entrada,agora,atual.saida_intervalo,atual.retorno_intervalo,atual.intervalo_min);
          const extraProjetada=calcularExtraMinutos(horasProjetadas,atual.jornada_horas,false,atual.entrada,agora,atual.horario_entrada,atual.horario_saida);
          if (extraProjetada>0 && !String(req.body.justificativa_hora_extra||'').trim()) {
            return res.status(409).json({
              ok:false,confirmacao_necessaria:true,tipo:'hora_extra_saida',
              extra_minutos:extraProjetada,
              aviso:'Esta saída gera '+extraProjetada+' minuto(s) de hora extra. Informe o motivo para enviar à aprovação.'
            });
          }
        }
      }

      if (tipo === 'retorno_intervalo') {
        const { rows:[atual] } = await pool.query(`
          SELECT p.saida_intervalo, COALESCE(jd.intervalo_min,f.intervalo_min,60) AS intervalo_min
          FROM ponto_registros p
          JOIN funcionarios f ON f.id=p.funcionario_id
          LEFT JOIN ponto_jornada_dia jd ON jd.funcionario_id=f.id AND jd.loja_id=p.loja_id AND jd.dia_semana=EXTRACT(DOW FROM p.data_ref)
          WHERE p.funcionario_id=$1 AND p.data_ref=$2 AND p.loja_id=$3
          LIMIT 1
        `,[funcionario_id,dataRef,req.user.lojaId]);
        if(atual)aplicarDia(atual,await escalaDia(funcionario_id,req.user.lojaId,dataRef));
        if (!atual?.saida_intervalo) return res.status(409).json({ok:false,erro:"Registre a saída para o almoço antes do retorno. Se esqueceu, solicite a correção."});
        if (atual?.saida_intervalo) {
          const realizado=minutosEntreBatidas(atual.saida_intervalo,agora);
          const minimo=Number(atual.intervalo_min??60);
          if (realizado < minimo) {
            if (req.body.confirmar_intervalo_curto !== true) {
              return res.status(409).json({
                ok:false,
                confirmacao_necessaria:true,
                tipo:'intervalo_curto',
                intervalo_realizado_min:realizado,
                intervalo_minimo_min:minimo,
                minutos_faltantes:minimo-realizado,
                aviso:'Seu intervalo ainda não completou o tempo previsto. O período suprimido pode gerar pagamento adicional e ficará pendente de aprovação.'
              });
            }
            if (!String(req.body.motivo_intervalo||'').trim()) {
              return res.status(400).json({ok:false,erro:'Informe o motivo para confirmar o retorno antecipado do intervalo.'});
            }
          }
        }
      }
      // Colunas extras de auditoria por tipo
      const colPor = tipo === 'entrada' ? 'entrada_por' : tipo === 'saida' ? 'saida_por' : null;
      const colEm  = tipo === 'entrada' ? 'entrada_em'  : tipo === 'saida' ? 'saida_em'  : null;

      let extraSet = '';
      if (colPor) extraSet += `, ${colPor} = '${usuario.replace(/'/g,"''")}'`;
      if (colEm)  extraSet += `, ${colEm} = NOW()`;

      const colMotivo=tipo==='entrada'?', entrada_antecipada_motivo':'';
      if(colMotivo)extraSet+=', entrada_antecipada_motivo=$5';
      const { rows } = await pool.query(`
        INSERT INTO ponto_registros(funcionario_id, data_ref, ${tipo}, criado_por${colMotivo}${colPor?', '+colPor:''}${colEm?', '+colEm:''})
        VALUES($1, $2, $3, $4${colMotivo?', $5':''}${colPor?', $4':''}${colEm?', NOW()':''})
        ON CONFLICT(loja_id, funcionario_id, data_ref) DO UPDATE
          SET ${tipo} = $3, atualizado_em = NOW()${extraSet}
          WHERE ponto_registros.${tipo} IS NULL
        RETURNING *
      `, [funcionario_id, dataRef, agora, usuario,...(colMotivo?[motivoEntrada]:[])]);
      if(!rows.length)return res.status(409).json({ok:false,erro:"Esta batida já foi registrada. Solicite uma correção se necessário."});

      if (tipo === 'retorno_intervalo' && req.body.confirmar_intervalo_curto === true) {
        await pool.query(`
          UPDATE ponto_registros
          SET intervalo_curto_confirmado=true, intervalo_curto_motivo=$1, atualizado_em=NOW()
          WHERE id=$2
        `,[String(req.body.motivo_intervalo||'').trim()||null,rows[0].id]);
      }
      if (tipo === 'saida' && req.body.confirmar_almoco_corrido === true) {
        await pool.query(`
          UPDATE ponto_registros
          SET almoco_corrido_confirmado=true, almoco_corrido_justificativa=$1,
              justificativa=COALESCE(NULLIF(justificativa,''),$1), atualizado_em=NOW()
          WHERE id=$2
        `,[String(req.body.justificativa_almoco_corrido||'').trim(),rows[0].id]);
      }
      if (tipo === 'saida' && String(req.body.justificativa_hora_extra||'').trim()) {
        await pool.query(`
          UPDATE ponto_registros
          SET justificativa=$1, atualizado_em=NOW()
          WHERE id=$2
        `,[String(req.body.justificativa_hora_extra).trim(),rows[0].id]);
      }
      const pontoApurado = await atualizarApuracaoPonto(rows[0].id);

      // Grava log de auditoria
      await pool.query(`
        INSERT INTO ponto_auditoria(ponto_id, funcionario_id, tipo, horario_batida, usuario_login, usuario_nome, usuario_perfil, ip_address, user_agent)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      `, [rows[0].id, funcionario_id, tipo, agora, login, usuario, perfil, ip, userAgent.slice(0,200)]).catch(()=>{});

      res.json({
        ok: true,
        data: pontoApurado || rows[0],
        horario: horaSaoPaulo(agora),
        auditoria: { usuario, login, horario: agora.toISOString(), ip }
      });
    } catch(e) {
      console.error('[ponto/bater] ERRO:', e.message, '| stack:', e.stack?.slice(0,200));
      res.status(500).json({ ok:false, erro: e.message });
    }
  });

  // ── Bootstrap: força criação das tabelas (admin) ────────────────────────
  r.post('/init', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false });
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ponto_registros (
          id                SERIAL PRIMARY KEY,
          funcionario_id    INTEGER NOT NULL REFERENCES funcionarios(id),
          data_ref          DATE NOT NULL DEFAULT CURRENT_DATE,
          entrada           TIMESTAMPTZ,
          saida_intervalo   TIMESTAMPTZ,
          retorno_intervalo TIMESTAMPTZ,
          saida             TIMESTAMPTZ,
          entrada_manual    BOOLEAN DEFAULT FALSE,
          saida_manual      BOOLEAN DEFAULT FALSE,
          entrada_por       TEXT,
          saida_por         TEXT,
          entrada_em        TIMESTAMPTZ,
          saida_em          TIMESTAMPTZ,
          justificativa     TEXT,
          observacao        TEXT,
          status            TEXT DEFAULT 'ok',
          criado_por        TEXT,
          atualizado_em     TIMESTAMPTZ DEFAULT NOW(),
          loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
        )`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_ponto_loja_func_data ON ponto_registros(loja_id, funcionario_id, data_ref)`).catch(()=>{});
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ponto_auditoria (
          id              SERIAL PRIMARY KEY,
          ponto_id        INTEGER REFERENCES ponto_registros(id),
          funcionario_id  INTEGER,
          tipo            TEXT NOT NULL,
          horario_batida  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          usuario_login   TEXT,
          usuario_nome    TEXT,
          usuario_perfil  TEXT,
          ip_address      TEXT,
          user_agent      TEXT,
          manual          BOOLEAN DEFAULT FALSE,
          obs             TEXT,
          loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
        )`);
      res.json({ ok:true, msg:'Tabelas criadas com sucesso' });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Bater ponto retroativo (esquecimento) ─────────────────────────────────
  r.post('/bater-retroativo', async (req, res) => {
    const { funcionario_id, tipo, horario_informado, data_ref, justificativa } = req.body;
    const allowed = ['entrada','saida_intervalo','retorno_intervalo','saida'];
    if (!funcionario_id || !allowed.includes(tipo) || !horario_informado) {
      return res.status(400).json({ ok:false, erro:'Parâmetros inválidos' });
    }
    const agora     = new Date(); // momento real do registro
    const dataRef   = data_ref || dataSaoPaulo(agora);
    const usuario   = req.user?.nome   || 'Sistema';
    const login     = req.user?.email  || req.user?.nome || 'desconhecido';
    const perfil    = req.user?.perfil || '—';
    const ip        = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '—';
    const userAgent = req.headers['user-agent'] || '—';

    // Monta timestamp com o horário informado pelo usuário mas na data correta
    const tsInformado = timestampSaoPaulo(`${dataRef}T${horario_informado}:00`);

    try {
      if (!(await podeRegistrarPara(req, funcionario_id))) {
        return res.status(403).json({ ok:false, erro:'Você só pode registrar o próprio ponto' });
      }
      const colPor = tipo==='entrada'?'entrada_por':tipo==='saida'?'saida_por':null;
      const colEm  = tipo==='entrada'?'entrada_em' :tipo==='saida'?'saida_em' :null;
      let extraSet = '';
      if (colPor) extraSet += `, ${colPor} = '${usuario.replace(/'/g,"''")}'`;
      if (colEm)  extraSet += `, ${colEm} = NOW()`;

      const { rows } = await pool.query(`
        INSERT INTO ponto_registros(funcionario_id, data_ref, ${tipo}, criado_por, entrada_manual, saida_manual, justificativa${colPor?', '+colPor:''}${colEm?', '+colEm:''})
        VALUES($1,$2,$3,$4,true,true,$5${colPor?', $4':''}${colEm?', NOW()':''})
        ON CONFLICT(loja_id, funcionario_id, data_ref) DO UPDATE
          SET ${tipo}=$3, atualizado_em=NOW(), entrada_manual=true, saida_manual=true,
              justificativa=COALESCE($5, ponto_registros.justificativa)${extraSet}
        RETURNING *
      `, [funcionario_id, dataRef, tsInformado, usuario, justificativa||null]);

      // Log de auditoria — diferencia retroativo com flag manual=true e obs detalhada
      await pool.query(`
        INSERT INTO ponto_auditoria(ponto_id, funcionario_id, tipo, horario_batida, usuario_login, usuario_nome, usuario_perfil, ip_address, user_agent, manual, obs)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)
      `, [rows[0].id, funcionario_id, tipo, agora, login, usuario, perfil,
          ip, userAgent.slice(0,200),
          `REGISTRO RETROATIVO: horário informado ${horario_informado} em ${dataRef}. Motivo: ${justificativa||'não informado'}. Registrado por ${login} às ${agora.toLocaleString('pt-BR',{timeZone:FUSO_NEGOCIO})}`
      ]).catch(()=>{});

      res.json({
        ok: true,
        data: rows[0],
        horario_informado,
        horario_registro: horaSaoPaulo(agora),
        auditoria: { usuario, login, horario_registro: agora.toISOString(), horario_informado, ip }
      });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Status do dia (para o funcionário ver se já bateu) ────────────────────
  r.get('/hoje/:funcionario_id', async (req, res) => {
    const dataRef = dataSaoPaulo();
    try {
      if (!(await podeRegistrarPara(req, req.params.funcionario_id))) {
        return res.status(403).json({ ok:false, erro:'Você só pode consultar o próprio ponto' });
      }
      const { rows } = await pool.query(
        `SELECT p.*, f.horario_entrada, f.horario_saida, f.jornada_horas, f.tolerancia_min, f.intervalo_min
         FROM ponto_registros p
         JOIN funcionarios f ON f.id=p.funcionario_id AND COALESCE(f.freelancer,false)=false
         WHERE p.funcionario_id=$1 AND p.data_ref=$2`,
        [req.params.funcionario_id, dataRef]
      );
      if(rows[0]) aplicarDia(rows[0],await escalaDia(req.params.funcionario_id,req.user.lojaId,dataRef));
      res.json({ ok:true, data: rows[0] || null, data_ref: dataRef });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Log de auditoria (admin/gestor) ──────────────────────────────────────
  r.get('/auditoria', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const { funcionario_id, data_ini, data_fim, limite=100 } = req.query;
    try {
      const { rows } = await pool.query(`
        SELECT a.*, f.nome AS func_nome
        FROM ponto_auditoria a
        JOIN funcionarios f ON f.id=a.funcionario_id AND COALESCE(f.freelancer,false)=false
        WHERE ($1::int IS NULL OR a.funcionario_id=$1)
          AND ($2::date IS NULL OR (a.horario_batida AT TIME ZONE 'America/Sao_Paulo')::date >= $2::date)
          AND ($3::date IS NULL OR (a.horario_batida AT TIME ZONE 'America/Sao_Paulo')::date <= $3::date)
        ORDER BY a.horario_batida DESC
        LIMIT $4
      `, [funcionario_id||null, data_ini||null, data_fim||null, parseInt(limite)]);
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Listar registros (admin/gestor) ───────────────────────────────────────
  r.get('/registros', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const { funcionario_id, mes, ano } = req.query;
    try {
      await recalcularPendenciasRecentes(req.user.lojaId);
      let where = `WHERE 1=1`;
      const params = [];
      if (funcionario_id) { params.push(funcionario_id); where += ` AND p.funcionario_id=$${params.length}`; }
      if (mes && ano) {
        params.push(mes); params.push(ano);
        where += ` AND EXTRACT(MONTH FROM p.data_ref)=$${params.length-1} AND EXTRACT(YEAR FROM p.data_ref)=$${params.length}`;
      } else if (ano) {
        params.push(ano); where += ` AND EXTRACT(YEAR FROM p.data_ref)=$${params.length}`;
      }
      const { rows } = await pool.query(`
        SELECT p.*,
          f.nome AS func_nome, f.cargo,
          COALESCE(jd.horario_entrada,f.horario_entrada) AS horario_entrada,
          COALESCE(jd.horario_saida,f.horario_saida) AS horario_saida,
          CASE
            WHEN jd.id IS NOT NULL THEN CASE WHEN COALESCE(jd.folga,false) THEN 0 ELSE COALESCE(jd.jornada_horas,f.jornada_horas,8) END
            WHEN f.horario_entrada IS NOT NULL AND f.horario_saida IS NOT NULL THEN
              GREATEST(0,EXTRACT(EPOCH FROM (f.horario_saida-f.horario_entrada))/3600.0-COALESCE(f.intervalo_min,60)/60.0)
            ELSE COALESCE(f.jornada_horas,8)
          END AS jornada_horas,
          f.tolerancia_min,
          COALESCE(jd.intervalo_min,f.intervalo_min,60) AS intervalo_min,
          COALESCE(jd.folga,false) AS folga_jornada_dia
        FROM ponto_registros p
        JOIN funcionarios f ON f.id=p.funcionario_id AND COALESCE(f.freelancer,false)=false
        LEFT JOIN ponto_jornada_dia jd
          ON jd.funcionario_id=p.funcionario_id
         AND jd.dia_semana=EXTRACT(DOW FROM p.data_ref)::int
         AND jd.loja_id=p.loja_id
        ${where} ORDER BY p.data_ref DESC, f.nome ASC
      `, params);
      const vs=await carregarEscalas(pool,req.user.lojaId);
      rows.forEach(p=>aplicarDia(p,resolverEscala(vs,p.funcionario_id,req.user.lojaId,p.data_ref)));
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Ajuste manual (admin) ─────────────────────────────────────────────────
  r.put('/registros/:id', async (req, res) => {
    if (!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ ok:false, erro:'Acesso restrito à gestão' });
    const { entrada, saida_intervalo, retorno_intervalo, saida, justificativa, status } = req.body;
    try {
      const { rows } = await pool.query(`
        UPDATE ponto_registros SET
          entrada=$1, saida_intervalo=$2, retorno_intervalo=$3, saida=$4,
          justificativa=$5, status=$6, entrada_manual=true, saida_manual=true,
          atualizado_em=NOW()
        WHERE id=$7 RETURNING *
      `, [timestampSaoPaulo(entrada), timestampSaoPaulo(saida_intervalo), timestampSaoPaulo(retorno_intervalo), timestampSaoPaulo(saida),
          justificativa||null, status||'ajustado', req.params.id]);
      const apurado=rows[0] ? await atualizarApuracaoPonto(rows[0].id) : null;
      res.json({ ok:true, data:apurado||rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // Edição seletiva: somente as batidas explicitamente escolhidas são modificadas.
  r.patch('/registros/:id/batidas', async (req,res)=>{
    if(req.user?.perfil!=='admin')return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    const id=Number(req.params.id), loja=req.user.lojaId;
    const campos=['entrada','saida_intervalo','retorno_intervalo','saida'];
    const b=req.body||{}, alteracoes=b.alteracoes, originais=b.originais;
    const motivo=String(b.justificativa||'').trim().slice(0,1000);
    if(!Number.isSafeInteger(id)||id<=0||!alteracoes||typeof alteracoes!=='object'||Array.isArray(alteracoes)||!originais||!motivo)
      return res.status(400).json({ok:false,erro:'Selecione as batidas e informe a justificativa.'});
    const chaves=Object.keys(alteracoes);
    if(!chaves.length||chaves.some(k=>!campos.includes(k)||!Object.hasOwn(originais,k)))return res.status(400).json({ok:false,erro:'Batidas inválidas.'});
    try{
      const {rows:[p]}=await pool.query('SELECT *,data_ref::text AS dia FROM ponto_registros WHERE id=$1 AND loja_id=$2',[id,loja]);
      if(!p)return res.status(404).json({ok:false,erro:'Registro não encontrado.'});
      const novo={};
      for(const k of chaves){
        if((p[k]?new Date(p[k]).toISOString():null)!==(originais[k]?new Date(originais[k]).toISOString():null))
          return res.status(409).json({ok:false,erro:'Uma batida mudou desde a consulta. Abra o ajuste novamente.'});
        const v=alteracoes[k];
        if(v!==null&&(typeof v!=='string'||!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v)))return res.status(400).json({ok:false,erro:'Horário inválido.'});
        novo[k]=v===null?null:timestampSaoPaulo(p.dia+'T'+v+':00');
      }
      const efetivo={...p,...novo};
      const ordem=campos.filter(k=>efetivo[k]);
      if(ordem.some((k,i)=>i>0&&new Date(efetivo[k])<new Date(efetivo[ordem[i-1]])))return res.status(400).json({ok:false,erro:'A sequência das batidas está incoerente. Confira os horários.'});
      const vals=[id,loja],sets=[],cond=[];
      for(const k of chaves){
        vals.push(novo[k]);sets.push(k+'=$'+vals.length);
        vals.push(p[k]);cond.push(k+' IS NOT DISTINCT FROM $'+vals.length+'::timestamptz');
      }
      if(chaves.includes('entrada'))sets.push('entrada_manual=true');
      if(chaves.includes('saida'))sets.push('saida_manual=true');
      // Preserva justificativa original do funcionário e registra motivo administrativo na auditoria.
      const {rows:[atual]}=await pool.query("UPDATE ponto_registros SET "+sets.join(',')+",status='ajustado',atualizado_em=NOW() WHERE id=$1 AND loja_id=$2 AND "+cond.join(' AND ')+" RETURNING *",vals);
      if(!atual)return res.status(409).json({ok:false,erro:'Registro alterado durante a consulta. Tente novamente.'});
      for(const k of chaves){
        await pool.query(`INSERT INTO ponto_auditoria(ponto_id,funcionario_id,tipo,horario_batida,usuario_login,usuario_nome,usuario_perfil,manual,obs,loja_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,true,$8,$9)`,[id,p.funcionario_id,k,novo[k]||new Date(),req.user.email,req.user.nome,req.user.perfil,JSON.stringify({acao:'ajuste seletivo',anterior:p[k],novo:novo[k],motivo}),loja]);
      }
      const apurado=await atualizarApuracaoPonto(id);
      res.json({ok:true,data:apurado||atual});
    }catch(e){console.error('[ponto/ajuste-seletivo]',e.message);res.status(500).json({ok:false,erro:'Não foi possível concluir o ajuste. Confira o registro antes de repetir.'});}
  });

  // ── Criar registro manual (falta justificada, folga etc.) ─────────────────
  r.post('/registros', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const { funcionario_id, data_ref, entrada, saida_intervalo, retorno_intervalo, saida, justificativa, status } = req.body;
    try {
      const { rows } = await pool.query(`
        INSERT INTO ponto_registros(funcionario_id, data_ref, entrada, saida_intervalo, retorno_intervalo, saida, justificativa, status, entrada_manual, saida_manual, criado_por)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,true,$9)
        ON CONFLICT(loja_id, funcionario_id, data_ref) DO UPDATE
          SET entrada=$3, saida_intervalo=$4, retorno_intervalo=$5, saida=$6,
              justificativa=$7, status=$8, entrada_manual=true, saida_manual=true, atualizado_em=NOW()
        RETURNING *
      `, [funcionario_id, data_ref, timestampSaoPaulo(entrada), timestampSaoPaulo(saida_intervalo), timestampSaoPaulo(retorno_intervalo),
          timestampSaoPaulo(saida), justificativa||null, status||'ajustado', req.user?.nome]);
      const apurado=rows[0] ? await atualizarApuracaoPonto(rows[0].id) : null;
      res.json({ ok:true, data:apurado||rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Resumo mensal por funcionário (para relatório) ────────────────────────
  r.get('/resumo-mensal', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Acesso restrito ao administrador' });
    const mesNum=Number(req.query.mes), anoNum=Number(req.query.ano);
    if (!Number.isInteger(mesNum) || mesNum<1 || mesNum>12 || !Number.isInteger(anoNum) || anoNum<2000 || anoNum>2100)
      return res.status(400).json({ ok:false, erro:'mes e ano inválidos' });
    const inicioMes=`${anoNum}-${String(mesNum).padStart(2,'0')}-01`;
    const proximo=new Date(anoNum,mesNum,1,12);
    const inicioProximoMes=`${proximo.getFullYear()}-${String(proximo.getMonth()+1).padStart(2,'0')}-01`;
    try {
      const { rows } = await pool.query(`
        SELECT
          f.id, f.nome, f.cargo, f.horario_entrada, f.horario_saida,
          f.jornada_horas, f.tolerancia_min, f.intervalo_min,
          ARRAY[]::TEXT[] AS dias_folga,
          COALESCE((
            SELECT JSON_AGG(JSON_BUILD_OBJECT(
              'dia_semana',jd.dia_semana,'folga',jd.folga,
              'horario_entrada',jd.horario_entrada,'horario_saida',jd.horario_saida,
              'jornada_horas',jd.jornada_horas,'intervalo_min',jd.intervalo_min
            ) ORDER BY jd.dia_semana)
            FROM ponto_jornada_dia jd
            WHERE jd.funcionario_id=f.id
              AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
                   OR jd.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
          ),'[]'::json) AS jornadas_dia,
          COALESCE((
            SELECT JSON_AGG(JSON_BUILD_OBJECT(
              'id',a.id,'tipo',a.tipo,'data_inicio',a.data_inicio,'data_fim',a.data_fim,
              'motivo',a.motivo,'observacao',a.observacao
            ) ORDER BY a.data_inicio)
            FROM ponto_ausencias a
            WHERE a.funcionario_id=f.id AND a.status='ativo'
              AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
                   OR a.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
              AND a.data_inicio < $2::date
              AND a.data_fim >= $1::date
          ),'[]'::json) AS ausencias,
          COUNT(p.id) AS dias_registrados,
          COUNT(CASE WHEN p.entrada IS NOT NULL AND p.saida IS NOT NULL THEN 1 END) AS dias_completos,
          COUNT(CASE WHEN p.status='falta' OR (p.data_ref::date <= CURRENT_DATE AND p.entrada IS NULL) THEN 1 END) AS faltas,
          ARRAY_AGG(
            JSON_BUILD_OBJECT(
              'id', p.id, 'data', p.data_ref, 'entrada', p.entrada,
              'saida_intervalo', p.saida_intervalo, 'retorno_intervalo', p.retorno_intervalo,
              'saida', p.saida, 'status', p.status, 'justificativa', p.justificativa,
              'entrada_manual', p.entrada_manual, 'saida_manual', p.saida_manual,
              'data_ref', p.data_ref,
              'extra_minutos', COALESCE(p.extra_minutos,0),
              'intervalo_suprimido_min', COALESCE(p.intervalo_suprimido_min,0),
              'aprovacao_status', COALESCE(p.aprovacao_status,'nao_aplicavel'),
              'aprovacao_obs',p.aprovacao_obs,
              'troca_folga', COALESCE(p.troca_folga,false),
              'almoco_corrido_confirmado', COALESCE(p.almoco_corrido_confirmado,false),
              'almoco_corrido_justificativa', p.almoco_corrido_justificativa,
              'horas_trabalhadas', CASE WHEN p.entrada IS NOT NULL AND p.saida IS NOT NULL
                THEN EXTRACT(EPOCH FROM (p.saida - p.entrada))/3600 - COALESCE(
                  CASE WHEN p.saida_intervalo IS NOT NULL AND p.retorno_intervalo IS NOT NULL
                    THEN EXTRACT(EPOCH FROM (p.retorno_intervalo - p.saida_intervalo))/3600
                    ELSE 0 END, 0)
                ELSE 0 END
            ) ORDER BY p.data_ref
          ) FILTER (WHERE p.id IS NOT NULL) AS registros
        FROM funcionarios f
        LEFT JOIN ponto_registros p ON p.funcionario_id=f.id
          AND p.data_ref >= $1::date
          AND p.data_ref < $2::date
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR p.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        WHERE f.ativo=true AND COALESCE(f.freelancer,false)=false
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR f.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        GROUP BY f.id, f.nome, f.cargo, f.horario_entrada, f.horario_saida,
                 f.jornada_horas, f.tolerancia_min, f.intervalo_min
        ORDER BY f.nome
      `, [inicioMes, inicioProximoMes]);
      const vs=await carregarEscalas(pool,req.user.lojaId);
      for(const f of rows){
        f.calendario_jornada=[];
        for(let dia=1;dia<=new Date(anoNum,mesNum,0).getDate();dia++){
          const data=`${anoNum}-${String(mesNum).padStart(2,'0')}-${String(dia).padStart(2,'0')}`;
          const d=resolverEscala(vs,f.id,req.user.lojaId,data);
          if(d)f.calendario_jornada.push({...d,data});
        }
      }
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Férias e afastamentos ─────────────────────────────────────────────────
  r.get('/ausencias', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    const funcionarioId=req.query.funcionario_id?Number(req.query.funcionario_id):null;
    try{
      const {rows}=await pool.query(`
        SELECT a.*,f.nome AS funcionario_nome
        FROM ponto_ausencias a JOIN funcionarios f ON f.id=a.funcionario_id AND f.loja_id=a.loja_id
        WHERE ($2='todos' OR a.status='ativo') AND a.loja_id=$3
          AND ($1::int IS NULL OR a.funcionario_id=$1)
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR a.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        ORDER BY a.data_inicio DESC,a.id DESC
        LIMIT 300
      `,[funcionarioId,req.query.status==='todos'?'todos':'ativo',req.user.lojaId]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/ausencias', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    const {funcionario_id,tipo,data_inicio,data_fim,motivo,observacao}=req.body;
    const tipos=['ferias','afastamento','licenca','atestado','outro'];
    if(!funcionario_id||!tipos.includes(tipo)||!data_inicio||!data_fim) return res.status(400).json({ok:false,erro:'Funcionário, tipo e período são obrigatórios'});
    try{
      validarPeriodo(req.body);
      const {rows:func}=await pool.query('SELECT id FROM funcionarios WHERE id=$1 AND loja_id=$2',[Number(funcionario_id),req.user.lojaId]);
      if(!func.length)return res.status(404).json({ok:false,erro:'Funcionário não encontrado nesta loja'});
      const {rows}=await pool.query(`
        INSERT INTO ponto_ausencias(funcionario_id,tipo,data_inicio,data_fim,motivo,observacao,criado_por,loja_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)
        RETURNING *
      `,[Number(funcionario_id),tipo,data_inicio,data_fim,String(motivo||'').trim()||null,String(observacao||'').trim()||null,req.user?.id||null,req.user.lojaId]);
      res.json({ok:true,data:rows[0]});
    }catch(e){res.status(e.code?500:400).json({ok:false,erro:e.code?'Não foi possível registrar o período':e.message});}
  });

  r.put('/ausencias/:id',async(req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil))return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    try{res.json({ok:true,data:await editarAusencia(pool,req.user,Number(req.params.id),req.body)});}
    catch(e){res.status(e.status||(e.code?500:400)).json({ok:false,erro:e.code?'Não foi possível salvar o período':e.message});}
  });

  r.post('/ausencias/:id/cancelar', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    try{
      if(!Number.isInteger(req.body.versao)||req.body.versao<0)return res.status(400).json({ok:false,erro:'Recarregue o período antes de cancelar'});
      const {rows}=await pool.query(`
        UPDATE ponto_ausencias AS a SET status='cancelado',cancelado_por=$1,cancelado_em=NOW(),versao=versao+1,
          historico_edicoes=historico_edicoes||jsonb_build_array(jsonb_build_object('acao','CANCELAR','antes',to_jsonb(a)-'historico_edicoes','usuario_id',$1,'em',NOW()))
        WHERE id=$2 AND status='ativo' AND loja_id=$3 AND versao=$4
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        RETURNING *
      `,[req.user?.id||null,Number(req.params.id),req.user.lojaId,req.body.versao]);
      if(!rows.length) return res.status(409).json({ok:false,erro:'O período mudou ou não está disponível nesta loja. Recarregue antes de cancelar.'});
      res.json({ok:true,data:rows[0]});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── Aprovação de horas extras / intervalo suprimido ───────────────────────
  r.get('/pendentes-aprovacao/count', async (req,res)=>{
    if(req.user?.perfil!=='admin') return res.json({ok:true,total:0});
    try{
      await recalcularPendenciasRecentes(req.user.lojaId);
      const {rows:[x]}=await pool.query(`
        SELECT COUNT(*)::int AS total FROM ponto_registros p
        WHERE p.aprovacao_status='pendente'
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR p.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
      `);
      res.json({ok:true,total:Number(x?.total||0)});
    }catch(e){res.json({ok:false,total:0,erro:e.message});}
  });

  r.get('/aprovacoes', async (req,res)=>{
    if(req.user?.perfil!=='admin') return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    try{
      await recalcularPendenciasRecentes(req.user.lojaId);
      const status=req.query.status||'pendente';
      const {rows}=await pool.query(`
        SELECT p.id,p.funcionario_id,p.data_ref,p.entrada,p.saida_intervalo,p.retorno_intervalo,p.saida,
               p.extra_minutos,p.intervalo_suprimido_min,p.aprovacao_status,p.aprovacao_obs,
               p.justificativa,p.observacao,p.entrada_manual,p.saida_manual,
               p.troca_folga,p.troca_folga_data,p.troca_folga_obs,p.intervalo_curto_motivo,p.entrada_antecipada_motivo,
               p.almoco_corrido_confirmado,p.almoco_corrido_justificativa,
               f.nome AS funcionario_nome,f.cargo,
               COALESCE(jd.horario_entrada,f.horario_entrada) AS horario_entrada_previsto,
               COALESCE(jd.horario_saida,f.horario_saida) AS horario_saida_previsto,
               COALESCE(jd.intervalo_min,f.intervalo_min,60) AS intervalo_previsto_min,
               CASE
                 WHEN jd.id IS NOT NULL THEN CASE WHEN COALESCE(jd.folga,false) THEN 0 ELSE COALESCE(jd.jornada_horas,f.jornada_horas,8) END
                 WHEN f.horario_entrada IS NOT NULL AND f.horario_saida IS NOT NULL THEN
                   GREATEST(0,EXTRACT(EPOCH FROM (f.horario_saida-f.horario_entrada))/3600.0-COALESCE(f.intervalo_min,60)/60.0)
                 ELSE COALESCE(f.jornada_horas,8)
               END AS jornada_prevista_horas
        FROM ponto_registros p
        JOIN funcionarios f ON f.id=p.funcionario_id
        LEFT JOIN ponto_jornada_dia jd
          ON jd.funcionario_id=p.funcionario_id
         AND jd.dia_semana=EXTRACT(DOW FROM p.data_ref)::int
         AND jd.loja_id=p.loja_id
        WHERE ($1='todos' OR p.aprovacao_status=$1)
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR p.loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        ORDER BY p.data_ref DESC,f.nome
        LIMIT 300
      `,[status]);
      const vs=await carregarEscalas(pool,req.user.lojaId);
      rows.forEach(p=>{if(p.saida_intervalo&&p.retorno_intervalo)p.almoco_corrido_confirmado=false;const d=resolverEscala(vs,p.funcionario_id,req.user.lojaId,p.data_ref);if(d)Object.assign(p,{horario_entrada_previsto:d.horario_entrada,horario_saida_previsto:d.horario_saida,jornada_prevista_horas:d.jornada_horas,intervalo_previsto_min:d.intervalo_min});});
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/aprovacoes/decidir-lote', async (req,res)=>{
    if(req.user?.perfil!=='admin') return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    const ids=[...new Set((req.body.ids||[]).map(Number).filter(Number.isInteger))];
    const decisao=req.body.decisao;
    if(!['aprovado','rejeitado'].includes(decisao))return res.status(400).json({ok:false,erro:'Decisão inválida'});
    if(decisao==='rejeitado'&&!String(req.body.observacao||'').trim())return res.status(400).json({ok:false,erro:'Informe o motivo da recusa, confirmando se houve trabalho no período.'});
    if(!ids.length) return res.status(400).json({ok:false,erro:'Selecione ao menos um lançamento'});
    const {rows}=await pool.query(`
      UPDATE ponto_registros SET aprovacao_status=$1,aprovacao_por=$2,aprovacao_em=NOW(),
        aprovacao_obs=$3,atualizado_em=NOW()
      WHERE id=ANY($4::int[]) AND aprovacao_status='pendente'
        AND loja_id=$5
      RETURNING id
    `,[decisao,req.user?.id||null,String(req.body.observacao||'').trim()||null,ids,req.user.lojaId]);
    res.json({ok:true,quantidade:rows.length,decisao});
  });

  r.post('/registros/:id/troca-folga', async (req,res)=>{
    if(req.user?.perfil!=='admin') return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    const ativa=req.body.troca_folga===true;
    const {rows}=await pool.query(`
      UPDATE ponto_registros SET troca_folga=$1,troca_folga_data=$2,troca_folga_obs=$3,
        aprovacao_status=CASE WHEN $1 THEN 'nao_aplicavel' ELSE aprovacao_status END,
        extra_minutos=CASE WHEN $1 THEN 0 ELSE extra_minutos END,atualizado_em=NOW()
      WHERE id=$4
        AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
             OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
      RETURNING *
    `,[ativa,req.body.data_compensada||null,String(req.body.observacao||'').trim()||null,req.params.id]);
    if(!rows.length) return res.status(404).json({ok:false,erro:'Registro de ponto não encontrado'});
    const apurado=ativa?rows[0]:await atualizarApuracaoPonto(rows[0].id);
    res.json({ok:true,data:apurado});
  });

  // ── Jornada do funcionário (configurar) ───────────────────────────────────
  r.put('/jornada/:id', async (req, res) => {
    if (!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ ok:false, erro:'Apenas a gestão pode alterar jornadas' });
    const { horario_entrada, horario_saida, intervalo_min, jornada_horas, tolerancia_min, dias_folga, usa_ponto } = req.body;
    try {
      await pool.query(`
        UPDATE funcionarios SET
          horario_entrada=$1, horario_saida=$2, intervalo_min=$3,
          jornada_horas=$4, tolerancia_min=$5, dias_folga=$6, usa_ponto=$7
        WHERE id=$8
      `, [horario_entrada||'08:00', horario_saida||'18:00', parseInt(intervalo_min??60),
          parseFloat(jornada_horas)||8, 10,
          dias_folga||[], usa_ponto !== false, req.params.id]);
      res.json({ ok:true });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── GET /jornada-config/:funcionario_id — dados completos para o RH ───────
  r.get('/jornada-config/:funcionario_id', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    try{
      const {rows:[func]}=await pool.query(`
        SELECT id,nome,cargo,horario_entrada,horario_saida,jornada_horas,intervalo_min,
               COALESCE(dias_folga,ARRAY[]::TEXT[]) AS dias_folga,COALESCE(usa_ponto,true) AS usa_ponto
        FROM funcionarios WHERE id=$1 AND loja_id=$2 AND ativo=true AND COALESCE(freelancer,false)=false
        LIMIT 1
      `,[Number(req.params.funcionario_id),req.user.lojaId]);
      if(!func) return res.status(404).json({ok:false,erro:'Funcionário não encontrado'});
      const {rows:dias}=await pool.query(`
        SELECT * FROM ponto_jornada_dia
        WHERE funcionario_id=$1
          AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
               OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
        ORDER BY dia_semana
      `,[func.id]);
      const versoes=await carregarEscalas(pool,req.user.lojaId);
      const data=String(req.query.data||dataSaoPaulo());
      const v=versoes.filter(v=>Number(v.funcionario_id)===func.id&&iso(v.vigencia_inicio)<=data)[0];
      const {rows:legado}=await pool.query('SELECT * FROM rh_escalas WHERE funcionario_id=$1 AND loja_id=$2',[func.id,req.user.lojaId]);
      res.json({ok:true,data:{funcionario:func,dias:v?.dias||dias,versao:v||null,rodizio_legado:legado[0]||null,historico:versoes.filter(v=>Number(v.funcionario_id)===func.id).map(v=>({id:v.id,vigencia_inicio:iso(v.vigencia_inicio),criado_em:v.criado_em}))}});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  async function calendarioComAusencias(funcId,lojaId,dias){
    const {rows}=await pool.query(`SELECT tipo,data_inicio,data_fim FROM ponto_ausencias
      WHERE funcionario_id=$1 AND loja_id=$2 AND status='ativo' AND data_inicio<=$4 AND data_fim>=$3`,
      [funcId,lojaId,dias[0].data,dias.at(-1).data]);
    return dias.map(d=>{
      const a=rows.find(a=>d.data>=iso(a.data_inicio)&&d.data<=iso(a.data_fim));
      return a?{...d,ausencia:a.tipo,jornada_horas:0}:d;
    });
  }
  r.post('/escalas/previa', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil))return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    try {
      const id=Number(req.body.funcionario_id),loja=req.user.lojaId;
      const cfg=validarEscala(req.body,dataSaoPaulo());
      const {rows}=await pool.query('SELECT id FROM funcionarios WHERE id=$1 AND loja_id=$2 AND ativo=true AND COALESCE(freelancer,false)=false',[id,loja]);
      if(!rows.length)return res.status(404).json({ok:false,erro:'Funcionário não encontrado'});
      const versoes=await carregarEscalas(pool,loja);
      const dias=await calendarioComAusencias(id,loja,calendarioEscala([{...cfg,id:0,funcionario_id:id,loja_id:loja}],id,loja,cfg.vigencia_inicio,42));
      const semanas=[];
      for(const d of dias){
        if(!semanas.length||new Date(d.data+'T12:00:00Z').getUTCDay()===1)semanas.push([]);
        semanas.at(-1).push(d);
      }
      res.json({ok:true,dias,alertas:alertasEntreDias(dias,cfg.configuracao),semanas:semanas.map(ds=>({inicio:ds[0].data,fim:ds.at(-1).data,...resumirSemana(ds,cfg.configuracao)})),
        substitui:versoes.some(v=>Number(v.funcionario_id)===id&&iso(v.vigencia_inicio)===cfg.vigencia_inicio),
        proximas_vigencias:versoes.filter(v=>Number(v.funcionario_id)===id&&iso(v.vigencia_inicio)>cfg.vigencia_inicio).map(v=>iso(v.vigencia_inicio))});
    } catch(e){res.status(e.code?500:400).json({ok:false,erro:e.code?'Não foi possível gerar a prévia':e.message});}
  });
  r.get('/horarios-especiais',async(req,res)=>{
    if(req.user?.perfil!=='admin')return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    try{
      const {rows}=await pool.query(`SELECT e.*,f.nome AS funcionario_nome,u.nome AS usuario_nome
      FROM ponto_horarios_especiais e LEFT JOIN funcionarios f ON f.id=e.funcionario_id AND f.loja_id=e.loja_id
      LEFT JOIN usuarios u ON u.id=e.usuario_id WHERE e.loja_id=$1 ORDER BY e.data DESC,e.id DESC`,[req.user.lojaId]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:'Não foi possível consultar o calendário especial.'});}
  });
  r.post('/horarios-especiais',async(req,res)=>{
    if(req.user?.perfil!=='admin')return res.status(403).json({ok:false,erro:'Acesso restrito ao administrador'});
    const b=req.body||{},loja=req.user.lojaId,data=String(b.data||''),tipo=b.tipo,motivo=String(b.motivo||'').trim().slice(0,300);
    const dt=new Date(data+'T12:00:00Z'),func=b.funcionario_id==null||b.funcionario_id===''?null:Number(b.funcionario_id);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(data)||!Number.isFinite(+dt)||iso(dt)!==data||!['trabalho','feriado','folga'].includes(tipo)||!motivo||func!==null&&(!Number.isSafeInteger(func)||func<=0))
      return res.status(400).json({ok:false,erro:'Confira data, tipo, funcionário e motivo.'});
    const min=v=>{if(!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v))return NaN;return Number(v.slice(0,2))*60+Number(v.slice(3,5));};
    const entrada=tipo==='trabalho'?String(b.entrada||''):null,saida=tipo==='trabalho'?String(b.saida||''):null,intervalo=tipo==='trabalho'?Number(b.intervalo):0;
    const jornada=tipo==='trabalho'?min(saida)-min(entrada)-intervalo:0;
    if(!Number.isInteger(jornada)||jornada<0||tipo==='trabalho'&&(!Number.isInteger(intervalo)||intervalo<0||jornada<=0))
      return res.status(400).json({ok:false,erro:'Confira horários e intervalo.'});
    try{
      if(func!==null){const {rows}=await pool.query('SELECT id FROM funcionarios WHERE loja_id=$1 AND id=$2',[loja,func]);if(!rows.length)return res.status(404).json({ok:false,erro:'Funcionário não encontrado nesta loja.'});}
      if(Array.isArray(b.equipe)){
        if(func!==null||!b.equipe.length||b.equipe.length>200||b.equipe.some(x=>!Number.isSafeInteger(x.id)||typeof x.trabalha!=='boolean')||new Set(b.equipe.map(x=>x.id)).size!==b.equipe.length)
          return res.status(400).json({ok:false,erro:'Seleção de equipe inválida.'});
        if(tipo!=='trabalho'&&b.equipe.some(x=>x.trabalha))return res.status(400).json({ok:false,erro:'Informe o horário para quem trabalha.'});
        const c=await pool.connect();
        try{
          await c.query('BEGIN');
          const {rows:fs}=await c.query('SELECT id FROM funcionarios WHERE loja_id=$1 AND ativo=true AND COALESCE(usa_ponto,true) AND NOT COALESCE(freelancer,false)',[loja]);
          if(fs.length!==b.equipe.length||!fs.every(f=>b.equipe.some(x=>x.id===Number(f.id))))throw Error('A equipe mudou. Atualize a lista.');
          for(const x of b.equipe){
            await c.query(`INSERT INTO ponto_horarios_especiais(loja_id,funcionario_id,data,tipo,horario_entrada,horario_saida,intervalo_min,jornada_min,motivo,usuario_id)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[loja,x.id,data,x.trabalha?'trabalho':tipo==='feriado'?'feriado':'folga',x.trabalha?entrada:null,x.trabalha?saida:null,x.trabalha?intervalo:0,x.trabalha?jornada:0,motivo,req.user.id]);
          }
          await c.query('COMMIT');return res.json({ok:true});
        }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
      }
      await pool.query(`INSERT INTO ponto_horarios_especiais(loja_id,funcionario_id,data,tipo,horario_entrada,horario_saida,intervalo_min,jornada_min,motivo,usuario_id,ativo)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[loja,func,data,tipo,entrada,saida,intervalo,jornada,motivo,req.user.id,b.ativo!==false]);
      res.json({ok:true});
    }catch(e){res.status(500).json({ok:false,erro:'Não foi possível salvar o calendário especial.'});}
  });
  r.get('/escalas/equipe', async (req,res)=>{
    if(!['admin','gestor'].includes(req.user?.perfil))return res.status(403).json({ok:false,erro:'Acesso restrito à gestão'});
    const de=String(req.query.de||''),dt=new Date(de+'T12:00:00Z'),quantidade=Number(req.query.dias||7);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(de)||!Number.isFinite(+dt)||iso(dt)!==de||!Number.isInteger(quantidade)||quantidade<1||quantidade>31)
      return res.status(400).json({ok:false,erro:'Período inválido'});
    try{
      const loja=req.user.lojaId;
      const {rows}=await pool.query('SELECT id,nome FROM funcionarios WHERE loja_id=$1 AND ativo=true AND COALESCE(freelancer,false)=false ORDER BY nome',[loja]);
      const vs=await carregarEscalas(pool,loja);
      const ate=iso(new Date(Date.parse(de)+(quantidade-1)*86400000));
      const {rows:ausencias}=await pool.query("SELECT funcionario_id,tipo,data_inicio,data_fim FROM ponto_ausencias WHERE loja_id=$1 AND status='ativo' AND data_inicio<=$3 AND data_fim>=$2",[loja,de,ate]);
      res.json({ok:true,equipe:rows.map(f=>({...f,dias:calendarioEscala(vs,f.id,loja,de,quantidade).map(d=>{
        const a=ausencias.find(a=>Number(a.funcionario_id)===Number(f.id)&&d.data>=iso(a.data_inicio)&&d.data<=iso(a.data_fim));
        return a?{...d,ausencia:a.tipo,jornada_horas:0}:d;
      })}))});
    }catch(e){res.status(500).json({ok:false,erro:'Não foi possível consultar a escala da equipe'});}
  });
  r.get('/minha-escala', async (req,res)=>{
    const mes=String(req.query.mes||dataSaoPaulo().slice(0,7));
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes))return res.status(400).json({ok:false,erro:'Mês inválido'});
    try{
      const loja=req.user.lojaId;
      const {funcionario:f}=await funcionarioDoPonto(pool,req.user);
      if(!f)return res.json({ok:true,dias:[]});
      const quantidade=new Date(Date.UTC(Number(mes.slice(0,4)),Number(mes.slice(5)),0)).getUTCDate();
      const dias=await calendarioComAusencias(f.id,loja,calendarioEscala(await carregarEscalas(pool,loja),f.id,loja,mes+'-01',quantidade));
      res.json({ok:true,dias:dias.map(({data,folga,tipo,ausencia,horario_entrada,horario_saida,intervalo_min})=>
        ({data,folga,tipo,ausencia,horario_entrada,horario_saida,intervalo_min}))});
    }catch(e){res.status(500).json({ok:false,erro:'Não foi possível consultar sua escala'});}
  });

  // ── GET /jornada-dia/:funcionario_id — jornada por dia da semana ──────────
  r.get('/jornada-dia/:funcionario_id', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM ponto_jornada_dia
         WHERE funcionario_id=$1
           AND (NULLIF(current_setting('app.loja_id',true),'') IS NULL
                OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
         ORDER BY dia_semana`,
        [req.params.funcionario_id]
      );
      res.json({ ok:true, data:rows });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── PUT /jornada-dia/:funcionario_id — salva jornada por dia (upsert) ─────
  r.put('/jornada-dia/:funcionario_id', async (req, res) => {
    if (!['admin','gestor'].includes(req.user?.perfil)) return res.status(403).json({ ok:false, erro:'Apenas a gestão pode alterar jornadas' });
    try {
      const config=validarEscala(req.body,dataSaoPaulo());
      const v=await salvarEscala(pool,Number(req.params.funcionario_id),req.user.lojaId,req.user.id,config);
      res.json({ok:true,data:{id:v.id,vigencia_inicio:iso(v.vigencia_inicio)}});
    } catch(e) { res.status(e.code?500:400).json({ ok:false, erro:e.code?'Não foi possível salvar a escala':e.message }); }
  });

  // ── GET /jornada-dia-hoje/:funcionario_id — retorna jornada do dia atual ──
  r.get('/jornada-dia-hoje/:funcionario_id', async (req, res) => {
    try {
      if(!await podeRegistrarPara(req,req.params.funcionario_id))
        return res.status(403).json({ok:false,erro:'Jornada indisponível para este usuário'});
      const escala=await escalaDia(Number(req.params.funcionario_id),req.user.lojaId,dataSaoPaulo());
      if(escala)return res.json({ok:true,data:escala});
      const diaSemana = Number(new Intl.DateTimeFormat('en-US',{timeZone:FUSO_NEGOCIO,weekday:'short'}).format(new Date())
        .replace(/Sun|Mon|Tue|Wed|Thu|Fri|Sat/,m=>({Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6}[m])));
      const { rows } = await pool.query(`
        SELECT * FROM ponto_jornada_dia
        WHERE funcionario_id=$1 AND dia_semana=$2 LIMIT 1
      `, [req.params.funcionario_id, diaSemana]);
      if (!rows.length) {
        // Sem jornada específica — retorna a jornada padrão do funcionário
        const { rows: f } = await pool.query(`SELECT * FROM funcionarios WHERE id=$1 AND COALESCE(freelancer,false)=false`, [req.params.funcionario_id]);
        if (!f.length) return res.json({ ok:true, data:null });
        return res.json({ ok:true, data:{ dia_semana:diaSemana, folga:false,
          horario_entrada: f[0].horario_entrada, horario_saida: f[0].horario_saida,
          jornada_horas: f[0].jornada_horas||8, intervalo_min: f[0].intervalo_min??60 }});
      }
      res.json({ ok:true, data:rows[0] });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  return r;
};
