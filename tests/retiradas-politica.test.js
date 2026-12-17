'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {acesso,teto,validarBeneficio,registrarComPolitica,decidirPolitica}=require('../lib/retiradas-politica');
const gerente={id:11,lojaId:1,perfil:'gerente_operacional',permissoes:{retiradas_lancar_equipe:true,retiradas_pagamentos:true}};
const admin={id:12,lojaId:1,perfil:'admin'};
test('separa consulta geral, lançamento da gerente e aprovação do proprietário',async()=>{
  for(const perfil of ['gestor','operador','caixa','contabil']){
    const u={perfil,permissoes:gerente.permissoes};
    assert.equal(acesso(u,'retiradas_visualizar_equipe'),false);
    await assert.rejects(registrarComPolitica(null,{user:u},{}),{status:403});
  }
  assert.equal(acesso(admin,'retiradas_visualizar_equipe'),true);
  assert.equal(acesso(gerente,'retiradas_lancar_equipe'),true);
  await assert.rejects(registrarComPolitica(null,{user:admin},{}),{status:403});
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
