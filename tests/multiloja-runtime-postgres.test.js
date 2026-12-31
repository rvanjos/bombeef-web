'use strict';
// Teste de integração em banco descartável, sem usar DATABASE_URL de produção.
const {Client}=require('pg');
const assert=require('node:assert/strict');
const {ROLE,prepararRole,protegerTabela}=require('../lib/multiloja-runtime');
(async()=>{
 if(!process.env.BB_TEST_DATABASE_URL)throw Error('Informe BB_TEST_DATABASE_URL de banco descartável bb_multiloja_homologacao');
 const url=new URL(process.env.BB_TEST_DATABASE_URL);
 if(url.pathname!=='/bb_multiloja_homologacao')throw Error('Banco de teste deve ser bb_multiloja_homologacao');
 const c=new Client({connectionString:url.href});await c.connect();
 let n=0;const check=(v,m)=>{assert.ok(v,m);n++;};
 try{
  const {rows:[db]}=await c.query('SELECT current_database() AS nome');
  assert.equal(db.nome,'bb_multiloja_homologacao');
  await c.query('BEGIN');
  await prepararRole(c);
  await c.query('CREATE SCHEMA bb_multiloja_prova');
  await c.query('CREATE TABLE bb_multiloja_prova.produtos (id serial PRIMARY KEY, loja_id integer NOT NULL,codigo text NOT NULL, valor numeric, UNIQUE(loja_id,codigo))');
  await c.query("INSERT INTO bb_multiloja_prova.produtos(loja_id,codigo,valor) VALUES (1,'A',10),(2,'A',20)");
  await c.query('ALTER TABLE bb_multiloja_prova.produtos ENABLE ROW LEVEL SECURITY');
  await c.query('ALTER TABLE bb_multiloja_prova.produtos FORCE ROW LEVEL SECURITY');
  // Simula uma política permissiva legada excessivamente ampla.
  await c.query('CREATE POLICY antiga ON bb_multiloja_prova.produtos USING (true) WITH CHECK (true)');
  await protegerTabela(c,'bb_multiloja_prova','produtos');
  await c.query('SET LOCAL ROLE '+ROLE);
  const set=async(id,sys='0')=>{await c.query("SELECT set_config('app.loja_id',$1,true),set_config('app.bb_system',$2,true)",[id,sys]);};
  const read=async()=> (await c.query('SELECT loja_id,valor FROM bb_multiloja_prova.produtos ORDER BY loja_id')).rows;
  const reject=async(sql)=>{await c.query('SAVEPOINT prova');let falhou=false;try{await c.query(sql);}catch(e){falhou=e.code==='42501';}finally{await c.query('ROLLBACK TO SAVEPOINT prova');await c.query('RELEASE SAVEPOINT prova');}check(falhou,'Escrita proibida deve falhar');};
  await set('1');let rows=await read();check(rows.length===1&&rows[0].loja_id===1&&Number(rows[0].valor)===10,'Valinhos só vê Valinhos');
  check((await c.query('UPDATE bb_multiloja_prova.produtos SET valor=99 WHERE loja_id=2')).rowCount===0,'UPDATE cruzado');
  check((await c.query('DELETE FROM bb_multiloja_prova.produtos WHERE loja_id=2')).rowCount===0,'DELETE cruzado');
  await reject("INSERT INTO bb_multiloja_prova.produtos(loja_id,codigo) VALUES(2,'B')");
  await reject('UPDATE bb_multiloja_prova.produtos SET loja_id=2 WHERE loja_id=1');
  await c.query("INSERT INTO bb_multiloja_prova.produtos(loja_id,codigo,valor) VALUES(1,'B',15)");
  check((await read()).length===2,'Gravação própria e sequência');
  await set('2');rows=await read();check(rows.length===1&&rows[0].loja_id===2&&Number(rows[0].valor)===20,'Indaiatuba intacta');
  await set('');check((await read()).length===0,'Sem contexto, sem dados');
  await set('1','1');check((await read()).length===0,'Flag sistema não permite bypass');
  check((await c.query("SELECT row_security_active('bb_multiloja_prova.produtos') AS ativa")).rows[0].ativa===true,'RLS efetiva');
  console.log('[multi-runtime-test] '+n+' verificações PostgreSQL aprovadas');
 }finally{try{await c.query('ROLLBACK');}finally{await c.end();}}
})().catch(e=>{console.error('[multi-runtime-test]',e.message);process.exitCode=1;});
