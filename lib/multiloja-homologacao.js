'use strict';
// Contenção temporária após relato de dados da matriz em outra unidade.
// Remover esta trava somente por módulo homologado, nunca por seleção do usuário.
function lojaEmHomologacao(codigo){return codigo!=='valinhos';}
const ROTAS_SESSAO=new Set(['/auth/me','/auth/lojas','/auth/loja-ativa','/auth/logout','/auth/heartbeat','/auth/refresh']);
function acessoOperacionalBloqueado(codigo,url){
 return lojaEmHomologacao(codigo)&&!ROTAS_SESSAO.has(String(url||'').split('?')[0].replace(/\/$/,''));
}
function responderHomologacao(res){return res.status(423).json({ok:false,codigo:'LOJA_EM_HOMOLOGACAO',erro:'Unidade em homologação. Operações temporariamente indisponíveis para proteger os dados das lojas.'});}
module.exports={lojaEmHomologacao,acessoOperacionalBloqueado,responderHomologacao};
