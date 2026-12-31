'use strict';
// Piloto de leitura do painel. Desligado por padrão; não utiliza DATABASE_URL.
// Se habilitado, qualquer falha de configuração ou consulta é explícita.
const {criarAcessoOperacional}=require('./db-operacional');
const TABELAS=Object.freeze(['faturamento_periodos','metas','dre_sessoes','boletos','perdas','validade_items','movimentos_estoque']);
async function verificarProtecao(db){
 const {rows}=await db.query(`
 SELECT n.tabela,
  COALESCE(row_security_active(to_regclass('public.'||n.tabela)),false) AS rls,
  COALESCE(has_table_privilege(to_regclass('public.'||n.tabela),'SELECT'),false) AS leitura,
  EXISTS(SELECT 1 FROM pg_policies p WHERE p.schemaname='public' AND p.tablename=n.tabela
   AND p.policyname='bb_runtime_loja_restritiva' AND p.permissive='RESTRICTIVE'
   AND p.cmd='ALL' AND 'bb_app_operacional'=ANY(p.roles)) AS restritiva
 FROM unnest($1::text[]) AS n(tabela)`,[TABELAS]);
 if(rows.length!==TABELAS.length||TABELAS.some(t=>!rows.some(r=>r.tabela===t&&r.rls===true&&r.leitura===true&&r.restritiva===true)))throw Error('Proteções operacionais do painel não homologadas');
}
function criarPilotoGerencial({habilitado=process.env.BB_PILOTO_GERENCIAL_RESTRITO==='1',criarAcesso=criarAcessoOperacional}={}){
 let acesso;
 return Object.freeze({
  habilitado,
  async consultar(lojaId,fn){
   if(!habilitado)throw Error('Piloto não habilitado');
   if(!acesso)acesso=criarAcesso();
   return acesso.executarLeitura(lojaId,async db=>{await verificarProtecao(db);return fn(db);});
  },
  async encerrar(){if(acesso)await acesso.encerrar();}
 });
}
module.exports={TABELAS,verificarProtecao,criarPilotoGerencial};
