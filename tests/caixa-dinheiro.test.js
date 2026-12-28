'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {registrar,gravarCega}=require('../routes/caixa-dinheiro');
const dia=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(new Date());
const operador={id:10,lojaId:1,perfil:'caixa'},gerente={id:20,lojaId:1,perfil:'gerente_operacional'};
function fixture(){
  const eventos=[],cegas=[];
  const client={release(){},async query(q,p){
    if(/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/.test(q))return {rows:[]};
    const loja=eventos.filter(e=>e.loja_id===p[0]);
    if(q.includes('INSERT INTO caixa_contagem_cega')){if(!cegas.some(x=>x.loja_id===p[0]&&x.dia===p[1]))cegas.push({loja_id:p[0],dia:p[1],valor:p[2],denominacoes:p[3]?JSON.parse(p[3]):null,usuario_id:p[4]});return {rows:[]};}
    if(q.includes('FROM caixa_contagem_cega'))return {rows:cegas.filter(x=>x.loja_id===p[0]&&x.dia===p[1])};
    if(q.includes("tipo IN ('abertura','fechamento')"))return {rows:loja.filter(x=>x.dia===p[1]&&['abertura','fechamento'].includes(x.tipo))};
    if(q.includes('chave=$2'))return {rows:loja.filter(e=>e.chave===p[1])};
    if(q.includes("tipo IN ('abertura','ajuste_troco','sangria','fechamento')"))return {rows:loja.filter(e=>e.dia===p[1]).reverse().map(e=>({...e,origem_id:e.origem}))};
    if(q.includes("lower(detalhes->>'referencia')"))return {rows:loja.filter(e=>e.dia===p[1]&&e.detalhes.referencia===p[2])};
    if(q.includes("AS inicializado"))return {rows:[{inicializado:loja.filter(e=>e.tipo==='inicio_escritorio').length,
      saldo:loja.reduce((s,e)=>s+(['inicio_escritorio','recebimento','entrada_escritorio'].includes(e.tipo)?e.valor:e.tipo==='saida_escritorio'?-e.valor:0),0)}]};
    if(q.includes('s.id=$2'))return {rows:loja.filter(e=>e.tipo==='sangria'&&e.id===p[1]).map(e=>({...e,recebido:loja.find(x=>x.origem===e.id)?.id}))};
    if(q.includes('INSERT INTO caixa_dinheiro')){
      const e={id:eventos.length+1,loja_id:p[0],dia:p[1],tipo:p[2],valor:p[3],usuario_id:p[4],origem:p[5],chave:p[6],detalhes:JSON.parse(p[7])};
      eventos.push(e);return {rows:[e]};
    }
    throw Error(q);
  }};
  const pool={connect:async()=>client};
  return {eventos,cega:(u,valor,extra={})=>gravarCega(pool,u,{dia,valor,...extra}),lan: (u,tipo,valor,extra={})=>registrar(pool,u,{dia,tipo,valor,chave:require('node:crypto').randomUUID(),...extra})};
}
test('sangria, recebimento com diferença, depósito e fechamento são eventos distintos por loja',async()=>{
  const {lan,eventos,cega}=fixture();
  await a.rejects(lan(operador,'sangria',100,{referencia:'PDV 14'}),{status:409});
  await lan(operador,'abertura',10000);
  await a.rejects(lan(operador,'abertura',10000),{status:409});
  const s=await lan(operador,'sangria',30000,{referencia:'PDV 14',motivo:'Notas altas'});
  await a.rejects(lan(operador,'sangria',30000,{referencia:'PDV 14',motivo:'Notas altas'}),{status:409});
  await a.rejects(lan(operador,'recebimento',30000,{origem:s.id}),{status:403});
  await lan(gerente,'inicio_escritorio',0);
  await lan({...gerente,lojaId:2},'inicio_escritorio',0);
  await a.rejects(lan({...gerente,lojaId:2},'recebimento',30000,{origem:s.id}),{status:404});
  await a.rejects(lan(gerente,'recebimento',29500,{origem:s.id}),{status:400});
  const chave='aabbccdd-1234-4567-8888-aabbccddeeff';
  const r=await lan(gerente,'recebimento',29500,{origem:s.id,observacao:'Diferença contada',chave});
  a.deepEqual(await lan(gerente,'recebimento',29500,{origem:s.id,chave}),{id:r.id,repetido:true});
  await a.rejects(lan(gerente,'recebimento',30000,{origem:s.id}),{status:409});
  a.equal(r.detalhes.diferenca,-500);
  await a.rejects(lan(gerente,'saida_escritorio',30000,{destino:'Banco',motivo:'Depósito',retiradoPor:'Responsável pelo depósito'}),{status:409});
  const dep=await lan(gerente,'saida_escritorio',25000,{destino:'Banco',motivo:'Depósito',retiradoPor:'Responsável pelo depósito'});
  a.equal(dep.usuario_id,20);a.equal(dep.detalhes.retiradoPor,'Responsável pelo depósito');
  await lan(gerente,'config',30000);
  const c=await lan(operador,'contagem',12000,{liquido:32000});
  a.equal(c.detalhes.esperado,12000);
  await a.rejects(lan(operador,'fechamento',12000,{liquido:32000,troco:12000}),{status:409});
  await cega(operador,12000);
  await a.rejects(cega(operador,12001),{status:409});
  await a.rejects(lan(operador,'fechamento',12001,{liquido:32000,troco:12000}),{status:409});
  const f=await lan(operador,'fechamento',12000,{liquido:32000,troco:12000});
  a.equal(f.detalhes.esperado,12000);a.equal(f.detalhes.diferenca,0);
  await a.rejects(lan(operador,'sangria',1,{referencia:'PDV 15',motivo:'Outro'}),{status:409});
  a.equal(eventos.filter(e=>e.tipo==='recebimento').length,1);
});

