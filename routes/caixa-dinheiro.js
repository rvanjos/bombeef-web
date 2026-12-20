'use strict';
const express=require('express');
const autenticar=require('../middleware/auth');
const {executarComoSistema}=require('../lib/tenant-context');

const erro=(status,message)=>Object.assign(new Error(message),{status});
const fuso='America/Sao_Paulo';
const calendario=new Intl.DateTimeFormat('pt-BR',{timeZone:fuso,year:'numeric',month:'2-digit',day:'2-digit'});
function hoje(){
  const p=Object.fromEntries(calendario.formatToParts(new Date()).map(x=>[x.type,x.value]));
  return p.year+'-'+p.month+'-'+p.day;
}
function data(v){
  const d=new Date(v+'T00:00:00Z');
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(+d)||d.toISOString().slice(0,10)!==v||v>hoje())
    throw erro(400,'Informe uma data válida até hoje.');
  return v;
}
function centavos(v,min=0){
  if(!Number.isSafeInteger(v)||v<min||v>100000000)throw erro(400,'Confira os valores informados.');
  return v;
}
function texto(v,max=400){return typeof v==='string'?v.trim().slice(0,max):'';}
const escritorio=u=>['admin','gerente_operacional'].includes(u.perfil);
const tiposEscritorio=['inicio_escritorio','recebimento','saida_escritorio','conferencia_escritorio','config'];
const tiposCaixa=['abertura','contagem','sangria','fechamento'];

const schema=`
CREATE TABLE IF NOT EXISTS caixa_dinheiro_eventos (
 id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL REFERENCES lojas(id), dia DATE NOT NULL,
 tipo TEXT NOT NULL CHECK (tipo IN ('abertura','contagem','sangria','recebimento','fechamento','inicio_escritorio','saida_escritorio','conferencia_escritorio','config')),
 valor INTEGER NOT NULL CHECK(valor>=0), usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
 origem_id INTEGER, chave UUID NOT NULL, detalhes JSONB NOT NULL DEFAULT '{}', criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(loja_id,id), UNIQUE(loja_id,chave),
 FOREIGN KEY (loja_id,origem_id) REFERENCES caixa_dinheiro_eventos(loja_id,id)
);
CREATE INDEX IF NOT EXISTS caixa_dinheiro_dia ON caixa_dinheiro_eventos(loja_id,dia,id);
CREATE UNIQUE INDEX IF NOT EXISTS caixa_dinheiro_turno ON caixa_dinheiro_eventos(loja_id,dia,tipo) WHERE tipo IN ('abertura','fechamento');
CREATE UNIQUE INDEX IF NOT EXISTS caixa_dinheiro_entrada ON caixa_dinheiro_eventos(loja_id,origem_id) WHERE tipo='recebimento';
CREATE UNIQUE INDEX IF NOT EXISTS caixa_dinheiro_inicio ON caixa_dinheiro_eventos(loja_id) WHERE tipo='inicio_escritorio';
ALTER TABLE caixa_dinheiro_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE caixa_dinheiro_eventos FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='caixa_dinheiro_eventos' AND policyname='caixa_dinheiro_loja') THEN
 CREATE POLICY caixa_dinheiro_loja ON caixa_dinheiro_eventos
 USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
 WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
 END IF;
END $$;
`;
const saldoSQL=`SELECT COALESCE(SUM(CASE WHEN tipo='saida_escritorio' THEN -valor ELSE valor END),0) AS saldo,
  COUNT(*) FILTER(WHERE tipo='inicio_escritorio') AS inicializado
  FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND tipo IN ('inicio_escritorio','recebimento','saida_escritorio')`;
const pendSQL=`FROM caixa_dinheiro_eventos s
 LEFT JOIN caixa_dinheiro_eventos e ON e.loja_id=s.loja_id AND e.origem_id=s.id AND e.tipo='recebimento'
 LEFT JOIN usuarios u ON u.id=s.usuario_id LEFT JOIN usuarios v ON v.id=e.usuario_id
 WHERE s.loja_id=$1 AND s.tipo='sangria'`;
