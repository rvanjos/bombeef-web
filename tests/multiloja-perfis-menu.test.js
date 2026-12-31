'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {idsGlobais,possuiAdminGlobal,exigirAdminGlobal}=require('../lib/admin-global');
test('lista global explícita valida identificadores e falha fechada',()=>{
 assert.deepEqual([...idsGlobais('4, 8,4')],[4,8]);
 for(const v of ['', '4,x','-1','1.5','0'])assert.equal(idsGlobais(v).size,0);
});
test('permissão global consulta matriz e rejeita ID fora da lista',async()=>{
 const original=process.env.BB_ADMIN_GLOBAL_IDS;
 const calls=[];const pool={query:async(sql,args)=>{calls.push({sql,args});return {rows:args[0]===4?[{id:4}]:[]};}};
 try{
  process.env.BB_ADMIN_GLOBAL_IDS='4';
  assert.equal(await possuiAdminGlobal(pool,5),false);
  assert.equal(calls.length,0);
  assert.equal(await possuiAdminGlobal(pool,4),true);
  assert.match(calls[0].sql,/ul.perfil='admin'.*l.codigo='valinhos'/s);
  assert.deepEqual(calls[0].args,[4,true]);
  delete process.env.BB_ADMIN_GLOBAL_IDS;
  assert.equal(await possuiAdminGlobal(pool,5),false);
  assert.deepEqual(calls[1].args,[5,false]);
 }finally{if(original===undefined)delete process.env.BB_ADMIN_GLOBAL_IDS;else process.env.BB_ADMIN_GLOBAL_IDS=original;}
});
test('falha de consulta não autoriza administração',async()=>{
 let status,next=0;const res={status(n){status=n;return this;},json(){}};
 await exigirAdminGlobal({query:async()=>{throw Error('db');}})({user:{id:4}},res,()=>next++);
 assert.equal(status,503);assert.equal(next,0);
});
test('menu agrupa Metas sem ampliar permissões financeiras',()=>{
 const src=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 const nav=src.slice(src.indexOf('id="pnav"'),src.indexOf('<!-- Botão de fixar'));
 const ordem=['Operacional','Estoque &amp; Compras','Comercial','Financeiro','Pessoas','Administração'];
 assert.deepEqual([...nav.matchAll(/class="pnav-section">([^<]+)/g)].map(m=>m[1]).filter(x=>x!=='Principal'),ordem);
 assert.doesNotMatch(nav,/data-tab="metas"/);
 assert.match(nav,/data-label="Faturamento e Metas"/);
 const checks=src.slice(src.indexOf('function podeVerFaturamento()'),src.indexOf('window.BBAjudaContexto='));
 const get=new Function('usuario',checks+';return [podeVerFaturamento(),podeVerMetas()]');
 assert.deepEqual(get({perfil:'gerente_operacional'}),[false,true]);
 assert.deepEqual(get({perfil:'financeiro'}),[true,false]);
 assert.deepEqual(get({perfil:'admin'}),[true,true]);
 assert.deepEqual(get({perfil:'caixa'}),[false,false]);
});
