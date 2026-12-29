'use strict';

const { registrarRetirada } = require('./retiradas-limite');
const { executarComoSistema } = require('./tenant-context');
const erro=(status,message)=>Object.assign(new Error(message),{status});
const cent=v=>Math.round(Number(v)*100);
const tipos=['beneficio','etiqueta','irregular'];
const formas=['pix','dinheiro','debito','credito','transferencia','outro'];
const formatoDataLoja=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'});
function dataLocal(momento=new Date()){
  const partes=Object.fromEntries(formatoDataLoja.formatToParts(momento).map(({type,value})=>[type,value]));
  return partes.year+'-'+partes.month+'-'+partes.day;
}
const dono=u=>u?.perfil==='admin';
const gerente=u=>u?.perfil==='gerente_operacional'&&u.permissoes?.retiradas_lancar_equipe===true;
function acesso(u,chave){
  if(chave==='retiradas_lancar_equipe')return dono(u)||gerente(u);
  if(chave==='retiradas_visualizar_equipe')return dono(u)||gerente(u);
  return dono(u)||(gerente(u)&&u.permissoes?.[chave]===true);
}
function teto(va){return Math.round(cent(Number(va)>0?va:550)*0.6);}
function mesDe(dt){return dt.slice(5,7)+'/'+dt.slice(0,4);}
function total(itens,campo){return itens.reduce((s,x)=>s+cent(x.qtd*x[campo]),0);}
const totalElegivel=itens=>total(itens.filter(i=>!i.sem_beneficio),'beneficio');
function validarBeneficio(prod,qtd){
  const custo=Number(prod.preco_custo), venda=Number(prod.preco_venda);
  const texto=[prod.descricao,prod.categoria].join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase();
  if(prod.excluido||/\b(WAGYU|PROMOCAO|PROMOCIONAL)\b/.test(texto))
    throw erro(422,'Produto fora do benefício: '+prod.descricao+'. Marque esse item como Sem benefício (preço de etiqueta).');
  if(!Number.isFinite(custo)||custo<=0||cent(custo*qtd)>=cent(venda*qtd))
    throw erro(422,'Sem preço de benefício válido para '+prod.descricao+'. Confira o cadastro ou marque o item como Sem benefício.');
  return custo;
}
const esquema=`
  CREATE TABLE IF NOT EXISTS retiradas_politica (
    id SERIAL PRIMARY KEY, loja_id INTEGER NOT NULL REFERENCES lojas(id),
    funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id), gerente_id INTEGER NOT NULL REFERENCES usuarios(id),
    modalidade TEXT NOT NULL CHECK(modalidade IN ('beneficio','etiqueta','irregular')),
    status TEXT NOT NULL CHECK(status IN ('aguardando','cobrar_etiqueta','registrado','aprovado','pago_etiqueta')),
    retirada_em TIMESTAMPTZ NOT NULL, data_ref DATE NOT NULL, mes TEXT NOT NULL,
    canal TEXT NOT NULL, referencia TEXT, observacao TEXT,
    itens JSONB NOT NULL, total_beneficio NUMERIC(12,2) NOT NULL, total_etiqueta NUMERIC(12,2) NOT NULL,
    decisor_id INTEGER REFERENCES usuarios(id), decidido_em TIMESTAMPTZ, motivo_decisao TEXT,
    ciencia_id INTEGER REFERENCES usuarios(id), ciencia_em TIMESTAMPTZ,
    divergencia_id INTEGER REFERENCES usuarios(id), divergencia_em TIMESTAMPTZ, divergencia TEXT,
    resolucao TEXT, resolvido_por INTEGER REFERENCES usuarios(id), resolvido_em TIMESTAMPTZ,
    recebimento_por INTEGER REFERENCES usuarios(id), recebido_em TIMESTAMPTZ,
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(loja_id,id)
  );
  CREATE INDEX IF NOT EXISTS idx_ret_politica_func_mes ON retiradas_politica(loja_id,funcionario_id,mes);
  CREATE TABLE IF NOT EXISTS retiradas_politica_restricoes (
    loja_id INTEGER NOT NULL REFERENCES lojas(id), tipo TEXT NOT NULL CHECK(tipo IN ('produto','funcionario')),
    alvo_id INTEGER NOT NULL, motivo TEXT NOT NULL, ativo BOOLEAN NOT NULL,
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id), atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(loja_id,tipo,alvo_id)
  );
  ALTER TABLE retiradas ADD COLUMN IF NOT EXISTS politica_aquisicao_id INTEGER;
  ALTER TABLE retiradas_politica ADD COLUMN IF NOT EXISTS pix_apos_aprovacao BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE retiradas_politica ADD COLUMN IF NOT EXISTS total_elegivel NUMERIC(12,2);
  ALTER TABLE retiradas_politica ADD COLUMN IF NOT EXISTS historico_edicoes JSONB NOT NULL DEFAULT '[]'::jsonb;
`;
async function iniciarPolitica(pool){
  await executarComoSistema(async()=>{
    await pool.query(esquema);
    for(const t of ['retiradas_politica','retiradas_politica_restricoes']){
      await pool.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`);
      await pool.query(`DO $$ BEGIN
        IF NOT EXISTS(SELECT FROM pg_policies WHERE schemaname='public' AND tablename='${t}' AND policyname='ret_politica_loja') THEN
          CREATE POLICY ret_politica_loja ON ${t}
           USING (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int)
           WITH CHECK (current_setting('app.bb_system',true)='1' OR loja_id=NULLIF(current_setting('app.loja_id',true),'')::int);
        END IF;
      END $$`);
    }
  });
}
async function transacao(pool,fn){
  const c=await pool.connect();
  try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}
  catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
async function funcionario(c,loja,id){
  // Retiradas também atende cadastros ativos fora da folha (por exemplo, freelancers).
  const {rows:[f]}=await c.query(`SELECT id,vale_alimentacao FROM funcionarios
    WHERE id=$1 AND loja_id=$2 AND ativo=true FOR UPDATE`,[id,loja]);
  if(!f)throw erro(404,'Cadastro do destinatário inativo ou não encontrado nesta loja. Confira em Configurações → Funcionários.');
  return f;
}
async function restricao(c,loja,tipo,id){
  const {rows}=await c.query('SELECT motivo FROM retiradas_politica_restricoes WHERE loja_id=$1 AND tipo=$2 AND alvo_id=$3 AND ativo',[loja,tipo,id]);
  return rows[0]?.motivo;
}
async function verificarTeto(c,loja,f,mes,valor,ignorar=null){
  if(await restricao(c,loja,'funcionario',f.id))throw erro(422,'Benefício suspenso para este funcionário. Disponível apenas pelo preço de etiqueta.');
  const {rows:[s]}=await c.query(`SELECT COALESCE(SUM(COALESCE(total_elegivel,total_beneficio)),0) AS total FROM retiradas_politica
    WHERE loja_id=$1 AND funcionario_id=$2 AND mes=$3 AND status IN ('aguardando','aprovado')
    AND ($4::int IS NULL OR id<>$4)`,[loja,f.id,mes,ignorar]);
  const restante=Math.max(0,teto(f.vale_alimentacao)-cent(s.total));
  if(valor>restante)throw erro(422,`Limite mensal do benefício: restam R$ ${(restante/100).toFixed(2)}. Lance os demais produtos pelo preço de etiqueta.`);
}
async function contabilizar(pool,c,req,p,campo,pago,forma){
  return registrarRetirada(pool,{...req,user:{...req.user,id:p.gerente_id},podeRetirada:req.podeRetirada},
    {funcionarioId:p.funcionario_id,itens:p.itens.map(i=>({...i,precoUnitario:i[campo]})),
      dtRetirada:String(p.data_br||p.data_ref).slice(0,10),valorPagoAgora:pago,formaPagamento:forma,
      observacao:p.observacao},
    {client:c,politicaId:p.id,usuarioPagamento:req.user.id,dataPagamento:dataLocal()});
}
async function registrarComPolitica(pool,req,body){
  if(!acesso(req.user,'retiradas_lancar_equipe'))throw erro(403,'Somente o administrador e a gerente autorizada podem registrar retiradas.');
  const loja=req.user.lojaId,id=Number(body.funcionarioId),modalidade=body.modalidade;
  if(!Number.isSafeInteger(id)||id<=0||!tipos.includes(modalidade)||!Array.isArray(body.itens)||!body.itens.length||body.itens.length>100)
    throw erro(400,'Informe funcionário, modalidade e de 1 a 100 produtos.');
  const agora=new Date(),hoje=dataLocal(agora),data=String(body.dtRetirada||''),hora=String(body.horaRetirada||'');
  const momento=new Date(data+'T'+hora+':00-03:00');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(data)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(hora)||!Number.isFinite(+momento)
      ||dataLocal(momento)!==data||+momento>+agora+60000)
    throw erro(400,'Informe a data e a hora reais da retirada.');
  const canal=String(body.canal||''),referencia=String(body.referencia||'').trim().slice(0,500);
  const obs=String(body.observacao||'').trim().slice(0,1000)||null;
  if(!['loja','whatsapp','irregular'].includes(canal)||(canal==='irregular')!==(modalidade==='irregular'))
    throw erro(400,'Confira se a forma de autorização corresponde à condição da compra.');
  if(canal==='loja'&&data!==hoje)
    throw erro(400,'A autorização presencial exige que a retirada seja registrada no mesmo dia. Confira a data real.');
  if(canal==='whatsapp'&&!referencia)
    throw erro(400,'Informe a referência da mensagem de autorização no WhatsApp.');
  if(canal==='irregular'&&!obs)
    throw erro(400,'Descreva a ocorrência no campo Observação.');
  const pago=Number(body.valorPagoAgora||0),forma=body.formaPagamento;
  if(!Number.isFinite(pago)||pago<0||(pago>0&&!formas.includes(forma)))throw erro(400,'Informe o valor e a forma efetivamente recebidos.');
  const pixIntegral=body.pixIntegral===true;
  const pixAposAprovacao=modalidade==='beneficio'&&body.pixAposAprovacao===true;
  if(pixIntegral&&(modalidade!=='etiqueta'||forma!=='pix'||!(pago>0)))
    throw erro(400,'Informe o valor recebido via Pix para quitar a retirada pelo total do lançamento.');
  if((pixIntegral||pixAposAprovacao)&&!req.podeRetirada('retiradas_pagamentos'))
    throw erro(403,'Você não tem permissão para registrar pagamentos.');
  if(modalidade==='beneficio'&&pago>0)throw erro(422,'Aguarde a aprovação do proprietário para receber com desconto.');
  const motivoPreco=typeof body.motivoPreco==='string'?body.motivoPreco.trim().slice(0,500):'';
  const temAjuste=body.itens.some(i=>i?.precoAjustado!==undefined);
  if(temAjuste&&!acesso(req.user,'retiradas_editar'))
    throw erro(403,'Você não tem permissão para ajustar o preço da retirada.');
  if(temAjuste&&(modalidade==='irregular'||!motivoPreco))
    throw erro(400,'Informe o motivo do ajuste. Retiradas irregulares usam o preço de etiqueta.');
  return transacao(pool,async c=>{
    const f=await funcionario(c,loja,id),itens=[];
    for(const entrada of body.itens){
      const pid=Number(entrada?.produtoId),qtd=Number(entrada?.qtd);
      if(!Number.isSafeInteger(pid)||pid<=0||!Number.isFinite(qtd)||qtd<=0||qtd>999999||Math.abs(qtd*1000-Math.round(qtd*1000))>1e-6)
        throw erro(400,'Selecione um produto e informe quantidade ou peso com até três casas decimais.');
      const {rows:[p]}=await c.query(`SELECT p.id,p.descricao,p.categoria,p.preco_custo,p.preco_venda,
        EXISTS(SELECT 1 FROM retiradas_politica_restricoes e WHERE e.loja_id=p.loja_id AND e.tipo='produto' AND e.alvo_id=p.id AND e.ativo) AS excluido
        FROM produtos p WHERE p.id=$1 AND p.loja_id=$2 AND p.ativo`,[pid,loja]);
      if(!p)throw erro(404,'Produto ativo não encontrado nesta loja.');
      const etiqueta=Number(p.preco_venda);
      if(!(etiqueta>0)||cent(etiqueta*qtd)<1)throw erro(422,'Cadastre o preço de venda de '+p.descricao+' antes da retirada.');
      const semBeneficio=modalidade==='beneficio'&&entrada.semBeneficio===true;
      const beneficio=modalidade==='beneficio'&&!semBeneficio?validarBeneficio(p,qtd):etiqueta;
      const item={produtoId:pid,descricao:p.descricao,qtd,etiqueta,beneficio};
      if(semBeneficio)item.sem_beneficio=true;
      if(entrada.precoAjustado!==undefined){
        if(semBeneficio)throw erro(400,'Itens sem benefício devem ficar pelo preço de etiqueta.');
        const preco=entrada.precoAjustado;
        if(!Number.isFinite(preco)||preco<=0||preco>999999||Math.abs(preco*10000-Math.round(preco*10000))>1e-6||cent(preco*qtd)<1)
          throw erro(400,'Informe um preço ajustado válido para '+p.descricao+'.');
        if(modalidade==='beneficio'&&cent(preco*qtd)>=cent(etiqueta*qtd))
          throw erro(422,'O preço com benefício deve ser menor que o de etiqueta para '+p.descricao+'.');
        const campo=modalidade==='beneficio'?'beneficio':'etiqueta';
        item.ajuste_preco={anterior:item[campo],valor:preco,motivo:motivoPreco,usuario_id:req.user.id};
        item[campo]=preco;
        if(campo==='etiqueta')item.beneficio=preco;
      }
      itens.push(item);
    }
    const tb=total(itens,'beneficio'),te=total(itens,'etiqueta'),mes=mesDe(data);
    if(te>9999999999||tb<=0||te<=0)throw erro(422,'Valor total inválido.');
    if(pixIntegral&&cent(pago)!==te)
      throw erro(422,'O Pix deve quitar o total atualizado da retirada: R$ '+(te/100).toFixed(2).replace('.',',')+'. Confira o valor recebido.');
    if(modalidade==='irregular'&&pago>0&&cent(pago)!==te)throw erro(422,'Retirada irregular deve ser quitada à vista pelo valor integral de etiqueta: R$ '+(te/100).toFixed(2)+'.');
    const elegivel=modalidade==='beneficio'?totalElegivel(itens):null;
    if(modalidade==='beneficio'){
      if(!elegivel)throw erro(422,'Todos os itens estão sem benefício. Selecione Preço de etiqueta para registrar.');
      await verificarTeto(c,loja,f,mes,elegivel);
    }
    const status=modalidade==='beneficio'?'aguardando':modalidade==='irregular'&&!pago?'cobrar_etiqueta':'registrado';
    const {rows:[p]}=await c.query(`INSERT INTO retiradas_politica
      (loja_id,funcionario_id,gerente_id,modalidade,status,retirada_em,data_ref,mes,canal,referencia,observacao,itens,total_beneficio,total_etiqueta,recebimento_por,recebido_em,pix_apos_aprovacao,total_elegivel)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,CASE WHEN $15::int IS NOT NULL THEN NOW() END,$16,$17) RETURNING *,data_ref::text AS data_br`,
     [loja,id,req.user.id,modalidade,status,momento.toISOString(),data,mes,canal,referencia||null,obs,JSON.stringify(itens),tb/100,te/100,pago>0?req.user.id:null,pixAposAprovacao,elegivel===null?null:elegivel/100]);
    if(modalidade==='beneficio')return {pendente_aprovacao:true,politica_id:p.id};
    if(status==='cobrar_etiqueta')return {pendente_etiqueta:true,politica_id:p.id};
    return {...await contabilizar(pool,c,req,p,'etiqueta',pago,forma),politica_id:p.id};
  });
}
function corrigirQuantidades(itens,quantidades,custos,motivo){
  if(!Array.isArray(quantidades)||quantidades.length!==itens.length||
    quantidades.some(q=>typeof q!=='number'||!Number.isFinite(q)||q<0||q>999999||Math.abs(q*1000-Math.round(q*1000))>1e-6))
    throw erro(400,'Informe quantidades válidas com até três casas decimais.');
  if(custos!==undefined&&(!Array.isArray(custos)||custos.length!==itens.length))throw erro(400,'Informe os custos por item.');
  const corrigidos=itens.map((item,i)=>{
    const custo=custos?.[i],qtd=quantidades[i];
    if(custo===undefined||custo===null||custo===Number(item.beneficio))return {...item,qtd};
    if(item.sem_beneficio||typeof custo!=='number'||!Number.isFinite(custo)||custo<=0||custo>=Number(item.etiqueta)||custo>999999||Math.abs(custo*10000-Math.round(custo*10000))>1e-6)throw erro(422,'Custo inválido para '+item.descricao+'.');
    return {...item,qtd,beneficio:custo,ajuste_preco:{anterior:Number(item.beneficio),valor:custo,motivo}};
  }).filter(item=>item.qtd>0);
  if(!corrigidos.length)throw erro(422,'Mantenha ao menos um produto ou use a opção de recusar.');
  if(itens.every((item,i)=>Number(item.qtd)===quantidades[i]&&(custos?.[i]==null||custos[i]===Number(item.beneficio))))throw erro(400,'Nenhuma quantidade ou custo foi alterado.');
  const beneficio=total(corrigidos,'beneficio'),etiqueta=total(corrigidos,'etiqueta');
  if(beneficio<=0||etiqueta>9999999999)throw erro(422,'Valor total inválido.');
  return {itens:corrigidos,beneficio,etiqueta};
}
async function decidirPolitica(pool,req,id,acao,body){
  if(acao==='receber_etiqueta'?!acesso(req.user,'retiradas_pagamentos'):!dono(req.user))throw erro(403,'Ação não autorizada.');
  const loja=req.user.lojaId;
  return transacao(pool,async c=>{
    const {rows:[ref]}=await c.query('SELECT funcionario_id FROM retiradas_politica WHERE loja_id=$1 AND id=$2',[loja,id]);
    if(!ref)throw erro(404,'Registro não encontrado.');
    const f=await funcionario(c,loja,ref.funcionario_id);
    const {rows:[p]}=await c.query('SELECT *,data_ref::text AS data_br FROM retiradas_politica WHERE loja_id=$1 AND id=$2 FOR UPDATE',[loja,id]);
    if(p.divergencia_em&&!p.resolvido_em)throw erro(409,'Trate a divergência antes de concluir esta operação.');
    if(acao==='receber_etiqueta'){
      if(p.status!=='cobrar_etiqueta')throw erro(409,'Este registro não aguarda cobrança.');
      if(!formas.includes(body.formaPagamento)||cent(body.valorRecebido)!==cent(p.total_etiqueta))throw erro(400,'Confirme a forma e o recebimento do total de etiqueta.');
      await contabilizar(pool,c,req,p,'etiqueta',Number(p.total_etiqueta),body.formaPagamento);
      await c.query(`UPDATE retiradas_politica SET status='pago_etiqueta',recebimento_por=$3,recebido_em=NOW() WHERE loja_id=$1 AND id=$2`,[loja,id,req.user.id]);
      return;
    }
    if(p.status!=='aguardando')throw erro(409,'A solicitação já foi analisada.');
    const versao=p.historico_edicoes?.length||0;
    if(['editar','aprovar','aprovar_pix','recusar'].includes(acao)&&Number(body.versao??0)!==versao)
      throw erro(409,'O pedido mudou desde que você abriu a tela. Atualize e confira os valores.');
    const motivo=String(body.motivo||'').trim().slice(0,1000);
    if(acao==='editar'){
      if(!motivo)throw erro(400,'Informe por que a retirada foi corrigida.');
      const novo=corrigirQuantidades(p.itens,body.quantidades,body.custos,motivo);
      const elegivel=totalElegivel(novo.itens);
      if(!elegivel)throw erro(422,'Mantenha um item com benefício ou recuse o desconto.');
      await verificarTeto(c,loja,f,p.mes,elegivel,p.id);
      const historico={usuario_id:req.user.id,usuario_nome:req.user.nome||null,motivo,
        antes:{itens:p.itens,beneficio:p.total_beneficio,etiqueta:p.total_etiqueta},
        depois:{itens:novo.itens,beneficio:novo.beneficio/100,etiqueta:novo.etiqueta/100}};
      await c.query(`UPDATE retiradas_politica SET itens=$3::jsonb,total_beneficio=$4,total_etiqueta=$5,total_elegivel=$7,
        historico_edicoes=historico_edicoes||jsonb_build_array($6::jsonb||jsonb_build_object('em',NOW()))
        WHERE loja_id=$1 AND id=$2`,[loja,id,JSON.stringify(novo.itens),novo.beneficio/100,novo.etiqueta/100,JSON.stringify(historico),elegivel/100]);
      return;
    }
    if(acao==='recusar'&&!motivo)throw erro(400,'Informe por que o desconto foi recusado.');
    const aprovarPix=acao==='aprovar_pix';
    const aprovado=acao==='aprovar'||aprovarPix;
    if(aprovarPix&&(!p.pix_apos_aprovacao||!Number.isFinite(body.valorRecebido)||body.valorRecebido!==Number(p.total_beneficio)))
      throw erro(400,'Confirme o Pix efetivamente recebido pelo total com benefício.');
    if(aprovado){
      await verificarTeto(c,loja,f,p.mes,totalElegivel(p.itens),p.id);
      for(const item of p.itens)if(!item.sem_beneficio&&await restricao(c,loja,'produto',item.produtoId))
        throw erro(422,'Um produto foi excluído do benefício. Recuse a solicitação e use o preço de etiqueta.');
      await contabilizar(pool,c,req,p,'beneficio',aprovarPix?body.valorRecebido:0,aprovarPix?'pix':null);
    }
    await c.query(`UPDATE retiradas_politica SET status=$3,decisor_id=$4,decidido_em=NOW(),motivo_decisao=$5,
      recebimento_por=CASE WHEN $6::boolean THEN $4 ELSE recebimento_por END,
      recebido_em=CASE WHEN $6 THEN NOW() ELSE recebido_em END WHERE loja_id=$1 AND id=$2`,
      [loja,id,aprovado?'aprovado':'cobrar_etiqueta',req.user.id,motivo||null,aprovarPix]);
  });
}
module.exports={acesso,gerente,dono,formas,teto,validarBeneficio,corrigirQuantidades,iniciarPolitica,registrarComPolitica,decidirPolitica,transacao};
