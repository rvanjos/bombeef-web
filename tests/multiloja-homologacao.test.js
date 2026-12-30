'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {acessoOperacionalBloqueado}=require('../lib/multiloja-homologacao');
test('unidades em homologação não consultam módulos ou usuários, mas mantêm troca de sessão',()=>{
 for(const codigo of ['indaiatuba','nova',null]){
  assert.equal(acessoOperacionalBloqueado(codigo,'/api/dashboard/kpis?mes=12/2026'),true);
  assert.equal(acessoOperacionalBloqueado(codigo,'/auth/usuarios'),true);
  for(const url of ['/auth/me','/auth/loja-ativa','/auth/heartbeat','/auth/logout','/auth/lojas','/auth/refresh'])assert.equal(acessoOperacionalBloqueado(codigo,url),false);
 }
 assert.equal(acessoOperacionalBloqueado('valinhos','/api/dashboard/kpis'),false);
});
