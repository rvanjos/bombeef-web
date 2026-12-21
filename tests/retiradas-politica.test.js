'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {acesso,teto,validarBeneficio,registrarComPolitica,decidirPolitica}=require('../lib/retiradas-politica');
const gerente={id:11,lojaId:1,perfil:'gerente_operacional',permissoes:{retiradas_lancar_equipe:true,retiradas_pagamentos:true,retiradas_editar:true}};
const admin={id:12,lojaId:1,perfil:'admin'};
test('somente administrador e gerente autorizada lançam; aprovação continua reservada ao administrador',async()=>{
  for(const perfil of ['gestor','operador','caixa','contabil']){
    const u={perfil,permissoes:gerente.permissoes};
    assert.equal(acesso(u,'retiradas_visualizar_equipe'),false);
    await assert.rejects(registrarComPolitica(null,{user:u},{}),{status:403});
  }
  assert.equal(acesso(admin,'retiradas_visualizar_equipe'),true);
  assert.equal(acesso(gerente,'retiradas_lancar_equipe'),true);
  assert.equal(acesso(admin,'retiradas_lancar_equipe'),true);
  await assert.rejects(registrarComPolitica(null,{user:{...gerente,permissoes:{}}},{}),{status:403});
  await assert.rejects(decidirPolitica(null,{user:gerente},1,'aprovar',{}),{status:403});
});
test('limite mensal usa 60% do VA e exclui produtos sem benefício válido',()=>{
  assert.equal(teto(550),33000);
  assert.equal(teto(600),36000);
  assert.equal(teto(0),33000);
  const base={descricao:'Contrafilé',preco_custo:23,preco_venda:38};
  assert.equal(validarBeneficio(base,1),23);
  for(const p of [{...base,descricao:'Wagyu A5'},{...base,excluido:true},{...base,categoria:'Promoção'},{...base,preco_custo:38}]){
    assert.throws(()=>validarBeneficio(p,1),{status:422});
  }
});

test('correção muda quantidades e recalcula os totais pelos preços registrados',()=>{
  const {corrigirQuantidades}=require('../lib/retiradas-politica');
  const itens=[{produtoId:1,qtd:2,beneficio:10.69,etiqueta:15.90},{produtoId:2,qtd:1,beneficio:8,etiqueta:10}];
  assert.deepEqual(corrigirQuantidades(itens,[1.5,0]),{itens:[{...itens[0],qtd:1.5}],beneficio:1604,etiqueta:2385});
  assert.equal(itens[0].qtd,2);
  assert.throws(()=>corrigirQuantidades(itens,[0,0]),{status:422});
  assert.throws(()=>corrigirQuantidades(itens,[1.2345,1]),{status:400});
});
test('somente o proprietário corrige, com motivo, teto e registro dos valores anteriores',async()=>{
  const consultas=[];
  const p={id:81,mes:'12/2026',status:'aguardando',itens:[{produtoId:1,qtd:2,beneficio:10,etiqueta:15}],total_beneficio:20,total_etiqueta:30,historico_edicoes:[]};
  const c={release(){},async query(q,args){
    consultas.push({q,args});
    if(q.startsWith('SELECT funcionario_id'))return {rows:[{funcionario_id:1}]};
    if(q.includes('FROM funcionarios'))return {rows:[{id:1,vale_alimentacao:550}]};
    if(q.startsWith('SELECT *'))return {rows:[p]};
    if(q.includes('SELECT motivo'))return {rows:[]};
    if(q.includes('SUM(COALESCE(total_elegivel,total_beneficio))'))return {rows:[{total:0}]};
    return {rows:[]};
  }};
  const db={connect:async()=>c},body={quantidades:[1],motivo:'Conferi a quantidade',versao:0};
  await assert.rejects(decidirPolitica(db,{user:gerente},81,'editar',body),{status:403});
  await assert.rejects(decidirPolitica(db,{user:admin},81,'recusar',{versao:0}),{status:400});
  await decidirPolitica(db,{user:admin},81,'editar',body);
  const up=consultas.find(x=>x.q.includes('historico_edicoes='));
  assert.deepEqual(up.args.slice(0,2),[1,81]);
  assert.deepEqual(up.args.slice(3,5),[10,15]);
  assert.equal(JSON.parse(up.args[5]).antes.beneficio,20);
  assert.equal(JSON.parse(up.args[5]).motivo,body.motivo);
  p.historico_edicoes=[{}];
  await assert.rejects(decidirPolitica(db,{user:admin},81,'aprovar',{versao:0}),{status:409});
  p.status='aprovado';
  await assert.rejects(decidirPolitica(db,{user:admin},81,'editar',{...body,versao:1}),{status:409});
});

