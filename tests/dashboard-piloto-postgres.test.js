'use strict';
// Integração do handler real em banco descartável com LOGIN restrito próprio.
// Não utiliza DATABASE_URL da aplicação, nem dados de produção.
const {Client}=require('pg');
const assert=require('node:assert/strict');
const {ROLE,prepararRole,protegerTabela}=require('../lib/multiloja-runtime');
const {criarAcessoOperacional}=require('../lib/db-operacional');
const {criarPilotoGerencial,TABELAS}=require('../lib/dashboard-piloto-restrito');
const dashboard=require('../routes/dashboard');
(async()=>{
 const url=new URL(process.env.BB_TEST_DATABASE_URL||'');
 if(url.pathname!=='/bb_multiloja_homologacao')throw Error('Banco descartável obrigatório');
 const c=new Client({connectionString:url.href});await c.connect();
 let piloto;
 try{
  assert.equal((await c.query('SELECT current_database() AS nome')).rows[0].nome,'bb_multiloja_homologacao');
  await c.query('BEGIN');
  await prepararRole(c);
  // LOGIN exclusivo de teste, sem outra associação de papel.
  await c.query("CREATE ROLE bb_piloto_test LOGIN PASSWORD 'test-only-piloto' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION IN ROLE "+ROLE);
  const schemas={
   faturamento_periodos:'data_inicio date,tipo_periodo text,fat_bruto numeric,fat_liquido numeric,descontos numeric,total_pessoas integer,ticket_medio numeric',
   metas:'mes text,faturamento_meta numeric,meta_perda_pct numeric,meta_retiradas numeric',
   dre_sessoes:'mes_ref text,res_receitas numeric,res_despesas numeric,res_final numeric,atualizado_em timestamptz',
   boletos:'status text,vencimento date,valor numeric',
   perdas:'mes text,dt_perda date,valor_perda numeric',
   validade_items:'status text,data_validade date,peso_total_kg numeric,preco_custo numeric',
   movimentos_estoque:'tipo_movimento text,data_movimento timestamptz,produto_codigo text,observacao text,quantidade numeric'
  };
  for(const t of TABELAS){
   await c.query('CREATE TABLE public.'+t+' (id serial PRIMARY KEY, loja_id integer NOT NULL,'+schemas[t]+')');
   await c.query('ALTER TABLE public.'+t+' ENABLE ROW LEVEL SECURITY');
   await c.query('ALTER TABLE public.'+t+' FORCE ROW LEVEL SECURITY');
   // A política restritiva precisa funcionar apesar da permissiva ampla.
   await c.query('CREATE POLICY legada ON public.'+t+' USING (true) WITH CHECK (true)');
   await protegerTabela(c,'public',t);
  }
  for(const [id,fat] of [[1,100],[2,250]]){
   await c.query("INSERT INTO faturamento_periodos(loja_id,data_inicio,tipo_periodo,fat_bruto,fat_liquido,descontos,total_pessoas,ticket_medio) VALUES($1,'2026-12-10','dia',$2,$2,0,1,$2)",[id,fat]);
   await c.query("INSERT INTO metas(loja_id,mes,faturamento_meta,meta_perda_pct) VALUES($1,'12/2026',$2,2)",[id,fat*2]);
   await c.query("INSERT INTO dre_sessoes(loja_id,mes_ref,res_receitas,res_despesas,res_final,atualizado_em) VALUES($1,'12/2026',$2,0,$2,NOW())",[id,fat]);
   await c.query("INSERT INTO perdas(loja_id,mes,dt_perda,valor_perda) VALUES($1,'12/2026','2026-12-10',$2)",[id,fat/10]);
   await c.query("INSERT INTO movimentos_estoque(loja_id,tipo_movimento,data_movimento,produto_codigo,observacao,quantidade) VALUES($1,'VENDA_ANALYTICS','2026-12-10','A',$2,-1)",[id,'Loja '+id]);
  }
  await c.query('COMMIT');
  const op=new URL(url.href);op.username='bb_piloto_test';op.password='test-only-piloto';
  const acesso=criarAcessoOperacional({connectionString:op.href});
  piloto=criarPilotoGerencial({habilitado:true,criarAcesso:()=>acesso});
  let legado=0;
  const router=dashboard({query(){legado++;throw Error('fallback proibido');}},{piloto});
  // Handler real, contexto autenticado simulado; autenticação HTTP não está sendo testada aqui.
  const handler=router.stack.find(l=>l.route?.path==='/gerencial').route.stack.at(-1).handle;
  const chamar=async(id,perfil='admin')=>{
   const res={code:200,status(n){this.code=n;return this;},json(body){this.body=body;return this;}};
   await handler({user:{lojaId:id,perfil},query:{mes:'12/2026'}},res);return res;
  };
  const [v,i]=await Promise.all([chamar(1),chamar(2)]);
  assert.equal(v.code,200);assert.equal(i.code,200);
  assert.equal(v.body.data.faturamento.realizado,100);assert.equal(i.body.data.faturamento.realizado,250);
  assert.equal(v.body.data.dre.resultado,100);assert.equal(i.body.data.dre.resultado,250);
  assert.equal(v.body.data.perdas.total_mes,10);assert.equal(i.body.data.perdas.total_mes,25);
  assert.equal(v.body.data.top_produtos[0].nome,'Loja 1');assert.equal(i.body.data.top_produtos[0].nome,'Loja 2');
  assert.equal((await chamar(3)).body.data.faturamento.realizado,0);
  assert.deepEqual((await chamar(1,'gestor')).body.data.dre,{restrito:true});
  await assert.rejects(acesso.executarLeitura(1,db=>db.query("UPDATE metas SET faturamento_meta=0")),e=>e.code==='25006');
  await c.query('DROP POLICY bb_runtime_loja_restritiva ON public.metas');
  const falha=await chamar(1);assert.equal(falha.code,503);assert.equal(falha.body.ok,false);
  assert.equal(legado,0);
  console.log('[dashboard-piloto] isolamento, login real, transação somente leitura e falha sem fallback aprovados');
 }finally{if(piloto)await piloto.encerrar();await c.end();}
})().catch(e=>{console.error('[dashboard-piloto]',e);process.exitCode=1;});
