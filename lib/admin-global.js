'use strict';
// Autorização central independente do perfil do vínculo.
// Durante a transição, somente administradores legados vinculados à matriz
// mantêm a autorização. A lista explícita é configurada fora da API.
function idsGlobais(valor=process.env.BB_ADMIN_GLOBAL_IDS){
 if(valor===undefined)return null;
 const partes=String(valor).split(',').map(x=>x.trim());
 if(!partes.length||partes.some(x=>!/^\d+$/.test(x)||!Number.isSafeInteger(Number(x))||Number(x)<=0))return new Set();
 return new Set(partes.map(Number));
}
async function possuiAdminGlobal(pool,id){
 id=Number(id);if(!Number.isSafeInteger(id)||id<=0)return false;
 const ids=idsGlobais();
 if(ids&&!ids.has(id))return false;
 const {rows}=await pool.query(`SELECT u.id FROM usuarios u JOIN usuario_lojas ul ON ul.usuario_id=u.id
 JOIN lojas l ON l.id=ul.loja_id
 WHERE u.id=$1 AND u.ativo=true AND ul.ativo=true AND ul.perfil='admin' AND l.codigo='valinhos' AND l.ativa=true
 AND ($2::boolean OR u.perfil='admin') LIMIT 1`,[id,ids!==null]);
 return rows.length>0;
}
function exigirAdminGlobal(pool){
 return async(req,res,next)=>{
  try{
   if(!await possuiAdminGlobal(pool,req.user.id))return res.status(403).json({ok:false,erro:'Esta operação exige administrador geral do sistema'});
   return next();
  }catch(_){return res.status(503).json({ok:false,erro:'Não foi possível validar a permissão administrativa'});}
 };
}
module.exports={idsGlobais,possuiAdminGlobal,exigirAdminGlobal};