test('só admin pode lançar e corrigir troco anterior de dezembro durante a janela, sem sobrescrever o histórico',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-20T15:00:00Z')});
  const {lan,eventos,cega}=fixture();
  const admin={...gerente,perfil:'admin'}, pass={dia:'2026-12-19',observacao:'Fechamento PDV 284'};
  await a.rejects(lan(gerente,'abertura',11800,pass),{status:400});
  await a.rejects(lan(admin,'abertura',11800,{...pass,observacao:''}),{status:400});
  await a.rejects(lan(admin,'abertura',11800,{...pass,dia:'2026-11-30'}),{status:400});
  await a.rejects(lan(admin,'abertura',11800,{...pass,dia:'2026-12-21'}),{status:400});
  const antes=await lan(admin,'abertura',11800,pass);
  const ajuste=await lan(admin,'ajuste_troco',11850,{...pass,alvo:'abertura',valorAnterior:11800});
  a.equal(ajuste.origem,antes.id);a.equal(ajuste.detalhes.anterior,11800);a.equal(antes.valor,11800);
  await a.rejects(lan(admin,'ajuste_troco',11900,{...pass,alvo:'abertura',valorAnterior:11800}),{status:409});
  await a.rejects(lan({...admin,lojaId:2},'ajuste_troco',11850,{...pass,alvo:'abertura',valorAnterior:11800}),{status:404});
  await cega(admin,11850,pass);
  const fim=await lan(admin,'fechamento',11850,{...pass,troco:11850,liquido:0});
  a.equal(fim.detalhes.esperado,11850);
  const final=await lan(admin,'ajuste_troco',11800,{...pass,alvo:'fechamento',valorAnterior:11850});
  a.equal(final.origem,fim.id);a.equal(fim.detalhes.troco,11850);
  await a.rejects(lan(admin,'ajuste_troco',11851,{...pass,alvo:'fechamento',valorAnterior:11800}),{status:400});
  t.mock.timers.setTime(Date.parse('2027-01-01T03:00:00Z'));
  await a.rejects(lan(admin,'ajuste_troco',11890,{...pass,alvo:'abertura',valorAnterior:11850}),{status:403});
  await a.rejects(lan(admin,'abertura',11800,{...pass,dia:'2026-12-30'}),{status:400});
  a.equal(eventos.length,4);
});

test('entrada avulsa acumula saldo, preserva conferência e isola lojas',async()=>{
  const {lan,eventos,cega}=fixture();
  await lan(gerente,'inicio_escritorio',500);
  await lan({...gerente,lojaId:2},'inicio_escritorio',100);
  await a.rejects(lan(operador,'entrada_escritorio',30000,{motivo:'Fechamento'}),{status:403});
  await a.rejects(lan(gerente,'entrada_escritorio',0,{motivo:'Fechamento'}),{status:400});
  await a.rejects(lan(gerente,'entrada_escritorio',30000),{status:400});
  const chave='aabbccdd-1234-4567-8888-aabbccddeeff';
  const e=await lan(gerente,'entrada_escritorio',30000,{motivo:'Fechamento',chave});
  a.equal(e.detalhes.saldoAnterior,500);a.equal(e.detalhes.saldoAtual,30500);
  a.deepEqual(await lan(gerente,'entrada_escritorio',30000,{motivo:'Fechamento',chave}),{id:e.id,repetido:true});
  const c=await lan(gerente,'conferencia_escritorio',30500);
  a.equal(c.detalhes.diferenca,0);
  const outra=await lan({...gerente,lojaId:2},'conferencia_escritorio',100);
  a.equal(outra.detalhes.diferenca,0);
  const saida=await lan(gerente,'saida_escritorio',500,{destino:'Banco',motivo:'Depósito',retiradoPor:'Gerente'});
  a.equal(saida.detalhes.saldoAtual,30000);
  a.equal(eventos.filter(x=>x.tipo==='entrada_escritorio').length,1);
});

test('contagem assistida valida total e preserva denominações',async()=>{const {lan}=fixture();await lan(operador,'abertura',10000);const denominacoes=Object.fromEntries([20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1].map(d=>[d,0]));denominacoes[5000]=2;await a.rejects(lan(operador,'contagem',9999,{liquido:0,denominacoes}),{status:400});const c=await lan(operador,'contagem',10000,{liquido:0,denominacoes});a.deepEqual(c.detalhes.denominacoes,denominacoes);});
