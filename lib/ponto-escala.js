'use strict';
const iso=v=>v instanceof Date?v.toISOString().slice(0,10):String(v||'').slice(0,10);
function validarEscala(body,hoje){
  const inicio=String(body.vigencia_inicio||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(inicio)||!Number.isFinite(Date.parse(inicio))||new Date(inicio).toISOString().slice(0,10)!==inicio||inicio<hoje)throw Error('Informe uma vigência válida, a partir de hoje. Períodos anteriores são preservados.');
  if(!Array.isArray(body.dias)||body.dias.length!==7||new Set(body.dias.map(d=>d.dia_semana)).size!==7)throw Error('Configure os sete dias da semana.');
  const min=v=>{if(!/^\d{2}:\d{2}$/.test(v))throw Error('Horário inválido');const [h,m]=v.split(':').map(Number);if(h>23||m>59)throw Error('Horário inválido');return h*60+m;};
  const validarDia=d=>{
    if(!Number.isInteger(d.dia_semana)||d.dia_semana<0||d.dia_semana>6||typeof d.folga!=='boolean')throw Error('Dia inválido');
    if(d.folga)return {dia_semana:d.dia_semana,folga:true,horario_entrada:null,horario_saida:null,jornada_horas:0,intervalo_min:0};
    const a=min(d.horario_entrada),b=min(d.horario_saida),i=Number(d.intervalo_min);
    if(!Number.isInteger(i)||i<0||b<=a||i>=b-a)throw Error('Confira saída e intervalo da jornada.');
    return {dia_semana:d.dia_semana,folga:false,horario_entrada:d.horario_entrada,horario_saida:d.horario_saida,intervalo_min:i,jornada_horas:(b-a-i)/60};
  };
  const dias=body.dias.map(validarDia);
  const ciclo=Number(body.domingo_ciclo||0),base=String(body.domingo_base||'');
  if(![0,2,3].includes(ciclo))throw Error('Rodízio inválido');
  if(ciclo){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(base)||!Number.isFinite(Date.parse(base))||new Date(base+'T12:00:00Z').getUTCDay()!==0||new Date(base).toISOString().slice(0,10)!==base)throw Error('Selecione um domingo de referência: primeiro domingo trabalhado do ciclo.');
    if(dias.find(d=>d.dia_semana===0).folga)throw Error('Informe os horários do domingo trabalhado e desmarque Folga no domingo ao usar rodízio.');
  }
  const c=body.configuracao||{};
  const regime=c.regime||'personalizada';
  if(!['6x1','5x2','personalizada'].includes(regime))throw Error('Regime inválido.');
  const folgaVariavel=c.folga_variavel??null;
  if(folgaVariavel!==null&&(!ciclo||!Number.isInteger(folgaVariavel)||folgaVariavel<1||folgaVariavel>6||dias.find(d=>d.dia_semana===folgaVariavel).folga))
    throw Error('A folga variável precisa de rodízio de domingo e de um dia diferente da folga fixa.');
  const inteiro=(v,min,max)=>v===null||v===undefined?null:Number.isInteger(v)&&v>=min&&v<=max?v:NaN;
  const meta=inteiro(c.meta_min,1,10080),limite=inteiro(c.limite_diario_min,1,1440);
  const folgas=inteiro(c.folgas_semanais??(regime==='5x2'?2:regime==='6x1'?1:null),0,7);
  const descanso=inteiro(c.descanso_min,1,1440),consecutivos=inteiro(c.max_consecutivos,1,31);
  if([meta,limite,folgas,descanso,consecutivos].some(Number.isNaN))throw Error('Confira a meta semanal, o limite diário e as folgas.');
  const lista=c.excecoes??[];
  if(!Array.isArray(lista)||lista.length>366)throw Error('Informe até 366 exceções por vigência.');
  const datas=new Set();
  const excecoes=lista.map(e=>{
    const data=e?.data,dt=new Date(data+'T12:00:00Z');
    if(typeof data!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(data)||!Number.isFinite(+dt)||iso(dt)!==data||data<inicio||datas.has(data))
      throw Error('Confira as datas das exceções: devem ser únicas e dentro da vigência.');
    datas.add(data);
    const motivo=String(e.motivo||'').trim();
    if(!motivo||motivo.length>160||!['feriado','folga','trabalho'].includes(e.tipo))throw Error('Informe o tipo e o motivo da exceção.');
    return {data,tipo:e.tipo,motivo,...validarDia({...e,dia_semana:dt.getUTCDay(),folga:e.tipo!=='trabalho'})};
  });
  const motivo=String(c.motivo||'').trim();
  if(motivo.length>160)throw Error('Descreva o motivo em até 160 caracteres.');
  return {vigencia_inicio:inicio,dias,domingo_ciclo:ciclo,domingo_base:ciclo?base:null,
    configuracao:{regime,meta_min:meta,limite_diario_min:limite,folgas_semanais:folgas,folga_variavel:folgaVariavel,descanso_min:descanso,max_consecutivos:consecutivos,excecoes,motivo}};
}
function resolverEscala(versoes,funcionarioId,lojaId,data){
  const dia=iso(data),v=versoes.filter(v=>Number(v.funcionario_id)===Number(funcionarioId)&&Number(v.loja_id)===Number(lojaId)&&iso(v.vigencia_inicio)<=dia).sort((a,b)=>iso(b.vigencia_inicio).localeCompare(iso(a.vigencia_inicio))||Number(b.id)-Number(a.id))[0];
  const especial=(versoes.horariosEspeciais||[]).find(e=>Number(e.loja_id)===Number(lojaId)&&iso(e.data)===dia&&(e.funcionario_id===null||Number(e.funcionario_id)===Number(funcionarioId))&&e.ativo);
  if(!v)return especial?diaEspecial(especial,false):null;
  const dow=new Date(dia+'T12:00:00Z').getUTCDay(),d=(v.dias||[]).find(d=>Number(d.dia_semana)===dow);
  if(!d)return null;
  const c=v.configuracao||{},ciclo=Number(v.domingo_ciclo||0);
  const domingo=Date.parse(dia)+((7-dow)%7)*86400000;
  const semanas=ciclo?Math.floor((domingo-Date.parse(iso(v.domingo_base)))/604800000):0;
  const domingoFolga=ciclo>0&&((semanas%ciclo)+ciclo)%ciclo===ciclo-1;
  const folgaBase=dow===0&&ciclo?domingoFolga:!!d.folga||(ciclo>0&&dow===c.folga_variavel&&!domingoFolga);
  const e=(c.excecoes||[]).find(e=>e.data===dia),j=e||d,folga=e?e.folga:folgaBase;
  if(especial)return {...diaEspecial(especial,folga),escala_id:v.id,vigencia_inicio:iso(v.vigencia_inicio)};
  return {...j,folga,folga_base:folgaBase,horario_entrada:folga?null:j.horario_entrada,horario_saida:folga?null:j.horario_saida,
    intervalo_min:folga?0:Number(j.intervalo_min),jornada_horas:folga?0:Number(j.jornada_horas),escala_id:v.id,vigencia_inicio:iso(v.vigencia_inicio)};
}
function diaEspecial(e,folgaBase){
  const folga=e.tipo!=='trabalho'||(folgaBase&&e.funcionario_id===null);
  return {tipo:folga?(e.tipo==='trabalho'?'folga':e.tipo):'trabalho',motivo:e.motivo,folga,folga_base:folgaBase,
    horario_entrada:folga?null:e.horario_entrada,horario_saida:folga?null:e.horario_saida,
    intervalo_min:folga?0:Number(e.intervalo_min),jornada_horas:folga?0:Number(e.jornada_min)/60};
}
function calendarioEscala(versoes,funcionarioId,lojaId,inicio,quantidade){
  return Array.from({length:quantidade},(_,i)=>{
    const data=iso(new Date(Date.parse(inicio)+i*86400000));
    return {data,...resolverEscala(versoes,funcionarioId,lojaId,data)};
  });
}
function resumirSemana(dias,c){
  const minutos=dias.reduce((s,d)=>s+Math.round((d.jornada_horas||0)*60),0);
  const folgas=dias.filter(d=>d.folga&&d.tipo!=='feriado').length+dias.filter(d=>d.tipo==='feriado'&&d.folga_base).length;
  return {minutos,folgas,feriados:dias.filter(d=>d.tipo==='feriado').length,diferenca:c.meta_min==null?null:minutos-c.meta_min,
    alertas:[...(c.folgas_semanais!=null&&dias.length===7&&folgas!==c.folgas_semanais?['O número de folgas difere do regime.']:[]),
      ...(c.meta_min!=null&&minutos>c.meta_min?['Carga planejada acima da meta semanal.']:[]),
      ...(c.limite_diario_min!=null&&dias.some(d=>Math.round((d.jornada_horas||0)*60)>c.limite_diario_min)?['Há jornada acima do limite diário planejado.']:[])]};
}
function alertasEntreDias(dias,c){
  const avisos=[];
  let ultimoFim=null,seguidos=0;
  for(const d of dias){
    if(d.folga||d.ausencia||!d.horario_entrada||!d.horario_saida){seguidos=0;continue;}
    const inicio=Date.parse(d.data+'T'+d.horario_entrada.slice(0,5)+':00Z');
    const fim=Date.parse(d.data+'T'+d.horario_saida.slice(0,5)+':00Z');
    if(ultimoFim!==null&&c.descanso_min!=null&&(inicio-ultimoFim)/60000<c.descanso_min)
      avisos.push({data:d.data,texto:'Descanso abaixo do mínimo configurado.'});
    if(++seguidos===c.max_consecutivos+1&&c.max_consecutivos!=null)
      avisos.push({data:d.data,texto:'Limite de dias consecutivos excedido.'});
    ultimoFim=fim;
  }
  return avisos;
}
async function initEscalas(pool){
  await pool.query(`CREATE TABLE IF NOT EXISTS ponto_horarios_especiais (
    id SERIAL PRIMARY KEY,loja_id INTEGER NOT NULL REFERENCES lojas(id),funcionario_id INTEGER REFERENCES funcionarios(id),
    data DATE NOT NULL,tipo TEXT NOT NULL CHECK(tipo IN ('trabalho','feriado','folga')),
    horario_entrada TIME,horario_saida TIME,intervalo_min INTEGER NOT NULL,jornada_min INTEGER NOT NULL,
    motivo TEXT NOT NULL,usuario_id INTEGER NOT NULL REFERENCES usuarios(id),ativo BOOLEAN NOT NULL DEFAULT true,
    criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_ponto_especial_loja_data ON ponto_horarios_especiais(loja_id,data,id DESC);
  ALTER TABLE ponto_horarios_especiais ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ponto_horarios_especiais FORCE ROW LEVEL SECURITY;
  DO $ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE tablename='ponto_horarios_especiais' AND policyname='ponto_especial_loja') THEN
    CREATE POLICY ponto_especial_loja ON ponto_horarios_especiais USING(current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
    WITH CHECK(current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
  END IF; END $;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS ponto_escalas_versoes (
    id SERIAL PRIMARY KEY, funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id),
    loja_id INTEGER NOT NULL REFERENCES lojas(id),vigencia_inicio DATE NOT NULL,dias JSONB NOT NULL,
    domingo_ciclo INTEGER NOT NULL DEFAULT 0 CHECK(domingo_ciclo IN(0,2,3)),domingo_base DATE,
    usuario_id INTEGER REFERENCES usuarios(id),criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query("ALTER TABLE ponto_escalas_versoes ADD COLUMN IF NOT EXISTS configuracao JSONB NOT NULL DEFAULT '{}'::jsonb");
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_ponto_escalas_vigencia ON ponto_escalas_versoes(loja_id,funcionario_id,vigencia_inicio DESC,id DESC)`);
  await pool.query('ALTER TABLE ponto_escalas_versoes ENABLE ROW LEVEL SECURITY');
  await pool.query('ALTER TABLE ponto_escalas_versoes FORCE ROW LEVEL SECURITY');
  await pool.query(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ponto_escalas_versoes' AND policyname='ponto_escalas_loja') THEN
    CREATE POLICY ponto_escalas_loja ON ponto_escalas_versoes
    USING(current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
    WITH CHECK(current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
    END IF; END $$`);
}
async function carregarEscalas(pool,lojaId){
 const vs=(await pool.query('SELECT * FROM ponto_escalas_versoes WHERE loja_id=$1 ORDER BY vigencia_inicio DESC,id DESC',[lojaId])).rows;
 vs.horariosEspeciais=(await pool.query(`SELECT DISTINCT ON (data,COALESCE(funcionario_id,0)) * FROM ponto_horarios_especiais WHERE loja_id=$1 ORDER BY data,COALESCE(funcionario_id,0),id DESC`,[lojaId])).rows.filter(e=>e.ativo).sort((a,b)=>Number(b.funcionario_id!==null)-Number(a.funcionario_id!==null));
 return vs;
}
async function salvarEscala(pool,funcionarioId,lojaId,usuarioId,config){
  const c=await pool.connect();
  try{
    await c.query('BEGIN');
    const {rows:[f]}=await c.query('SELECT * FROM funcionarios WHERE id=$1 AND loja_id=$2 AND ativo=true FOR UPDATE',[funcionarioId,lojaId]);
    if(!f)throw Error('Funcionário não encontrado nesta loja');
    const {rows:vs}=await c.query('SELECT id FROM ponto_escalas_versoes WHERE funcionario_id=$1 AND loja_id=$2 LIMIT 1',[funcionarioId,lojaId]);
    if(!vs.length){
      const {rows:ds}=await c.query('SELECT * FROM ponto_jornada_dia WHERE funcionario_id=$1 AND loja_id=$2',[funcionarioId,lojaId]);
      const minutos=t=>{const [h,m]=String(t).split(':').map(Number);return h*60+m;};
      const horas=f.horario_entrada&&f.horario_saida?Math.max(0,(minutos(f.horario_saida)-minutos(f.horario_entrada)-Number(f.intervalo_min??60))/60):Number(f.jornada_horas??8);
      const dias=Array.from({length:7},(_,dia)=>{const d=ds.find(d=>Number(d.dia_semana)===dia);return d?{...d,jornada_horas:d.folga?0:Number(d.jornada_horas??f.jornada_horas??8),intervalo_min:d.intervalo_min??f.intervalo_min??60,horario_entrada:d.horario_entrada??f.horario_entrada,horario_saida:d.horario_saida??f.horario_saida}:{dia_semana:dia,folga:false,horario_entrada:f.horario_entrada,horario_saida:f.horario_saida,jornada_horas:horas,intervalo_min:f.intervalo_min??60};});
      await c.query(`INSERT INTO ponto_escalas_versoes(funcionario_id,loja_id,vigencia_inicio,dias,usuario_id) VALUES($1,$2,'1900-01-01',$3,$4)`,[funcionarioId,lojaId,JSON.stringify(dias),usuarioId]);
    }
    const {rows:[v]}=await c.query(`INSERT INTO ponto_escalas_versoes(funcionario_id,loja_id,vigencia_inicio,dias,domingo_ciclo,domingo_base,usuario_id,configuracao) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,[funcionarioId,lojaId,config.vigencia_inicio,JSON.stringify(config.dias),config.domingo_ciclo,config.domingo_base,usuarioId,JSON.stringify(config.configuracao||{})]);
    await c.query('COMMIT');return v;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
module.exports={validarEscala,resolverEscala,initEscalas,carregarEscalas,salvarEscala,iso,calendarioEscala,resumirSemana,alertasEntreDias};
