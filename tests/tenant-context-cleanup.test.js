'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {protegerPoolPorLoja,executarNaLoja}=require('../lib/tenant-context');
function mock(failCleanup=false){
 const clients=[];
 const pool={async connect(){const c={calls:[],released:[],async query(sql,params){this.calls.push({sql,params});if(failCleanup&&sql.includes("set_config('app.loja_id','',false)"))throw Error('limpeza');return {rows:[]};},release(v){this.released.push(v);}};clients.push(c);return c;}};
 return {pool:protegerPoolPorLoja(pool),clients};
}
test('contexto inválido não inicia trabalho',()=>{for(const id of [0,-1,1.5,Infinity,NaN])assert.throws(()=>executarNaLoja(id,()=>{}));});
test('contextos concorrentes e limpeza antes da devolução',async()=>{
 const {pool,clients}=mock();
 await Promise.all([executarNaLoja(1,()=>pool.query('SELECT 1')),executarNaLoja(2,()=>pool.query('SELECT 2'))]);
 assert.deepEqual(clients.map(c=>c.calls[0].params),[['0','1'],['0','2']]);
 for(const c of clients){assert.match(c.calls.at(-1).sql,/set_config/);assert.deepEqual(c.released,[false]);}
});
test('falha na limpeza descarta conexão',async()=>{
 const {pool,clients}=mock(true);await executarNaLoja(1,()=>pool.query('SELECT 1'));assert.deepEqual(clients[0].released,[true]);
});
test('rollback a savepoint mantém transação aberta até limpeza',async()=>{
 const {pool,clients}=mock();
 await executarNaLoja(1,async()=>{const c=await pool.connect();await c.query('BEGIN');await c.query('SAVEPOINT s');await c.query('ROLLBACK TO SAVEPOINT s');c.release();});
 await new Promise(resolve=>setImmediate(resolve));
 const c=clients[0];assert.equal(c.calls.at(-2).sql,'ROLLBACK');assert.deepEqual(c.released,[false]);
});
test('client explicitamente conectado é descartado se limpeza falhar',async()=>{
 const {pool,clients}=mock(true);await executarNaLoja(1,async()=>{const c=await pool.connect();await c.query('SELECT 1');c.release();});
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(clients[0].released,[true]);
});
