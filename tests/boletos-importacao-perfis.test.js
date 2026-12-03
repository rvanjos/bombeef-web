'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const factory=require('../routes/boletos');
const auth=require('../middleware/auth');
function montar({duplicado=false}={}){
  const inserts=[];
  const db={release(){},async query(sql,p=[]){
    if(sql.includes('SELECT id FROM boletos'))return {rows:duplicado?[{id:12}]:[]};
    if(sql.includes('INSERT INTO boletos\n')){inserts.push({sql,p});return {rows:[{id:42}]};}
    return {rows:[]};
  }};
  const router=factory({...db,connect:async()=>db});
  const guard=router.stack.filter(x=>!x.route)[1].handle;
  const res=()=>({code:200,status(c){this.code=c;return this;},json(body){this.body=body;}});
  return {inserts, async chamar(path, method, body, perfil='caixa'){
    const req={path,method,body,user:{id:7,lojaId:33,perfil}};
    const r=res();let seguir=false;guard(req,r,()=>{seguir=true;});
    if(seguir){
      const handler=router.stack.find(x=>x.route?.path===path&&x.route.methods[method.toLowerCase()])?.route.stack.at(-1).handle;
      if(handler)await handler(req,r);
    }
    return r;
  }};
}
test('XML e PDF podem ser confirmados pelos perfis operacionais na própria loja',async()=>{
  const b={fornecedor:'Fornecedor',valor:120,vencimento:'2026-12-02',loja_id:1,usuario_id:99,status:'pago',dtPagamento:'2026-11-30'};
  for(const perfil of ['operador','caixa','estoque','gerente_operacional','contabil']){
    const f=montar();
    assert.equal((await f.chamar('/import-xml/confirmar','POST',{boletos:[b]},perfil)).body.count,1);
    assert.equal((await f.chamar('/import-pdf/confirmar','POST',b,perfil)).body.id,42);
    for(const {p} of f.inserts)assert.deepEqual(p.slice(-1),[33]);
    assert.match(f.inserts[0].sql,/'avencer','nfe'/);
    assert.equal(f.inserts[1].p[10],'avencer');
    assert.equal(f.inserts[1].p[11],null);
    assert.equal(f.inserts[1].p[17],7);
  }
});
test('baixa, edição, exclusão e rota administrativa continuam restritas',async()=>{
  const f=montar();
  for(const [path,method] of [['/','POST'],['/42/baixa','POST'],['/42','PUT'],['/42','DELETE']]){
    assert.equal((await f.chamar(path,method,{})).code,403);
  }
  assert.equal(f.inserts.length,0);
});
test('lançamento manual dos perfis operacionais grava somente na loja e como pendente',async()=>{
  const f=montar();
  const b={fornecedor:' Loja de teste ',valor:120.25,vencimento:'2026-12-04',parcela:2,totalParcelas:3,
    loja_id:1,usuario_id:99,status:'pago',dtPagamento:'2026-11-30',origem:'nfe',mesCompetencia:'01/2000'};
  for(const perfil of ['operador','caixa','estoque','gerente_operacional','contabil']){
    assert.equal((await f.chamar('/manual','POST',b,perfil)).body.id,42);
  }
  for(const {p} of f.inserts){
    assert.equal(p[0],'Loja de teste');
    assert.deepEqual(p.slice(5,7),[2,3]);
    assert.deepEqual(p.slice(8,12),['2026-12-04',120.25,'avencer',null]);
    assert.equal(p[13],'manual');
    assert.deepEqual(p.slice(15,18),['12/2026','12/2026',7]);
    assert.equal(p.at(-1),33);
  }
});
test('lançamento manual valida dados e bloqueia duplicata para perfil operacional',async()=>{
  const f=montar({duplicado:true});
  const b={fornecedor:'Teste',valor:25,vencimento:'2026-12-04'};
  for(const invalido of [{fornecedor:' '},{vencimento:''},{vencimento:'2026-11-31'},{valor:0.001},{parcela:2}]){
    assert.equal((await f.chamar('/manual','POST',{...b,...invalido})).code,400);
  }
  assert.equal((await f.chamar('/manual','POST',{...b,permitirDuplicado:true})).code,409);
  assert.equal(f.inserts.length,0);
  assert.equal((await f.chamar('/manual','POST',{...b,permitirDuplicado:true},'admin')).body.id,42);
});
test('importação em PDF recusa duplicata mesmo se o cliente pedir para ignorá-la',async()=>{
  const f=montar({duplicado:true});
  const r=await f.chamar('/import-pdf/confirmar','POST',{fornecedor:'Fornecedor',valor:120,permitirDuplicado:true});
  assert.equal(r.code,409);assert.equal(f.inserts.length,0);
});
test('sem sessão, as importações continuam protegidas',async()=>{
  const mock=()=>({status(c){this.code=c;return this;},json(){}});
  const r=mock();await auth()({headers:{},method:'POST',path:'/import-xml/confirmar'},r,()=>assert.fail());
  assert.equal(r.code,401);
});
