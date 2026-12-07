'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const factory=require('../routes/produtos');
function fixture(disponiveis){
  const chamadas=[], eventos=[];
  const router=factory({async query(sql,params){
    if(!params)return {rows:[]};
    chamadas.push({sql,params});
    return {rowCount:params[1].every(id=>disponiveis.includes(id))?params[1].length:0};
  }},{locals:{ssePublish:(...args)=>eventos.push(args)}});
  const handler=router.stack.find(x=>x.route?.path==='/setor-lote').route.stack.at(-1).handle;
  return {chamadas,eventos,async chamar(body,perfil='estoque'){
    const res={code:200,status(c){this.code=c;return this;},json(d){this.body=d;return this;}};
    return handler({body,user:{lojaId:12,perfil}},res);
  }};
}
test('grava setor em lote apenas na loja ativa, sem mudar a categoria',async()=>{
  const f=fixture([1,2]);
  assert.equal((await f.chamar({ids:[1,2,2],setor:' Ilha   central ',lojaId:33})).body.total,2);
  assert.deepEqual(f.chamadas[0].params,[12,[1,2],'Ilha central']);
  assert.match(f.chamadas[0].sql,/WHERE loja_id=\$1 AND ativo=true/);
  assert.match(f.chamadas[0].sql,/UPDATE produtos p SET setor=\$3/);
  assert.deepEqual(f.eventos,[['estoque',{type:'setores_produtos_atualizados'}]]);
});
test('bloqueia lista parcial, perfis sem permissão e dados inválidos',async()=>{
  const f=fixture([1]);
  assert.equal((await f.chamar({ids:[1,2],setor:'Congelados'},'caixa')).code,403);
  assert.equal((await f.chamar({ids:[1],setor:'  '})).code,400);
  assert.equal(f.chamadas.length,0);
  assert.equal((await f.chamar({ids:[1,2],setor:'Congelados'})).code,409);
  assert.match(f.chamadas[0].sql,/\(SELECT COUNT\(\*\) FROM alvos\)=cardinality/);
  assert.equal(f.eventos.length,0);
});
