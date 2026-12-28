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
const denominacoes=[20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1];
function validarContagem(c,valor){
  if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==denominacoes.length||!denominacoes.every(d=>Object.hasOwn(c,d)&&Number.isSafeInteger(c[d])&&c[d]>=0&&c[d]<=10000))throw erro(400,'Contagem de cédulas e moedas inválida.');
  if(denominacoes.reduce((s,d)=>s+d*c[d],0)!==valor)throw erro(400,'O total das cédulas e moedas não corresponde ao valor contado.');
  return c;
}
function texto(v,max=400){return typeof v==='string'?v.trim().slice(0,max):'';}
const escritorio=u=>['admin','gerente_operacional'].includes(u.perfil);
const tiposEscritorio=['inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio','conferencia_escritorio','config'];
const tiposCaixa=['abertura','ajuste_troco','contagem','sangria','fechamento'];
const retroativo=(u,dia,atual)=>u.perfil==='admin'&&atual.startsWith('2026-12-')&&dia.startsWith('2026-12-')&&dia<atual;

const schema=`
CREATE TABLE IF NOT EXISTS caixa_dinheiro_eventos (
 id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL REFERENCES lojas(id), dia DATE NOT NULL,
 tipo TEXT NOT NULL,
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
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='caixa_dinheiro_eventos'::regclass AND conname IN ('caixa_dinheiro_eventos_tipo_v2','caixa_dinheiro_eventos_tipo_v3')) THEN
   ALTER TABLE caixa_dinheiro_eventos ADD CONSTRAINT caixa_dinheiro_eventos_tipo_v2
     CHECK (tipo IN ('abertura','ajuste_troco','contagem','sangria','recebimento','fechamento','inicio_escritorio','saida_escritorio','conferencia_escritorio','config'));
   ALTER TABLE caixa_dinheiro_eventos DROP CONSTRAINT IF EXISTS caixa_dinheiro_eventos_tipo_check;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='caixa_dinheiro_eventos'::regclass AND conname='caixa_dinheiro_eventos_tipo_v3') THEN
   ALTER TABLE caixa_dinheiro_eventos ADD CONSTRAINT caixa_dinheiro_eventos_tipo_v3 CHECK (tipo IN ('abertura','ajuste_troco','contagem','sangria','recebimento','fechamento','inicio_escritorio','entrada_escritorio','saida_escritorio','conferencia_escritorio','config'));
 END IF;
 ALTER TABLE caixa_dinheiro_eventos DROP CONSTRAINT IF EXISTS caixa_dinheiro_eventos_tipo_v2;
 IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='caixa_dinheiro_eventos' AND policyname='caixa_dinheiro_loja') THEN
 CREATE POLICY caixa_dinheiro_loja ON caixa_dinheiro_eventos
 USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
 WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
 END IF;
END $$;
`;
const schemaCorrecoes=`
CREATE TABLE IF NOT EXISTS caixa_contagem_cega (loja_id INTEGER NOT NULL REFERENCES lojas(id), dia DATE NOT NULL, valor INTEGER NOT NULL CHECK(valor>=0), denominacoes JSONB, usuario_id INTEGER NOT NULL REFERENCES usuarios(id), criado_em TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(loja_id,dia));
ALTER TABLE caixa_contagem_cega ENABLE ROW LEVEL SECURITY;
ALTER TABLE caixa_contagem_cega FORCE ROW LEVEL SECURITY;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='caixa_contagem_cega' AND policyname='caixa_cega_loja') THEN CREATE POLICY caixa_cega_loja ON caixa_contagem_cega USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int) WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int); END IF; END $$;

CREATE TABLE IF NOT EXISTS caixa_dinheiro_correcoes (
 id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL, evento_id INTEGER NOT NULL,
 anterior JSONB NOT NULL, proposta JSONB NOT NULL, justificativa TEXT NOT NULL,
 solicitante INTEGER NOT NULL REFERENCES usuarios(id), criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
 status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente','aprovada','rejeitada')),
 decisor INTEGER REFERENCES usuarios(id), decidido_em TIMESTAMPTZ,
 FOREIGN KEY(loja_id,evento_id) REFERENCES caixa_dinheiro_eventos(loja_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS caixa_correcao_pendente ON caixa_dinheiro_correcoes(loja_id,evento_id) WHERE status='pendente';
ALTER TABLE caixa_dinheiro_correcoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE caixa_dinheiro_correcoes FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='caixa_dinheiro_correcoes' AND policyname='caixa_correcao_loja') THEN
 CREATE POLICY caixa_correcao_loja ON caixa_dinheiro_correcoes USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int) WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
 END IF;
END $$;
`;
const corrigiveis=['abertura','contagem','sangria','fechamento','inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio','conferencia_escritorio'];
function propostaCorrecao(e,b){
 const valor=centavos(b.valor), detalhes={...e.detalhes};
 if(['sangria','entrada_escritorio','saida_escritorio'].includes(e.tipo))centavos(valor,1);
 if(e.tipo==='fechamento'){detalhes.troco=centavos(b.troco);if(detalhes.troco>valor)throw erro(400,'Troco superior à contagem.');}
 if(['contagem','fechamento'].includes(e.tipo))detalhes.liquido=centavos(b.liquido,-100000000);
 if(valor!==e.valor)delete detalhes.denominacoes;
 return {valor,detalhes};
}
async function correcoes(pool,u,b,decidir=false){
 if(!escritorio(u)||decidir&&u.perfil!=='admin')throw erro(403,'Sem permissão.');
 const id=u.lojaId,c=await pool.connect();
 try{
 await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(682419,$1::integer)',[id]);
 if(!decidir){
 const motivo=texto(b.justificativa);if(!motivo)throw erro(400,'Informe a justificativa.');
 const {rows:[e]}=await c.query('SELECT * FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND id=$2',[id,b.evento]);
 if(!e||!corrigiveis.includes(e.tipo))throw erro(404,'Registro não disponível para correção.');
 if(e.detalhes.reservaMoedas)throw erro(409,'Transferências da reserva exigem estorno vinculado; não altere apenas um dos saldos.');
 const p=propostaCorrecao(e,b);
 const {rows:[r]}=await c.query('INSERT INTO caixa_dinheiro_correcoes(loja_id,evento_id,anterior,proposta,justificativa,solicitante) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[id,e.id,JSON.stringify({valor:e.valor,detalhes:e.detalhes}),JSON.stringify(p),motivo,u.id]);
 await c.query('COMMIT');return r;
 }
 const {rows:[r]}=await c.query("SELECT * FROM caixa_dinheiro_correcoes WHERE loja_id=$1 AND id=$2 AND status='pendente' FOR UPDATE",[id,b.id]);
 if(!r)throw erro(409,'Solicitação não está pendente.');
 if(!['aprovada','rejeitada'].includes(b.status))throw erro(400,'Decisão inválida.');
 if(b.status==='aprovada'){
 const {rows:[e]}=await c.query('SELECT * FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND id=$2',[id,r.evento_id]);
 if(e.valor!==r.anterior.valor||JSON.stringify(e.detalhes)!==JSON.stringify(r.anterior.detalhes))throw erro(409,'Registro mudou. Rejeite e solicite novamente.');
 const p=r.proposta;
 if(['abertura','fechamento'].includes(e.tipo)){
 const {rows:[aj]}=await c.query("SELECT id FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND origem_id=$2 AND tipo='ajuste_troco' LIMIT 1",[id,e.id]);
 if(aj)throw erro(409,'Registro possui ajuste anterior de troco; requer revisão específica.');
 }
 await c.query('UPDATE caixa_dinheiro_eventos SET valor=$3,detalhes=$4 WHERE loja_id=$1 AND id=$2',[id,e.id,p.valor,JSON.stringify(p.detalhes)]);
 const {rows:[saldo]}=await c.query(saldoSQL,[id]);if(Number(saldo.saldo)<0)throw erro(409,'Correção deixaria o escritório com saldo negativo.');
 await c.query(`UPDATE caixa_dinheiro_eventos t SET detalhes=t.detalhes||jsonb_build_object('esperado',x.esperado,'diferenca',t.valor-x.esperado,'trocoAbertura',x.troco)
 FROM (SELECT f.id,COALESCE((SELECT COALESCE((SELECT j.valor FROM caixa_dinheiro_eventos j WHERE j.loja_id=a.loja_id AND j.origem_id=a.id AND j.tipo='ajuste_troco' ORDER BY j.id DESC LIMIT 1),a.valor) FROM caixa_dinheiro_eventos a WHERE a.loja_id=f.loja_id AND a.dia=f.dia AND a.tipo='abertura'),0) AS troco,
 COALESCE((SELECT COALESCE((SELECT j.valor FROM caixa_dinheiro_eventos j WHERE j.loja_id=a.loja_id AND j.origem_id=a.id AND j.tipo='ajuste_troco' ORDER BY j.id DESC LIMIT 1),a.valor) FROM caixa_dinheiro_eventos a WHERE a.loja_id=f.loja_id AND a.dia=f.dia AND a.tipo='abertura'),0)+(f.detalhes->>'liquido')::int-COALESCE((SELECT SUM(s.valor) FROM caixa_dinheiro_eventos s WHERE s.loja_id=f.loja_id AND s.dia=f.dia AND s.tipo='sangria' AND s.id<f.id),0) AS esperado
 FROM caixa_dinheiro_eventos f WHERE f.loja_id=$1 AND f.dia=$2 AND f.tipo IN ('contagem','fechamento') AND f.detalhes ? 'liquido') x WHERE t.loja_id=$1 AND t.id=x.id`,[id,e.dia]);
 await c.query(`UPDATE caixa_dinheiro_eventos t SET detalhes=t.detalhes||jsonb_build_object('diferenca',t.valor-s.valor) FROM caixa_dinheiro_eventos s WHERE t.loja_id=$1 AND s.loja_id=t.loja_id AND t.tipo='recebimento' AND t.origem_id=s.id AND (t.id=$2 OR s.id=$2)`,[id,e.id]);
 await c.query(`WITH movimentos AS (SELECT id,valor,tipo, SUM(CASE WHEN tipo='saida_escritorio' THEN -valor ELSE valor END) OVER(ORDER BY id) AS saldo FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND tipo IN ('inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio')) UPDATE caixa_dinheiro_eventos e SET detalhes=e.detalhes||jsonb_build_object('saldoAtual',m.saldo,'saldoAnterior',m.saldo-CASE WHEN m.tipo='saida_escritorio' THEN -m.valor ELSE m.valor END) FROM movimentos m WHERE e.loja_id=$1 AND e.id=m.id`,[id]);
 }
 await c.query('UPDATE caixa_dinheiro_correcoes SET status=$3,decisor=$4,decidido_em=now() WHERE loja_id=$1 AND id=$2',[id,r.id,b.status,u.id]);
 await c.query('COMMIT');return {id:r.id};
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')throw erro(409,'Já existe uma correção pendente para este registro.');throw e;}finally{c.release();}
}
const saldoSQL=`SELECT COALESCE(SUM(CASE WHEN tipo='saida_escritorio' THEN -valor ELSE valor END),0) AS saldo,
  COUNT(*) FILTER(WHERE tipo='inicio_escritorio') AS inicializado
  FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND tipo IN ('inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio')`;
const pendSQL=`FROM caixa_dinheiro_eventos s
 LEFT JOIN caixa_dinheiro_eventos e ON e.loja_id=s.loja_id AND e.origem_id=s.id AND e.tipo='recebimento'
 LEFT JOIN usuarios u ON u.id=s.usuario_id LEFT JOIN usuarios v ON v.id=e.usuario_id
 WHERE s.loja_id=$1 AND s.tipo='sangria'`;
async function gravarCega(pool,u,b){
 const dia=data(b.dia),valor=centavos(b.valor),id=u.lojaId;
 const notas=b.denominacoes===undefined?null:validarContagem(b.denominacoes,valor);
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(682419,$1::integer)',[id]);
 const {rows}=await c.query("SELECT tipo FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND dia=$2 AND tipo IN ('abertura','fechamento')",[id,dia]);
 if(!rows.some(x=>x.tipo==='abertura')||rows.some(x=>x.tipo==='fechamento'))throw erro(409,'Caixa precisa estar aberto.');
 await c.query('INSERT INTO caixa_contagem_cega(loja_id,dia,valor,denominacoes,usuario_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(loja_id,dia) DO NOTHING',[id,dia,valor,notas?JSON.stringify(notas):null,u.id]);
 const {rows:[r]}=await c.query('SELECT valor,denominacoes,usuario_id FROM caixa_contagem_cega WHERE loja_id=$1 AND dia=$2',[id,dia]);
 if(r.valor!==valor||r.usuario_id!==u.id)throw erro(409,'Contagem já registrada. Atualize a tela.');
 await c.query('COMMIT');return r;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
// Fonte única: relatório de formas de pagamento já importado no faturamento.
async function vendasDinheiroXMenu(c,id,dia){
 const {rows}=await c.query(`SELECT id, pagamentos->>'dinheiro' AS dinheiro, atualizado_em
 FROM faturamento_periodos WHERE loja_id=$1 AND data_inicio=$2 AND data_fim=$2
 AND tipo_periodo='dia' AND jsonb_typeof(pagamentos->'dinheiro')='number' ORDER BY id LIMIT 2`,[id,dia]);
 if(rows.length!==1)return null;
 const r=rows[0],valor=Math.round(Number(r.dinheiro)*100);
 if(!Number.isSafeInteger(valor)||Math.abs(valor)>100000000)return null;
 return {id:r.id,valor,atualizado_em:r.atualizado_em};
}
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
  const {rows:pedidos}=pode?await c.query(`SELECT p.*,e.tipo,e.dia::text,u.nome FROM caixa_dinheiro_correcoes p JOIN caixa_dinheiro_eventos e ON e.loja_id=p.loja_id AND e.id=p.evento_id JOIN usuarios u ON u.id=p.solicitante WHERE p.loja_id=$1 AND (p.status='pendente' OR e.dia=$2) ORDER BY p.id DESC`,[id,dia]):{rows:[]};
  const {rows:[cega]}=await c.query('SELECT valor,denominacoes,usuario_id,criado_em FROM caixa_contagem_cega WHERE loja_id=$1 AND dia=$2',[id,dia]);
  const xmenu=cega?await vendasDinheiroXMenu(c,id,dia):null;
  return {xmenu,cega:cega||null,pedidos,aprova:u.perfil==='admin',dia,hoje:hoje(),eventos,sangrias,abertos,config:cfg||null,escritorio:pode,saldo:saldo||null,trocoRetroativo:retroativo(u,dia,hoje())};
}
async function historicoGerencial(c,u,q){
 if(!escritorio(u))throw erro(403,'Histórico restrito à gerência e administração.');
 const fim=data(q.fim||hoje()), inicio=data(q.inicio||fim.slice(0,8)+'01'), id=u.lojaId;
 if(inicio>fim||(Date.parse(fim)-Date.parse(inicio))/86400000>92)throw erro(400,'Selecione um período de até 93 dias.');
 const args=[id,inicio,fim];
 const {rows:eventos}=await c.query(`SELECT e.id,e.dia::text,e.tipo,e.valor,e.detalhes,e.criado_em,e.origem_id,e.usuario_id,u.nome
 FROM caixa_dinheiro_eventos e LEFT JOIN usuarios u ON u.id=e.usuario_id
 WHERE e.loja_id=$1 AND e.dia BETWEEN $2 AND $3 ORDER BY e.dia DESC,e.id DESC`,args);
 const {rows:cegas}=await c.query(`SELECT c.dia::text,c.valor,c.denominacoes,c.usuario_id,c.criado_em,u.nome
 FROM caixa_contagem_cega c LEFT JOIN usuarios u ON u.id=c.usuario_id
 WHERE c.loja_id=$1 AND c.dia BETWEEN $2 AND $3 ORDER BY c.dia DESC`,args);
 const {rows:pedidos}=await c.query(`SELECT p.*,e.tipo,e.dia::text,u.nome,v.nome AS decisor_nome
 FROM caixa_dinheiro_correcoes p JOIN caixa_dinheiro_eventos e ON e.loja_id=p.loja_id AND e.id=p.evento_id
 LEFT JOIN usuarios u ON u.id=p.solicitante LEFT JOIN usuarios v ON v.id=p.decisor
 WHERE p.loja_id=$1 AND (e.dia BETWEEN $2 AND $3 OR (p.criado_em AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 OR (p.decidido_em AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 OR p.status='pendente')
 ORDER BY p.id DESC`,args);
 const {rows:[saldo]}=await c.query(saldoSQL,[id]);
 const {rows:[anterior]}=await c.query(`SELECT COALESCE(SUM(CASE WHEN tipo='saida_escritorio' THEN -valor ELSE valor END),0) AS saldo,
 COUNT(*) FILTER(WHERE tipo='inicio_escritorio') AS inicializado FROM caixa_dinheiro_eventos
 WHERE loja_id=$1 AND dia<$2 AND tipo IN ('inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio')`,[id,inicio]);
 return {inicio,fim,eventos,cegas,pedidos,saldo,anterior,aprova:u.perfil==='admin'};
}
async function registrar(pool,u,b){
  const tipo=b.tipo,id=u.lojaId,chave=b.chave;
  if(![...tiposCaixa,...tiposEscritorio].includes(tipo))throw erro(400,'Movimento inválido.');
  if(tiposEscritorio.includes(tipo)&&!escritorio(u))throw erro(403,'Somente a gerência pode registrar movimentos do escritório.');
  if(typeof chave!=='string'||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(chave))
    throw erro(400,'Identificador inválido. Atualize a página.');
  const dia=data(b.dia), valor=centavos(b.valor), atual=hoje();
  const podeRetroativo=retroativo(u,dia,atual);
  if(tipo==='ajuste_troco'&&!podeRetroativo)
    throw erro(403,'Ajuste retroativo disponível somente para o administrador em dias anteriores de dezembro de 2026, até 31/12.');
  if(dia!==atual&&tipo!=='fechamento'&&!(podeRetroativo&&['abertura','ajuste_troco'].includes(tipo)))
    throw erro(400,'Registre este movimento na data de hoje.');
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
      const {rows:turno}=await c.query(`SELECT id,tipo,valor,origem_id,detalhes FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND dia=$2
        AND tipo IN ('abertura','ajuste_troco','sangria','fechamento') ORDER BY id DESC`,[id,dia]);
      const abertura=turno.find(x=>x.tipo==='abertura');
      if(tipo==='abertura'&&abertura)throw erro(409,'O caixa desse dia já foi aberto.');
      const fechamento=turno.find(x=>x.tipo==='fechamento');
      const ultimoAjuste=alvo=>alvo&&turno.find(x=>x.tipo==='ajuste_troco'&&x.origem_id===alvo.id);
      const trocoInicial=ultimoAjuste(abertura)?.valor??abertura?.valor;
      if(tipo==='abertura'&&dia!==atual&&!detalhes.observacao)
        throw erro(400,'Informe a referência do comprovante ou a justificativa do lançamento retroativo.');
      if(tipo==='ajuste_troco'){
        const alvo=b.alvo==='abertura'?abertura:b.alvo==='fechamento'?fechamento:null;
        if(!alvo)throw erro(404,'Não há registro de abertura ou fechamento para corrigir nesta data.');
        const anterior=ultimoAjuste(alvo)?.valor??(alvo.tipo==='abertura'?alvo.valor:alvo.detalhes.troco);
        if(!detalhes.observacao)throw erro(400,'Informe o motivo do ajuste ou a referência do comprovante.');
        if(!Number.isSafeInteger(b.valorAnterior)||b.valorAnterior!==anterior)
          throw erro(409,'O troco mudou desde a última consulta. Atualize a tela antes de registrar.');
        if(valor===anterior)throw erro(400,'O valor informado é igual ao troco atual.');
        if(alvo.tipo==='fechamento'&&valor>alvo.valor)throw erro(400,'O troco reservado não pode superar o dinheiro contado.');
        origem=alvo.id;detalhes.anterior=anterior;detalhes.alvo=alvo.tipo;
      }
      if(!['abertura','ajuste_troco'].includes(tipo)&&(!abertura||fechamento))throw erro(409,'O caixa do dia precisa estar aberto.');
      if(['sangria','contagem','ajuste_troco'].includes(tipo)){
        const {rows:[bloqueio]}=await c.query('SELECT valor FROM caixa_contagem_cega WHERE loja_id=$1 AND dia=$2',[id,dia]);
        if(bloqueio&&!fechamento)throw erro(409,'Contagem de fechamento já registrada. Conclua o fechamento.');
      }
      if(tipo==='sangria'){
        centavos(valor,1);
        detalhes.referencia=texto(b.referencia,120);
        if(!detalhes.referencia)throw erro(400,'Informe a referência da sangria no PDV.');
        detalhes.motivo=texto(b.motivo,80);
        if(!['Limite atingido','Notas altas','Outro'].includes(detalhes.motivo))throw erro(400,'Selecione o motivo da sangria.');
        const duplicada=await c.query(`SELECT 1 FROM caixa_dinheiro_eventos WHERE loja_id=$1 AND dia=$2 AND tipo='sangria' AND lower(detalhes->>'referencia')=lower($3)`,[id,dia,detalhes.referencia]);
        if(duplicada.rows.length)throw erro(409,'Já existe uma sangria com essa referência neste dia.');
      }
      if(tipo==='fechamento'){
        const {rows:[cega]}=await c.query('SELECT valor,denominacoes,usuario_id FROM caixa_contagem_cega WHERE loja_id=$1 AND dia=$2',[id,dia]);
        if(!cega||cega.valor!==valor)throw erro(409,'Registre a contagem cega antes de fechar. O valor contado não pode ser alterado.');
        if(cega.usuario_id!==u.id&&!escritorio(u))throw erro(403,'Contagem registrada por outro usuário.');
        detalhes.contagemCega=true;detalhes.contadoPor=cega.usuario_id;
        if(cega.denominacoes)detalhes.denominacoes=cega.denominacoes;
      }
      if(['contagem','fechamento'].includes(tipo)){
        detalhes.liquido=centavos(b.liquido,-100000000);
        if(tipo==='fechamento'&&b.fontePDV==='xmenu'){
          const x=await vendasDinheiroXMenu(c,id,dia);
          if(!x||x.id!==b.xmenuId||x.valor!==b.xmenuValor)throw erro(409,'Relatório XMenu indisponível ou alterado. Atualize a tela.');
          const ajuste=centavos(b.ajustePDV,-100000000);
          if(detalhes.liquido!==x.valor+ajuste)throw erro(400,'Movimento líquido não corresponde ao relatório e ao ajuste.');
          const motivo=texto(b.motivoPDV);
          if(ajuste!==0&&!motivo)throw erro(400,'Justifique o ajuste de movimento do PDV.');
          detalhes.xmenu={...x,ajuste,motivo};
        }
        detalhes.trocoAbertura=trocoInicial;
        detalhes.esperado=trocoInicial+detalhes.liquido-turno.filter(x=>x.tipo==='sangria').reduce((s,x)=>s+x.valor,0);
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
      if(tipo==='entrada_escritorio'){
        centavos(valor,1);
        detalhes.motivo=texto(b.motivo,180);
        if(!detalhes.motivo)throw erro(400,'Informe a origem do dinheiro recebido.');
        detalhes.referencia=texto(b.referencia,120);
      }
      if(['inicio_escritorio','entrada_escritorio','recebimento','saida_escritorio'].includes(tipo)){
        detalhes.saldoAnterior=Number(s.saldo);
        detalhes.saldoAtual=detalhes.saldoAnterior+(tipo==='saida_escritorio'?-valor:valor);
      }
      if(tipo==='saida_escritorio'){
        centavos(valor,1);
        detalhes.destino=texto(b.destino,180);
        detalhes.motivo=texto(b.motivo,180)||detalhes.destino;
        detalhes.retiradoPor=texto(b.retiradoPor,180);
        if(!detalhes.destino||!detalhes.motivo||!detalhes.retiradoPor)throw erro(400,'Informe quem retirou o dinheiro e justifique seu destino.');
        if(valor>Number(s.saldo))throw erro(409,'Não há saldo suficiente no escritório.');
        detalhes.referencia=texto(b.referencia,120);
      }
      if(tipo==='conferencia_escritorio'){
        detalhes.esperado=Number(s.saldo);
        detalhes.diferenca=valor-detalhes.esperado;
        if(detalhes.diferenca!==0&&!detalhes.observacao)throw erro(400,'Explique a diferença na conferência do escritório.');
      }
    }
    if(b.denominacoes!==undefined&&tipo!=='fechamento'){
      if(!['contagem','fechamento','conferencia_escritorio','recebimento'].includes(tipo))throw erro(400,'Contagem não aplicável a este movimento.');
      detalhes.denominacoes=validarContagem(b.denominacoes,valor);
    }
    const {rows:[evento]}=await c.query(`INSERT INTO caixa_dinheiro_eventos(loja_id,dia,tipo,valor,usuario_id,origem_id,chave,detalhes)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,[id,dia,tipo,valor,u.id,origem,chave,JSON.stringify(detalhes)]);
    await c.query('COMMIT');return evento;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

const schemaMoedas=`
CREATE TABLE IF NOT EXISTS caixa_reserva_moedas (
 id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL REFERENCES lojas(id), dia DATE NOT NULL,
 tipo TEXT NOT NULL CHECK(tipo IN ('inicial','entrada','saida','conferencia','para_escritorio','do_escritorio','para_caixa','correcao')),
 valor INTEGER NOT NULL CHECK(valor>=0), denominacoes JSONB NOT NULL DEFAULT '{}',
 justificativa TEXT NOT NULL, usuario_id INTEGER NOT NULL REFERENCES usuarios(id), chave UUID NOT NULL,
 criado_em TIMESTAMPTZ NOT NULL DEFAULT now(), detalhes JSONB NOT NULL DEFAULT '{}',
 UNIQUE(loja_id,id), UNIQUE(loja_id,chave)
);
CREATE UNIQUE INDEX IF NOT EXISTS caixa_moedas_inicial ON caixa_reserva_moedas(loja_id) WHERE tipo='inicial';
CREATE INDEX IF NOT EXISTS caixa_moedas_hist ON caixa_reserva_moedas(loja_id,id);
ALTER TABLE caixa_reserva_moedas ENABLE ROW LEVEL SECURITY;
ALTER TABLE caixa_reserva_moedas FORCE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS caixa_moedas_ajustes (
 id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL, evento_id INTEGER NOT NULL, valor INTEGER NOT NULL CHECK(valor>=0),
 denominacoes JSONB NOT NULL, justificativa TEXT NOT NULL, solicitante INTEGER NOT NULL REFERENCES usuarios(id),
 status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente','aprovada','rejeitada')),
 decisor INTEGER REFERENCES usuarios(id), criado_em TIMESTAMPTZ NOT NULL DEFAULT now(), decidido_em TIMESTAMPTZ,
 FOREIGN KEY(loja_id,evento_id) REFERENCES caixa_reserva_moedas(loja_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS caixa_moedas_ajuste_pendente ON caixa_moedas_ajustes(loja_id,evento_id) WHERE status='pendente';
ALTER TABLE caixa_moedas_ajustes ENABLE ROW LEVEL SECURITY;
ALTER TABLE caixa_moedas_ajustes FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE tablename='caixa_reserva_moedas' AND policyname='caixa_moedas_loja') THEN
 CREATE POLICY caixa_moedas_loja ON caixa_reserva_moedas USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int) WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE tablename='caixa_moedas_ajustes' AND policyname='caixa_moedas_ajustes_loja') THEN
 CREATE POLICY caixa_moedas_ajustes_loja ON caixa_moedas_ajustes USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int) WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
 END IF;
END $$;
`;
const moedasDs=[100,50,25,10,5,1];
const sinalMoeda=t=>['inicial','entrada','do_escritorio'].includes(t)?1:['saida','para_escritorio','para_caixa'].includes(t)?-1:0;
function validarMoedas(n){
 if(!n||typeof n!=='object'||Array.isArray(n)||Object.keys(n).length!==moedasDs.length||!moedasDs.every(d=>Object.hasOwn(n,d)&&Number.isSafeInteger(n[d])&&n[d]>=0&&n[d]<=1000000))throw erro(400,'Confira as quantidades de moedas.');
 return moedasDs.reduce((a,d)=>a+d*n[d],0);
}
async function estadoMoedas(c,id){
 const {rows}=await c.query(`SELECT m.*,u.nome FROM caixa_reserva_moedas m LEFT JOIN usuarios u ON u.id=m.usuario_id WHERE m.loja_id=$1 ORDER BY m.id`,[id]);
 const quantidades=Object.fromEntries(moedasDs.map(d=>[d,0]));
 let saldo=0,iniciado=false;
 for(const e of rows){
  if(e.tipo==='inicial')iniciado=true;
  if(e.tipo==='correcao'){
   saldo+=Number(e.detalhes.delta);
   for(const d of moedasDs)quantidades[d]+=Number(e.detalhes.deltaNotas[d]||0);
  }else{
   const sinal=sinalMoeda(e.tipo);saldo+=sinal*e.valor;
   for(const d of moedasDs)quantidades[d]+=sinal*Number(e.denominacoes[d]||0);
  }
 }
 return {saldo,quantidades,iniciado,eventos:rows};
}
async function consultarMoedas(c,u){
 if(!escritorio(u))throw erro(403,'Reserva exclusiva da gerência e administração.');
 const e=await estadoMoedas(c,u.lojaId);
 const {rows:pedidos}=await c.query(`SELECT a.*,m.tipo,m.valor AS anterior,m.denominacoes AS notas_anteriores,u.nome,v.nome AS decisor_nome FROM caixa_moedas_ajustes a JOIN caixa_reserva_moedas m ON m.loja_id=a.loja_id AND m.id=a.evento_id LEFT JOIN usuarios u ON u.id=a.solicitante LEFT JOIN usuarios v ON v.id=a.decisor WHERE a.loja_id=$1 ORDER BY a.id DESC`,[u.lojaId]);
 return {...e,eventos:e.eventos.reverse(),pedidos,aprova:u.perfil==='admin'};
}
async function registrarMoedas(pool,u,b){
 if(!escritorio(u))throw erro(403,'Sem permissão.');
 const id=u.lojaId,tipo=b.tipo,valor=validarMoedas(b.denominacoes),motivo=texto(b.justificativa);
 if(!['inicial','entrada','saida','conferencia','para_escritorio','do_escritorio'].includes(tipo))throw erro(400,'Tipo inválido.');
 if(!motivo)throw erro(400,'Informe a origem, destino ou justificativa.');
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.chave||''))throw erro(400,'Identificador inválido.');
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(682419,$1::integer)',[id]);
 const e=await estadoMoedas(c,id), ant=e.eventos.find(x=>x.chave===b.chave);
 if(ant){if(ant.usuario_id!==u.id||ant.tipo!==tipo||ant.valor!==valor)throw erro(409,'Identificador já utilizado.');await c.query('COMMIT');return {id:ant.id,repetido:true};}
 if(tipo==='inicial'?e.iniciado:!e.iniciado)throw erro(409,tipo==='inicial'?'Saldo inicial já registrado.':'Registre primeiro o saldo inicial.');
 if(tipo!=='inicial'&&tipo!=='conferencia'&&valor===0)throw erro(400,'Informe moedas para movimentar.');
 const sinal=sinalMoeda(tipo);
 if(sinal<0&&moedasDs.some(d=>e.quantidades[d]<b.denominacoes[d]))throw erro(409,'Quantidade insuficiente na reserva.');
 const detalhes={saldoAnterior:e.saldo,saldoAtual:e.saldo+sinal*valor};
 if(tipo==='conferencia'){detalhes.esperado=e.saldo;detalhes.diferenca=valor-e.saldo;}
 if(['para_escritorio','do_escritorio'].includes(tipo)){
  const {rows:[s]}=await c.query(saldoSQL,[id]);
  if(!Number(s.inicializado))throw erro(409,'Inicialize o escritório antes da transferência.');
  const entra=tipo==='para_escritorio';
  if(!entra&&valor>Number(s.saldo))throw erro(409,'Saldo insuficiente no escritório.');
  const det={motivo:'Transferência de moedas',destino:entra?'Escritório':'Reserva de moedas',retiradoPor:'Usuário #'+u.id,observacao:motivo,saldoAnterior:Number(s.saldo),saldoAtual:Number(s.saldo)+(entra?valor:-valor),reservaMoedas:true};
  const {rows:[ev]}=await c.query(`INSERT INTO caixa_dinheiro_eventos(loja_id,dia,tipo,valor,usuario_id,chave,detalhes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,[id,hoje(),entra?'entrada_escritorio':'saida_escritorio',valor,u.id,b.chave,JSON.stringify(det)]);
  detalhes.eventoEscritorio=ev.id;
 }
 const {rows:[r]}=await c.query(`INSERT INTO caixa_reserva_moedas(loja_id,dia,tipo,valor,denominacoes,justificativa,usuario_id,chave,detalhes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[id,hoje(),tipo,valor,JSON.stringify(b.denominacoes),motivo,u.id,b.chave,JSON.stringify(detalhes)]);
 await c.query('COMMIT');return r;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
async function ajustarMoedas(pool,u,b,decidir=false){
 if(!escritorio(u)||decidir&&u.perfil!=='admin')throw erro(403,'Sem permissão.');
 const id=u.lojaId,c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(682419,$1::integer)',[id]);
 if(!decidir){
  const valor=validarMoedas(b.denominacoes),motivo=texto(b.justificativa);
  if(!motivo)throw erro(400,'Informe a justificativa.');
  const {rows:[m]}=await c.query("SELECT * FROM caixa_reserva_moedas WHERE loja_id=$1 AND id=$2 AND tipo IN ('inicial','entrada','saida')",[id,b.evento]);
  if(!m)throw erro(404,'Movimentação não disponível para correção.');
  const {rows:[r]}=await c.query(`INSERT INTO caixa_moedas_ajustes(loja_id,evento_id,valor,denominacoes,justificativa,solicitante) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[id,m.id,valor,JSON.stringify(b.denominacoes),motivo,u.id]);
  await c.query('COMMIT');return r;
 }
 if(!['aprovada','rejeitada'].includes(b.status))throw erro(400,'Decisão inválida.');
 const {rows:[r]}=await c.query("SELECT * FROM caixa_moedas_ajustes WHERE loja_id=$1 AND id=$2 AND status='pendente' FOR UPDATE",[id,b.id]);
 if(!r)throw erro(409,'Solicitação não está pendente.');
 if(b.status==='aprovada'){
  const e=await estadoMoedas(c,id),m=e.eventos.find(x=>x.id===r.evento_id);
  const ultima=e.eventos.filter(x=>x.tipo==='correcao'&&x.detalhes.eventoId===m.id).at(-1);
  const antes=ultima?.denominacoes||m.denominacoes, sinal=sinalMoeda(m.tipo);
  const deltaNotas=Object.fromEntries(moedasDs.map(d=>[d,sinal*(r.denominacoes[d]-antes[d])]));
  const delta=moedasDs.reduce((s,d)=>s+d*deltaNotas[d],0);
  if(moedasDs.some(d=>e.quantidades[d]+deltaNotas[d]<0))throw erro(409,'Correção deixaria a reserva negativa.');
  await c.query(`INSERT INTO caixa_reserva_moedas(loja_id,dia,tipo,valor,denominacoes,justificativa,usuario_id,chave,detalhes) VALUES($1,$2,'correcao',$3,$4,$5,$6,$7,$8)`,[id,hoje(),r.valor,JSON.stringify(r.denominacoes),r.justificativa,u.id,require('node:crypto').randomUUID(),JSON.stringify({eventoId:m.id,ajusteId:r.id,delta,deltaNotas,saldoAnterior:e.saldo,saldoAtual:e.saldo+delta})]);
 }
 await c.query('UPDATE caixa_moedas_ajustes SET status=$3,decisor=$4,decidido_em=now() WHERE loja_id=$1 AND id=$2',[id,r.id,b.status,u.id]);await c.query('COMMIT');return {id:r.id};
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')throw erro(409,'Já existe solicitação pendente.');throw e;}finally{c.release();}
}