test('retirada presencial usa o dia de São Paulo mesmo quando o servidor já está no dia seguinte em UTC',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-20T01:30:00Z')});
  const gravacoes=[];
  const client={release(){},async query(sql,args){
    if(sql.includes('FROM funcionarios')){
      assert.match(sql,/id=\$1 AND loja_id=\$2 AND ativo=true/);
      assert.doesNotMatch(sql,/NOT COALESCE\(freelancer/);
      return {rows:args[0]===1&&args[1]===1?[{id:1,vale_alimentacao:550,freelancer:true,usuario_id:null}]:[]};
    }
    if(sql.includes('FROM produtos p'))return {rows:[{id:7,descricao:'Produto A',preco_custo:15.90,preco_venda:31.80}]};
    if(sql.includes('SUM(COALESCE(total_elegivel,total_beneficio))'))return {rows:[{total:0}]};
    if(sql.includes('INSERT INTO retiradas_politica')){
      gravacoes.push(args);
      return {rows:[{id:42}]};
    }
    return {rows:[]};
  }};
  const db={connect:async()=>client};
  const body={funcionarioId:1,modalidade:'beneficio',canal:'loja',dtRetirada:'2026-12-19',
    horaRetirada:'22:30',itens:[{produtoId:7,qtd:1}]};
  const registrar=campos=>registrarComPolitica(db,{user:gerente},{...body,...campos});
  assert.deepEqual(await registrar(),{pendente_aprovacao:true,politica_id:42});
  assert.deepEqual(gravacoes[0].slice(0,3),[1,1,11]);
  assert.deepEqual(gravacoes[0].slice(5,9),['2026-12-20T01:30:00.000Z','2026-12-19','12/2026','loja']);
  await assert.rejects(registrar({dtRetirada:'2026-12-18'}),/mesmo dia/);
  await assert.rejects(registrar({dtRetirada:'2026-12-20'}),/data e a hora reais/);
  await assert.rejects(registrar({dtRetirada:''}),/data e a hora reais/);
  await assert.rejects(registrar({canal:'whatsapp'}),/referência da mensagem/);
  assert.equal(gravacoes.length,1);
  await registrar({canal:'whatsapp',dtRetirada:'2026-12-18',referencia:'Mensagem de autorização'});
  assert.deepEqual(gravacoes[1].slice(6,10),['2026-12-18','12/2026','whatsapp','Mensagem de autorização']);
  assert.deepEqual(await registrarComPolitica(db,{user:admin},body),{pendente_aprovacao:true,politica_id:42});
  assert.deepEqual(gravacoes[2].slice(0,5),[1,1,12,'beneficio','aguardando']);
  await assert.rejects(registrarComPolitica(db,{user:{...admin,lojaId:2}},body),{status:404});
});

test('Pix integral grava retirada e pagamento na mesma loja, sem mexer no saldo anterior',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-19T22:06:00Z')});
  const writes=[];
  const client={release(){},async query(sql,args){
    if(sql.includes('FROM funcionarios'))return {rows:[{id:1,limite_retirada:100}]};
    if(sql.includes('FROM produtos p'))return {rows:[{id:7,descricao:'Produto A',preco_custo:15.90,preco_venda:31.80}]};
    if(sql.includes('SELECT COALESCE(SUM'))return {rows:[{total:120}]};
    if(sql.startsWith('INSERT'))writes.push([sql,args]);
    if(sql.includes('INSERT INTO retiradas_politica'))
      return {rows:[{id:42,gerente_id:11,funcionario_id:1,itens:JSON.parse(args[11]),data_br:args[6]}]};
    return {rows:[{id:sql.includes('INSERT INTO retiradas')?44:43}]};
  }};
  const db={connect:async()=>client};
  const req={user:gerente,podeRetirada:key=>acesso(gerente,key)};
  const body={funcionarioId:1,modalidade:'etiqueta',canal:'loja',dtRetirada:'2026-12-19',
    horaRetirada:'19:06',itens:[{produtoId:7,qtd:1}],pixIntegral:true,formaPagamento:'pix'};
  await assert.rejects(registrarComPolitica(db,req,{...body,valorPagoAgora:15.90}),{status:422});
  await assert.rejects(registrarComPolitica(db,{...req,podeRetirada:()=>false},{...body,valorPagoAgora:31.80}),{status:403});
  await assert.rejects(registrarComPolitica(db,req,{...body,modalidade:'beneficio',valorPagoAgora:15.90}),{status:400});
  assert.equal(writes.length,0);
  const ajustado={...body,itens:[{produtoId:7,qtd:1,precoAjustado:30}],valorPagoAgora:30,motivoPreco:'Valor conferido no PDV'};
  const semEditar={...gerente,permissoes:{...gerente.permissoes,retiradas_editar:false}};
  await assert.rejects(registrarComPolitica(db,{...req,user:semEditar},ajustado),{status:403});
  await assert.rejects(registrarComPolitica(db,req,{...ajustado,motivoPreco:''}),{status:400});
  await assert.rejects(registrarComPolitica(db,req,{...ajustado,valorPagoAgora:31.80}),{status:422});
  assert.equal(writes.length,0);
  const result=await registrarComPolitica(db,req,ajustado);
  assert.deepEqual(JSON.parse(writes[0][1][11])[0].ajuste_preco,{anterior:31.80,valor:30,motivo:'Valor conferido no PDV',usuario_id:11});
  assert.equal(result.valor_pago,30);
  assert.equal(result.saldo_aberto,120);
  assert.deepEqual(writes[1][1],[1,'2026-12-19',30,'pix','Pagamento no ato da retirada',11,1]);
  assert.deepEqual(writes[2][1].slice(12,15),[1,0,'pago']);
  assert.deepEqual(writes[3][1],[43,44,30,1]);
});

