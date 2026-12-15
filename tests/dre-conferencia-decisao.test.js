'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const ler=arquivo=>fs.readFileSync(path.join(__dirname,'..',arquivo),'utf8');
const par={chave:'DUP|06/2026|a~b',motivo:'Mesmo valor',transacoes:['a','b'].map(id=>({id,mes:'06/2026',valor:-130}))};
const outro={...par,chave:'DUP|06/2026|a~c'};

function modulo(api,{confirmar=true,justificativa='',mes='11/2026'}={}){
  const conteudo={innerHTML:''}, avisos=[], erros=[];
  const els={'conf-conteudo':conteudo,'m-conferencia-dre':{classList:{contains:()=>true}},'f-mes':{value:mes}};
  const ctx={api,confirm:()=>confirmar,prompt:()=>justificativa,alert:m=>erros.push(m),toast:m=>avisos.push(m),
    _confDreAba:'parecidos',_confDreAnalise:null,confRenderConteudo(){},console,setTimeout:f=>f(),
    document:{readyState:'complete',getElementById:id=>els[id],createElement:()=>({}),head:{appendChild(){}}}};
  ctx.window=ctx;
  ctx.abrirConferenciaDRE=()=>{ctx._confDreAnalise=ctx.DREConferencia.analisar([]);ctx.confRenderConteudo();};
  vm.createContext(ctx);
  vm.runInContext(ler('public/js/dre-conferencia-core.js'),ctx);
  ctx.DREConferencia.analisar=()=>({pagamentosParecidos:[par,outro],reimportacoes:[],categoriasInconsistentes:[]});
  vm.runInContext(ler('public/js/dre-conferencia-v2.js'),ctx);
  return {ctx,conteudo,avisos,erros};
}

test('confirma um par do histórico, atualiza o contador e o mantém resolvido em outra sessão',async()=>{
  const decisoes=[];
  const api={
    get:async url=>{assert.match(url,/mes_ref=/);return {ok:true,data:[...decisoes]};},
    post:async (_,body)=>{assert.equal(body.mes_ref,'06/2026');decisoes.push(body);return {ok:true,data:body};}
  };
  const primeira=modulo(api);
  await primeira.ctx.abrirConferenciaDRE();
  assert.equal(primeira.ctx._confDreAnalise.totalAlertas,2);
  await primeira.ctx.confValidarDuplicidade(par.chave,'PAGAMENTO_PARECIDO','06/2026',['a','b']);
  assert.equal(primeira.ctx._confDreAnalise.totalAlertas,1);
  assert.ok(!primeira.conteudo.innerHTML.includes(par.chave));
  assert.ok(primeira.conteudo.innerHTML.includes(outro.chave));
  assert.match(primeira.avisos[0],/Conferência salva/);
  const reaberta=modulo(api,{mes:'12/2026'});
  await reaberta.ctx.abrirConferenciaDRE();
  assert.equal(reaberta.ctx._confDreAnalise.totalAlertas,1);
});

test('cancelamento e falha de gravação não retiram o par',async()=>{
  let posts=0;
  const api={get:async()=>({ok:true,data:[]}),post:async()=>{posts++;return {ok:false,erro:'Falha de gravação'};}};
  const cancelada=modulo(api,{justificativa:null});
  await cancelada.ctx.confValidarDuplicidade(par.chave,'PAGAMENTO_PARECIDO','06/2026',['a','b']);
  assert.equal(posts,0);
  const falha=modulo(api);
  await falha.ctx.abrirConferenciaDRE();
  const botao={disabled:false};
  await falha.ctx.confValidarDuplicidade(par.chave,'PAGAMENTO_PARECIDO','06/2026',['a','b'],botao);
  assert.equal(posts,1);
  assert.equal(botao.disabled,false);
  assert.deepEqual(falha.erros,['Falha de gravação']);
  assert.equal(falha.ctx._confDreAnalise.totalAlertas,2);
});

test('consulta por mês mantém decisões de pares históricos na loja autenticada',async()=>{
  let get,consulta;
  const router={use(){},get(_,fn){get=fn;},post(){},delete(){}};
  const mod={exports:{}};
  vm.runInNewContext(ler('routes/dre_conferencia_v2.js'),{module:mod,require(id){
    if(id==='express')return {Router:()=>router,json:()=>()=>{}};
    if(id==='../middleware/auth')return ()=>()=>{};
    if(id==='../lib/tenant-context')return {executarComoSistema:fn=>fn()};
    if(id==='../lib/db')return {query:async(sql,params)=>{if(params)consulta={sql,params};return {rows:[]};}};
    throw new Error(id);
  }});
  await get({user:{lojaId:7},query:{mes_ref:'11/2026'}},{json:r=>assert.equal(r.ok,true)});
  assert.match(consulta.sql,/WHERE loja_id=\$1 AND \(mes_ref=\$2 OR escopo='FORNECEDOR' OR tipo='DUPLICIDADE'\)/);
  assert.deepEqual(Array.from(consulta.params),[7,'11/2026']);
});