async function consultar(c,u,dia){
  const id=u.lojaId,pode=escritorio(u);
  const {rows:eventos}=await c.query(`SELECT c.id,c.tipo,c.valor,c.detalhes,c.criado_em,c.origem_id,u.nome
    FROM caixa_dinheiro_eventos c JOIN usuarios u ON u.id=c.usuario_id
    WHERE c.loja_id=$1 AND c.dia=$2 AND c.tipo=ANY($3) ORDER BY c.id DESC`,
    [id,dia,pode?[...tiposCaixa,...tiposEscritorio]:tiposCaixa]);
  const {rows:sangrias}=await c.query(`SELECT s.id,s.dia::text,s.valor,s.criado_em,s.detalhes,u.nome,
    e.valor AS recebido,e.detalhes AS conferido,e.criado_em AS recebido_em,v.nome AS recebido_por
    ${pendSQL} AND (s.dia=$2 OR e.id IS NULL) ORDER BY s.id DESC`,[id,dia]);
  const {rows:abertos}=await c.query(`SELECT a.dia::text FROM caixa_dinheiro_eventos a WHERE a.loja_id=$1 AND a.tipo='abertura'
    AND a.dia<$2 AND NOT EXISTS(SELECT 1 FROM caixa_dinheiro_eventos f WHERE f.loja_id=a.loja_id AND f.dia=a.dia AND f.tipo='fechamento')
    ORDER BY a.dia DESC`,[id,hoje()]);
  const {rows:[cfg]}=await c.query("SELECT valor,detalhes FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND tipo='config' ORDER BY id DESC LIMIT 1",[id]);
  const {rows:[saldo]}=pode?await c.query(saldoSQL,[id]):{rows:[]};
  return {dia,hoje:hoje(),eventos,sangrias,abertos,config:cfg||null,escritorio:pode,saldo:saldo||null};
}
async function registrar(pool,u,b){
  const tipo=b.tipo,id=u.lojaId,chave=b.chave;
  if(![...tiposCaixa,...tiposEscritorio].includes(tipo))throw erro(400,'Movimento inválido.');
  if(tiposEscritorio.includes(tipo)&&!escritorio(u))throw erro(403,'Somente a gerência pode registrar movimentos do escritório.');
  if(typeof chave!=='string'||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(chave))
    throw erro(400,'Identificador inválido. Atualize a página.');
  const dia=data(b.dia), valor=centavos(b.valor), atual=hoje();
  if(dia!==atual&&tipo!=='fechamento')throw erro(400,'Registre este movimento na data de hoje.');
  const c=await pool.connect();
  try{
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(682419,$1::integer)',[id]);
    const {rows:[anterior]}=await c.query('SELECT id,tipo,usuario_id FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND chave=$2',[id,chave]);
    if(anterior){
      if(anterior.usuario_id!==u.id||anterior.tipo!==tipo)throw erro(409,'Esse registro já foi utilizado.');
      await c.query('COMMIT');return {id:anterior.id,repetido:true};
    }
    const detalhes={observacao:texto(b.observacao)};
    let origem=null;
    if(tiposCaixa.includes(tipo)){
      const {rows:turno}=await c.query(`SELECT tipo,valor FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND dia=$2
        AND tipo IN ('abertura','sangria','fechamento')`,[id,dia]);
      const abertura=turno.find(x=>x.tipo==='abertura');
      if(tipo==='abertura'&&abertura)throw erro(409,'O caixa desse dia já foi aberto.');
      if(tipo!=='abertura'&&(!abertura||turno.some(x=>x.tipo==='fechamento')))throw erro(409,'O caixa do dia precisa estar aberto.');
      if(tipo==='sangria'){
        centavos(valor,1);
        detalhes.referencia=texto(b.referencia,120);
        if(!detalhes.referencia)throw erro(400,'Informe a referência da sangria no PDV.');
        detalhes.motivo=texto(b.motivo,80);
        if(!['Limite atingido','Notas altas','Outro'].includes(detalhes.motivo))throw erro(400,'Selecione o motivo da sangria.');
        const duplicada=await c.query(`SELECT 1 FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND dia=$2 AND tipo='sangria' AND lower(detalhes->>'referencia')=lower($3)`,[id,dia,detalhes.referencia]);
        if(duplicada.rows.length)throw erro(409,'Já existe uma sangria com essa referência neste dia.');
      }
      if(['contagem','fechamento'].includes(tipo)){
        detalhes.liquido=centavos(b.liquido,-100000000);
        detalhes.notas=b.notas;
        if(!Number.isSafeInteger(detalhes.notas)||detalhes.notas<0||detalhes.notas>10000)throw erro(400,'Informe a quantidade de notas altas.');
        detalhes.esperado=abertura.valor+detalhes.liquido-turno.filter(x=>x.tipo==='sangria').reduce((s,x)=>s+x.valor,0);
        detalhes.diferenca=valor-detalhes.esperado;
        if(tipo==='fechamento'){
          detalhes.troco=centavos(b.troco);
          if(detalhes.troco>valor)throw erro(400,'O troco reservado não pode superar o dinheiro contado.');
          if(detalhes.diferenca!==0&&!detalhes.observacao)throw erro(400,'Registre uma observação sobre a diferença de caixa.');
          if(detalhes.troco!==valor&&!detalhes.observacao)throw erro(400,'Descreva o destino do valor contado além do troco ou registre a sangria antes de fechar.');
        }
      }
    }else if(tipo==='config'){
      centavos(valor,1);
      detalhes.notaMinima=centavos(b.notaMinima,1);
    }else{
      const {rows:[s]}=await c.query(saldoSQL,[id]);
      if(tipo==='inicio_escritorio'){
        if(Number(s.inicializado))throw erro(409,'O saldo inicial do escritório já foi registrado.');
      }else if(!Number(s.inicializado))throw erro(409,'Registre primeiro o saldo inicial do escritório.');
      if(tipo==='recebimento'){
        origem=b.origem;
        if(!Number.isSafeInteger(origem)||origem<=0||origem>2147483647)throw erro(400,'Selecione uma sangria.');
        const {rows:[linha]}=await c.query(`SELECT s.valor,e.id AS recebido ${pendSQL} AND s.id=$2`,[id,origem]);
        if(!linha)throw erro(404,'Sangria não encontrada nesta loja.');
        if(linha.recebido)throw erro(409,'A chegada desta sangria já foi conferida.');
        detalhes.diferenca=valor-linha.valor;
        if(detalhes.diferenca!==0&&!detalhes.observacao)throw erro(400,'Explique a diferença entre a saída e o valor contado no escritório.');
      }
      if(tipo==='saida_escritorio'){
        centavos(valor,1);
        detalhes.destino=texto(b.destino,180);
        detalhes.motivo=texto(b.motivo,180);
        detalhes.retiradoPor=texto(b.retiradoPor,180);
        if(!detalhes.destino||!detalhes.motivo||!detalhes.retiradoPor)throw erro(400,'Informe quem retirou o dinheiro, a finalidade e o destino.');
        if(valor>Number(s.saldo))throw erro(409,'Não há saldo suficiente no escritório.');
        detalhes.referencia=texto(b.referencia,120);
      }
      if(tipo==='conferencia_escritorio'){
        detalhes.esperado=Number(s.saldo);
        detalhes.diferenca=valor-detalhes.esperado;
        if(detalhes.diferenca!==0&&!detalhes.observacao)throw erro(400,'Explique a diferença na conferência do escritório.');
      }
    }
    const {rows:[evento]}=await c.query(`INSERT INTO caixa_dinheiro_eventos(loja_id,dia,tipo,valor,usuario_id,origem_id,chave,detalhes)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,[id,dia,tipo,valor,u.id,origem,chave,JSON.stringify(detalhes)]);
    await c.query('COMMIT');return evento;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

module.exports=function(pool){
  const r=express.Router();
  const pronto=executarComoSistema(()=>pool.query(schema)).then(()=>{console.info('[caixa-dinheiro] histórico por loja disponível');return true;}).catch(e=>{console.error('[caixa-dinheiro] inicialização:',e.message);return false;});
  r.use(autenticar(['admin','gerente_operacional','caixa','operador','gestor']));
  const responder=fn=>async(req,res)=>{
    if(!await pronto)return res.status(503).json({ok:false,erro:'Controle de dinheiro indisponível.'});
    try{const data=await fn(req);res.json({ok:true,data,repetido:data.repetido===true});}
    catch(e){
      if(!e.status)console.error('[caixa-dinheiro]',e.code||e.message);
      res.status(e.status||500).json({ok:false,validacao:Boolean(e.status),erro:e.status?e.message:'Não foi possível concluir a operação.'});
    }
  };
  r.get('/',responder(req=>consultar(pool,req.user,data(req.query.dia||hoje()))));
  r.post('/',responder(req=>registrar(pool,req.user,req.body||{})));
  return r;
};
module.exports.registrar=registrar;