test('Pix com benefício mantém preço ajustado, cobra Wagyu pela etiqueta e só quita com aprovação',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-21T15:00:00Z')});
  let pedido,saldoPix;
  const c={release(){},async query(q,a){
    if(q.startsWith('SELECT funcionario_id'))return {rows:pedido?[{funcionario_id:1}]:[]};
    if(q.includes('FROM funcionarios'))return {rows:[{id:1,vale_alimentacao:550,limite_retirada:1000}]};
    if(q.includes('FROM produtos p'))return {rows:[a[0]===7?
      {id:7,descricao:'Queijo',preco_custo:20,preco_venda:40}:
      {id:8,descricao:'Wagyu',preco_custo:200,preco_venda:499}]};
    if(q.includes('SUM(COALESCE(total_elegivel'))return {rows:[{total:300}]};
    if(q.includes('SELECT COALESCE(SUM(CASE'))return {rows:[{total:0}]};
    if(q.includes('INSERT INTO retiradas_politica')){
      pedido={id:43,loja_id:a[0],funcionario_id:a[1],gerente_id:a[2],status:a[4],data_br:a[6],mes:a[7],
        itens:JSON.parse(a[11]),total_beneficio:a[12],total_etiqueta:a[13],pix_apos_aprovacao:a[15],total_elegivel:a[16]};
      return {rows:[pedido]};
    }
    if(q.startsWith('SELECT *,data_ref'))return {rows:[pedido]};
    if(q.startsWith('INSERT INTO pagamentos_retiradas')){saldoPix=a;return {rows:[{id:70}]};}
    if(q.startsWith('INSERT INTO retiradas'))return {rows:[{id:71,status:a[14]}]};
    if(q.startsWith('UPDATE retiradas_politica SET status'))pedido.status=a[2];
    return {rows:[]};
  }};
  const db={connect:async()=>c};
  const req=user=>({user,podeRetirada:key=>acesso(user,key)});
  const body={funcionarioId:1,modalidade:'beneficio',canal:'loja',dtRetirada:'2026-12-21',horaRetirada:'12:00',
    motivoPreco:'Ajuste autorizado para conferência',pixAposAprovacao:true,itens:[
      {produtoId:7,qtd:1,precoAjustado:18},{produtoId:8,qtd:1,semBeneficio:true}
    ]};
  await assert.rejects(registrarComPolitica(db,req(gerente),{...body,valorPagoAgora:517,formaPagamento:'pix'}),{status:422});
  const r=await registrarComPolitica(db,req(gerente),body);
  assert.equal(r.pendente_aprovacao,true);
  assert.equal(pedido.total_beneficio,517);
  assert.equal(pedido.total_elegivel,18);
  assert.equal(pedido.itens[1].beneficio,499);
  assert.equal(saldoPix,undefined);
  await assert.rejects(decidirPolitica(db,req(gerente),43,'aprovar_pix',{valorRecebido:517}),{status:403});
  await assert.rejects(decidirPolitica(db,req(admin),43,'aprovar_pix',{valorRecebido:539}),{status:400});
  await decidirPolitica(db,req(admin),43,'aprovar_pix',{valorRecebido:517});
  assert.deepEqual(saldoPix.slice(2,4),[517,'pix']);
  assert.equal(pedido.status,'aprovado');
  await assert.rejects(decidirPolitica(db,req(admin),43,'aprovar_pix',{valorRecebido:517}),{status:409});
});
