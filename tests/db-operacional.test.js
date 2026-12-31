'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {criarAcessoOperacional}=require('../lib/db-operacional');
function mock(){
 const clients=[];
 class Pool{
  async connect(){const c={queries:[],releaseCalled:false,async query(sql,params){this.queries.push({sql,params});if(sql==='FAIL')throw Error('falha');return {rows:[]};},release(d){this.releaseCalled=true;this.discard=d;}};clients.push(c);return c;}
  async end(){}
 }
 return {Pool,clients};
}
test('sem URL explícita e sem loja não opera',async()=>{
 assert.throws(()=>criarAcessoOperacional({connectionString:''}));
 const m=mock();const a=criarAcessoOperacional({connectionString:'test',PoolClass:m.Pool,verificar:async()=>{}});
 for(const id of [null,0,-1,'1'])await assert.rejects(a.executar(id,()=>{}));
 assert.equal(m.clients.length,0);
});
test('contextos concorrentes e encerramento de transação',async()=>{
 const m=mock();const a=criarAcessoOperacional({connectionString:'test',PoolClass:m.Pool,verificar:async()=>{}});
 let antiga;
 await Promise.all([a.executar(1,async db=>{antiga=db;await db.query('SELECT 1');}),a.executar(2,async db=>db.query('SELECT 2'))]);
 assert.deepEqual(m.clients.map(c=>c.queries[1].params),[['1'],['2']]);
 for(const c of m.clients){assert.equal(c.queries[0].sql,'BEGIN');assert.equal(c.queries.at(-1).sql,'COMMIT');assert.equal(c.releaseCalled,true);}
 assert.throws(()=>antiga.query('SELECT 1'));
});
test('falha reverte; login privilegiado não abre transação',async()=>{
 const m=mock();const a=criarAcessoOperacional({connectionString:'test',PoolClass:m.Pool,verificar:async()=>{}});
 await assert.rejects(a.executar(1,db=>db.query('FAIL')));
 assert.equal(m.clients[0].queries.at(-1).sql,'ROLLBACK');
 const b=criarAcessoOperacional({connectionString:'test',PoolClass:m.Pool,verificar:async()=>{throw Error('privilegiado');}});
 await assert.rejects(b.executar(1,()=>{throw Error('nunca');}));
 assert.equal(m.clients[1].queries.length,0);assert.equal(m.clients[1].discard,true);
});
