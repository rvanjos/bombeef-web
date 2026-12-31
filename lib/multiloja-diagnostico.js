'use strict';
const {executarComoSistema,executarNaLoja}=require('./tenant-context');
const {TABELAS_POR_MODULO,COMPARTILHADAS}=require('./multiloja-security');
const catalogo=new Set(Object.values(TABELAS_POR_MODULO).flat());
const centrais=new Set(['produtos','boletos','dre_sessoes','faturamento_periodos','validade_items','vendas_produto','funcionarios','ponto_registros','retiradas','clientes_fiado','caixa_dinheiro_eventos','metas']);
const idSql=s=>'"'+String(s).replace(/"/g,'""')+'"';
async function leitura(pool,contexto,fn){
 return contexto(async()=>{
  const c=await pool.connect();
  try{
   await c.query('BEGIN READ ONLY');
   await c.query("SET LOCAL statement_timeout = '3000ms'");
   await c.query("SET LOCAL lock_timeout = '500ms'");
   return await fn(c);
  }finally{try{await c.query('ROLLBACK');}finally{c.release();}}
 });
}
function classificar(t){
 const problemas=[];
 if(t.compartilhada)return problemas;
 if(!t.tem_loja)problemas.push('sem_loja_id_revisar');
 else{
  if(!t.not_null)problemas.push('loja_id_nullable');
  if(!t.rls)problemas.push('rls_desativado');
  if(!t.force_rls)problemas.push('rls_nao_forcado');
  if(!t.politicas?.length)problemas.push('sem_politica');
  if(t.politicas?.filter(p=>p.permissive==='PERMISSIVE').length>1)problemas.push('politicas_permissivas_multiplas_revisar');
  if(t.politicas?.some(p=>p.qual==='true'||p.with_check==='true'))problemas.push('politica_irrestrita_revisar');
 }
 return problemas;
}
async function diagnosticar(pool){
 const meta=await leitura(pool,executarComoSistema,async c=>{
  const {rows:[role]}=await c.query('SELECT rolsuper AS superusuario, rolbypassrls AS bypass_rls FROM pg_roles WHERE rolname=current_user');
  const {rows:tabelas}=await c.query(`
 SELECT c.relname AS tabela,c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,
  (a.attnum IS NOT NULL) AS tem_loja,COALESCE(a.attnotnull,false) AS not_null,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('nome',p.policyname,'permissive',p.permissive,'qual',p.qual,'with_check',p.with_check,'cmd',p.cmd)) FROM pg_policies p WHERE p.schemaname=n.nspname AND p.tablename=c.relname),'[]'::jsonb) AS politicas,
  COALESCE((SELECT jsonb_agg(i.relname ORDER BY i.relname) FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=c.oid AND x.indisunique AND NOT x.indisprimary AND (a.attnum IS NULL OR NOT (a.attnum=ANY(x.indkey::smallint[])))),'[]'::jsonb) AS unicidade_sem_loja,
  COALESCE((SELECT jsonb_agg(k.conname ORDER BY k.conname) FROM pg_constraint k JOIN pg_attribute b ON b.attrelid=k.confrelid AND b.attname='loja_id' AND NOT b.attisdropped WHERE k.conrelid=c.oid AND k.contype='f' AND (a.attnum IS NULL OR NOT (a.attnum=ANY(k.conkey) AND b.attnum=ANY(k.confkey)))),'[]'::jsonb) AS fk_sem_loja
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='loja_id' AND NOT a.attisdropped
 WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname
 `);
  const {rows:lojas}=await c.query("SELECT id,codigo FROM lojas WHERE codigo IN ('valinhos','indaiatuba') ORDER BY id");
  return {role,tabelas,lojas};
 });
 const tabelas=meta.tabelas.map(t=>{
  const item={...t,compartilhada:COMPARTILHADAS.has(t.tabela),catalogada:catalogo.has(t.tabela)};
  return {...item,problemas:classificar(item)};
 });
 const provas=[];
 // Verifica com o mesmo contexto e papel usados pelas requisições reais.
 // Nenhuma linha ou valor financeiro é devolvido: apenas booleanos.
 for(const loja of meta.lojas){
  for(const t of tabelas.filter(t=>t.tem_loja&&centrais.has(t.tabela))){
   try{
    const prova=await leitura(pool,fn=>executarNaLoja(loja.id,fn),async c=>{
     const nome='public.'+idSql(t.tabela);
     const {rows:[r]}=await c.query(`SELECT row_security_active($1::regclass) AS rls_efetiva,
       EXISTS(SELECT 1 FROM ${nome} WHERE loja_id<>$2 OR loja_id IS NULL) AS enxerga_outra_loja,
       current_setting('app.loja_id',true)=$2::text AND current_setting('app.bb_system',true)='0' AS contexto_correto`,[nome,loja.id]);
     return r;
    });
    provas.push({loja:loja.codigo,tabela:t.tabela,...prova});
   }catch(e){provas.push({loja:loja.codigo,tabela:t.tabela,erro:e.code||'falha_consulta'});}
  }
 }
 const resumo={tabelas:tabelas.length,operacionais:tabelas.filter(t=>!t.compartilhada).length,
  pendencias:tabelas.filter(t=>t.problemas.length).length,
  sem_loja:tabelas.filter(t=>!t.compartilhada&&!t.tem_loja).length,
  unicidades_revisar:tabelas.filter(t=>!t.compartilhada&&t.unicidade_sem_loja?.length).length,
  fks_revisar:tabelas.filter(t=>!t.compartilhada&&t.fk_sem_loja?.length).length,
  provas:provas.length,cruzamentos:provas.filter(p=>p.enxerga_outra_loja).length,
  rls_inefetiva:provas.filter(p=>p.rls_efetiva===false).length,erros_prova:provas.filter(p=>p.erro||p.contexto_correto!==true).length};
 return {role:meta.role,resumo,tabelas,provas,verificado_em:new Date().toISOString(),homologacao:false};
}
async function registrarDiagnostico(pool,logger=console){
 try{
  const r=await diagnosticar(pool);
  logger.log('[multi-audit-v2] resumo '+JSON.stringify({role:r.role,...r.resumo}));
  for(const t of r.tabelas.filter(t=>t.problemas.length||(!t.compartilhada&&(t.unicidade_sem_loja?.length||t.fk_sem_loja?.length))))logger.log('[multi-audit-v2] tabela '+JSON.stringify({tabela:t.tabela,problemas:t.problemas,unicidade:t.unicidade_sem_loja,fk:t.fk_sem_loja}));
  for(const p of r.provas)logger.log('[multi-audit-v2] prova '+JSON.stringify(p));
  return r;
 }catch(e){logger.warn('[multi-audit-v2] falha '+(e.code||'diagnostico_indisponivel'));return null;}
}
module.exports={diagnosticar,registrarDiagnostico,classificar};
