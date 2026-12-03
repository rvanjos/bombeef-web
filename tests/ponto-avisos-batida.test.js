'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const src=fs.readFileSync(require.resolve('../routes/ponto'),'utf8');
function fixture({dia,intervalo,duplicado=false}={}){
 let bater, gravacoes=[];
 const pool={query:async(sql,p)=>{
   if(sql.includes('SELECT p.saida_intervalo'))return {rows:intervalo?[intervalo]:[]};
   if(sql.includes('INSERT INTO ponto_registros')){gravacoes.push({sql,p});return {rows:duplicado?[]:[{id:1}]};}
   return {rows:[]};
 }};
 const real=new Date('2026-12-03T12:50:00Z');
 class Clock extends Date {constructor(...x){super(...(x.length?x:[real.getTime()]));}}
 const context={Date:Clock,Intl,console,r:{post:(_,h)=>{bater=h;}},pool,podeRegistrarPara:async()=>true,ausenciaAtiva:async()=>null,escalaDia:async()=>dia,aplicarDia:(atual,d)=>{if(d)Object.assign(atual,d);},atualizarApuracaoPonto:async()=>null};
 vm.runInNewContext(src.slice(src.indexOf('  const FUSO_NEGOCIO'),src.indexOf('  function calcHoras'))+src.slice(src.indexOf("  r.post('/bater'"),src.indexOf('  // ── Bootstrap')),context);
 return {gravacoes,async chamar(tipo,extra={}){
  const res={code:200,status(c){this.code=c;return this;},json(body){this.body=body;}};
  await bater({body:{funcionario_id:8,tipo,...extra},user:{lojaId:1},headers:{}},res);return res;
 }};
}
test('entrada 10 minutos antes avisa; com justificativa preserva a hora real',async()=>{
 const f=fixture({dia:{horario_entrada:'10:00'}});
 const r=await f.chamar('entrada');assert.equal(r.code,409);assert.match(r.body.aviso,/10:00.*10 min/);assert.equal(f.gravacoes.length,0);
 assert.equal((await f.chamar('entrada',{confirmar_entrada_antecipada:true})).code,409);
 assert.equal((await f.chamar('entrada',{confirmar_entrada_antecipada:true,motivo_entrada_antecipada:'Recebimento de mercadoria'})).code,200);
 assert.equal(f.gravacoes[0].p[2].toISOString(),'2026-12-03T12:50:00.000Z');
 assert.equal(f.gravacoes[0].p[4],'Recebimento de mercadoria');
});
test('retorno com 50 de 60 minutos avisa e exige justificativa',async()=>{
 const f=fixture({intervalo:{saida_intervalo:'2026-12-03T12:00:00Z',intervalo_min:60}});
 const r=await f.chamar('retorno_intervalo');assert.equal(r.code,409);assert.equal(r.body.minutos_faltantes,10);
 assert.equal((await f.chamar('retorno_intervalo',{confirmar_intervalo_curto:true})).code,400);
 assert.equal((await f.chamar('retorno_intervalo',{confirmar_intervalo_curto:true,motivo_intervalo:'Atendimento'})).code,200);
});
test('almoço completo passa sem aviso e batida repetida não sobrescreve',async()=>{
 const intervalo={saida_intervalo:'2026-12-03T11:50:00Z',intervalo_min:60};
 assert.equal((await fixture({intervalo}).chamar('retorno_intervalo')).code,200);
 const f=fixture({intervalo,duplicado:true});assert.equal((await f.chamar('retorno_intervalo')).code,409);
 assert.match(f.gravacoes[0].sql,/WHERE ponto_registros.retorno_intervalo IS NULL/);
});
test('almoço com diferença de segundos informa o tempo restante real',async()=>{
 const f=fixture({intervalo:{saida_intervalo:'2026-12-03T11:50:21Z',intervalo_min:60}});
 const r=await f.chamar('retorno_intervalo');
 assert.equal(r.code,409);
 assert.equal(r.body.segundos_faltantes,21);
 assert.equal(f.gravacoes.length,0);
 const html=fs.readFileSync(require.resolve('../public/ponto.html'),'utf8');
 const detalhe=vm.runInNewContext(html.slice(html.indexOf('function duracaoPonto('),html.indexOf('async function abrirAprovacoesPonto('))+'\ndetalheIntervaloAprovacao');
 assert.match(detalhe({saida_intervalo:'2026-12-03T11:50:21Z',retorno_intervalo:'2026-12-03T12:50:00Z',intervalo_previsto_min:60,intervalo_suprimido_min:1}),/59 min 39 s de 60 min \(faltaram 21 s\)/);
});