module.exports=function(pool){
  const r=express.Router();
  const pronto=executarComoSistema(()=>pool.query(schema+schemaCorrecoes+schemaMoedas)).then(()=>{console.info('[caixa-dinheiro] histórico por loja disponível');return true;}).catch(e=>{console.error('[caixa-dinheiro] inicialização:',e.message);return false;});
  r.use(autenticar(['admin','gerente_operacional','caixa','operador','gestor']));
  const responder=fn=>async(req,res)=>{
    if(!await pronto)return res.status(503).json({ok:false,erro:'Controle de dinheiro indisponível.'});
    try{const data=await fn(req);res.json({ok:true,data,repetido:data.repetido===true});}
    catch(e){
      if(!e.status)console.error('[caixa-dinheiro]',e.code||e.message);
      res.status(e.status||500).json({ok:false,validacao:Boolean(e.status),erro:e.status?e.message:'Não foi possível concluir a operação.'});
    }
  };
  r.get('/moedas',responder(req=>consultarMoedas(pool,req.user)));
  r.post('/moedas',responder(req=>registrarMoedas(pool,req.user,req.body||{})));
  r.post('/moedas/correcoes',responder(req=>ajustarMoedas(pool,req.user,req.body||{})));
  r.post('/moedas/correcoes/decidir',responder(req=>ajustarMoedas(pool,req.user,req.body||{},true)));
  r.get('/historico',responder(req=>historicoGerencial(pool,req.user,req.query)));
  r.get('/',responder(req=>consultar(pool,req.user,data(req.query.dia||hoje()))));
  r.post('/',responder(req=>registrar(pool,req.user,req.body||{})));
  r.post('/contagem-cega',responder(req=>gravarCega(pool,req.user,req.body||{})));
  r.post('/correcoes',responder(req=>correcoes(pool,req.user,req.body||{})));
  r.post('/correcoes/decidir',responder(req=>correcoes(pool,req.user,req.body||{},true)));
  return r;
};
module.exports.registrar=registrar;

module.exports.gravarCega=gravarCega;
