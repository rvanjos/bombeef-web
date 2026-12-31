'use strict';
// Preparação explícita de um papel operacional. Não é chamada pelo servidor.
// A role é NOLOGIN; uma identidade LOGIN separada e sem privilégios elevados
// deverá herdar SOMENTE esta role após homologação.
const ROLE='bb_app_operacional';
const POLICY='bb_runtime_loja_restritiva';
const ident=v=>{if(typeof v!=='string'||!/^[a-z_][a-z0-9_]*$/.test(v))throw Error('Identificador inválido');return '"'+v+'"';};
const cond="current_setting('app.bb_system',true)='0' AND loja_id = NULLIF(current_setting('app.loja_id',true),'')::integer";
async function prepararRole(c){
 const {rows}=await c.query('SELECT rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication,rolcanlogin FROM pg_roles WHERE rolname=$1',[ROLE]);
 if(!rows.length)await c.query('CREATE ROLE '+ident(ROLE)+' NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION');
 else if(['rolsuper','rolbypassrls','rolcreaterole','rolcreatedb','rolreplication','rolcanlogin'].some(k=>rows[0][k]))throw Error('Papel operacional existente incompatível; revisão manual necessária');
 const m=await c.query('SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=$1',[ROLE]);
 if(m.rows.length)throw Error('Papel operacional herda outras permissões; revisão necessária');
}
async function protegerTabela(c,schema,tabela){
 const nome=ident(schema)+'.'+ident(tabela),role=ident(ROLE);
 const {rows:[m]}=await c.query(`
 SELECT c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,
   a.attnotnull AS not_null,pg_get_userbyid(c.relowner) AS dono,
   EXISTS(SELECT 1 FROM pg_policies p WHERE p.schemaname=$1 AND p.tablename=$2 AND p.permissive='PERMISSIVE') AS permissiva
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='loja_id' AND NOT a.attisdropped
 WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r'`,[schema,tabela]);
 if(!m||!m.not_null||!m.rls||!m.force_rls||!m.permissiva||m.dono===ROLE)throw Error('Tabela não homologável: '+nome);
 // Não remove políticas legadas; a política RESTRICTIVE é um AND obrigatório.
 await c.query('DROP POLICY IF EXISTS '+ident(POLICY)+' ON '+nome);
 await c.query('CREATE POLICY '+ident(POLICY)+' ON '+nome+' AS RESTRICTIVE FOR ALL TO '+role+' USING ('+cond+') WITH CHECK ('+cond+')');
 await c.query('GRANT USAGE ON SCHEMA '+ident(schema)+' TO '+role);
 await c.query('GRANT SELECT, INSERT, UPDATE, DELETE ON '+nome+' TO '+role);
 const {rows:seqs}=await c.query(`
 SELECT ns.nspname AS esquema,s.relname AS sequencia
 FROM pg_depend d JOIN pg_class s ON s.oid=d.objid AND s.relkind='S'
 JOIN pg_namespace ns ON ns.oid=s.relnamespace
 JOIN pg_class t ON t.oid=d.refobjid JOIN pg_namespace nt ON nt.oid=t.relnamespace
 WHERE nt.nspname=$1 AND t.relname=$2 AND d.deptype IN ('a','i')`,[schema,tabela]);
 for(const q of seqs)await c.query('GRANT USAGE, SELECT ON SEQUENCE '+ident(q.esquema)+'.'+ident(q.sequencia)+' TO '+role);
}
async function verificarLoginRestrito(c){
 const {rows:[r]}=await c.query(`
 SELECT current_user AS papel,session_user AS login,
 r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication,
 pg_has_role(current_user,$1,'USAGE') AS membro_operacional
 FROM pg_roles r WHERE r.rolname=current_user`,[ROLE]);
 if(!r||r.papel!==r.login||!r.membro_operacional||['rolsuper','rolbypassrls','rolcreaterole','rolcreatedb','rolreplication'].some(k=>r[k]))throw Error('Conexão operacional privilegiada ou papel não autorizado');
 const {rows:outras}=await c.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member WHERE u.rolname=current_user AND r.rolname<>$1`,[ROLE]);
 if(outras.length)throw Error('Login operacional possui outras associações de papel');
 const {rows:donos}=await c.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND pg_get_userbyid(c.relowner) IN (current_user,$1) LIMIT 1`,[ROLE]);
 if(donos.length)throw Error('Login operacional não pode ser dono de objetos públicos');
 return r.papel;
}
module.exports={ROLE,POLICY,prepararRole,protegerTabela,verificarLoginRestrito};
