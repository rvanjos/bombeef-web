'use strict';
// Pool independente da conexão de migração. Sem fallback para DATABASE_URL.
// A operação é sempre transacional, com contexto LOCAL descartado pelo PostgreSQL.
const {verificarLoginRestrito}=require('./multiloja-runtime');
function criarAcessoOperacional({connectionString=process.env.DATABASE_URL_OPERACIONAL,PoolClass,verificar=verificarLoginRestrito}={}){
 if(!connectionString)throw Error('DATABASE_URL_OPERACIONAL obrigatória');
 const P=PoolClass||require('pg').Pool;
 const pool=new P({connectionString,max:8,connectionTimeoutMillis:10000,idleTimeoutMillis:10000});
 async function executar(lojaId,fn,somenteLeitura=false){
  if(!Number.isSafeInteger(lojaId)||lojaId<=0||typeof fn!=='function')throw Error('Contexto de loja explícito obrigatório');
  const c=await pool.connect();let iniciou=false,descartar=false,ativo=false;
  try{
   await verificar(c);
   await c.query(somenteLeitura?'BEGIN READ ONLY':'BEGIN');iniciou=true;
   await c.query("SELECT set_config('app.loja_id',$1,true),set_config('app.bb_system','0',true)",[String(lojaId)]);
   ativo=true;
   // Não fornece conexão administrativa nem permite reaproveitar o client após a transação.
   const db=Object.freeze({query:(...args)=>{if(!ativo)throw Error('Transação operacional encerrada');return c.query(...args);}});
   const resultado=await fn(db);
   ativo=false;
   await c.query('COMMIT');iniciou=false;
   return resultado;
  }catch(e){
   ativo=false;
   if(iniciou){try{await c.query('ROLLBACK');}catch(_){descartar=true;}}else descartar=true;
   throw e;
  }finally{ativo=false;c.release(descartar);}
 }
 return Object.freeze({executar:(id,fn)=>executar(id,fn),executarLeitura:(id,fn)=>executar(id,fn,true),encerrar:()=>pool.end()});
}
module.exports={criarAcessoOperacional};
