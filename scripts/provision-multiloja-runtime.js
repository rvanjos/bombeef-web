'use strict';
// Preparação de homologação em banco separado. Nenhuma conexão DATABASE_URL implícita.
const {Client}=require('pg');
const {COMPARTILHADAS}=require('../lib/multiloja-security');
const {ROLE,prepararRole,protegerTabela}=require('../lib/multiloja-runtime');
(async()=>{
 if(process.env.BB_MULTILOJA_HOMOLOGACAO!=='1'||!process.env.BB_TEST_DATABASE_URL)throw Error('Homologação explícita obrigatória');
 const url=new URL(process.env.BB_TEST_DATABASE_URL);
 if(url.pathname!=='/bb_multiloja_homologacao')throw Error('Banco exclusivo de homologação obrigatório');
 const c=new Client({connectionString:url.href});await c.connect();
 try{
  const {rows:[db]}=await c.query('SELECT current_database() AS nome');
  if(db.nome!=='bb_multiloja_homologacao')throw Error('Banco incorreto');
  await c.query('BEGIN');
  await c.query("SET LOCAL lock_timeout='2s'");
  await c.query("SET LOCAL statement_timeout='15s'");
  const {rows}=await c.query("SELECT tablename AS tabela FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const operacionais=rows.filter(t=>!COMPARTILHADAS.has(t.tabela));
  if(!operacionais.length)throw Error('Importe o esquema para homologação antes de preparar o papel');
  await prepararRole(c);
  for(const t of operacionais)await protegerTabela(c,'public',t.tabela);
  if(process.argv.includes('--apply')){await c.query('COMMIT');console.log('Role '+ROLE+' preparada em '+operacionais.length+' tabelas de homologação (NOLOGIN).');}
  else{await c.query('ROLLBACK');console.log('Simulação aprovada em '+operacionais.length+' tabelas; nenhuma alteração persistida.');}
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{await c.end();}
})().catch(e=>{console.error('[multi-provision]',e.message);process.exitCode=1;});
