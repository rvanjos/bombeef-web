'use strict';
function retDataHoraLocal(){
  const partes=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date()).map(p=>[p.type,p.value]));
  return {data:partes.year+'-'+partes.month+'-'+partes.day,hora:partes.hour+':'+partes.minute};
}
function retPoliticaFormulario(trocouModalidade){
  const el=id=>document.getElementById(id);
  const modalidade=el('r-modalidade'),canal=el('r-canal');
  if(trocouModalidade&&modalidade.value==='irregular')canal.value='irregular';
  else if(trocouModalidade&&canal.value==='irregular')canal.value='loja';
  else if(canal.value==='irregular')modalidade.value='irregular';
  else if(modalidade.value==='irregular')modalidade.value='etiqueta';
  const beneficio=modalidade.value==='beneficio';
  el('r-bloco-referencia').hidden=canal.value!=='whatsapp';
  el('r-pagamento-ato').hidden=beneficio;
  if(beneficio)el('r-pago-agora').value='0.00';
  el('r-regra-beneficio').textContent=beneficio
    ? 'Desconto sujeito à decisão do proprietário. Não receba antes da aprovação. Produtos especiais ou promocionais devem ser registrados separadamente pelo preço de etiqueta.'
    : modalidade.value==='irregular'?'Informe a ocorrência. Se ainda não recebeu, deixe o valor recebido em zero para registrar a cobrança integral pendente.':'A cobrança usa o preço de venda cadastrado.';
  el('btn-salvar').textContent=beneficio?'Registrar e enviar para aprovação':'Registrar retirada';
  document.querySelectorAll('#ret-itens input[id^=ret-preco-]:not([id^=ret-preco-m-])').forEach(c=>{
    c.value=c.dataset[beneficio?'custo':'etiqueta']||'';
    const mob=el(c.id.replace('ret-preco-','ret-preco-m-'));if(mob)mob.value=c.value;
  });
  calcTotalRet();
}
const retPolEsc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const retPolStatus={aguardando:'Desconto aguardando proprietário',cobrar_etiqueta:'Desconto recusado · preço de etiqueta a cobrar',registrado:'Registrado pelo preço de etiqueta',aprovado:'Desconto aprovado',pago_etiqueta:'Quitado pelo preço de etiqueta'};
let retPolLinhas=[],retPolReq=0,retPolPendenciasVistas=new Set();
function contextoRetPolitica(){
  return window.retPoliticaContexto?.() || {
    permissoes:permissoesRet,funcionarioProprioId,funcionarios,mes:mesAtual,
    funcionario:document.getElementById('flt-func')?.value,
    atualizar:async()=>{await carregarFuncionarios();await carregar();}
  };
}
function retPolBtn(id,acao,titulo){
  return '<button type="button" class="btn btn-s" onclick="acaoRetPolitica('+Number(id)+',\''+acao+'\',this)">'+titulo+'</button>';
}
async function carregarRetPolitica(){
  const box=document.getElementById('ret-politica'),seq=++retPolReq;
  if(!box)return;
  const {permissoes:permissoesRet,funcionarioProprioId,funcionarios,mes,funcionario:filtro,gestao}=contextoRetPolitica();
  if(gestao&&!permissoesRet.visualizarEquipe){box.hidden=true;return;}
  box.hidden=false;
  const detalhesAberto=box.querySelector('#ret-politica-conferencia')?.open;
  const regrasAbertas=box.querySelector('#ret-politica-regras')?.open;
  const d=await api.get('/api/retiradas/politica?mes='+encodeURIComponent(mes)).catch(()=>({ok:false}));
  if(seq!==retPolReq)return;
  if(!d.ok){box.textContent=d.erro||'Não foi possível carregar a conferência.';return;}
  retPolLinhas=d.data||[];
  const funcionario=Number(filtro);
  const visiveis=retPolLinhas.filter(p=>!funcionario||Number(p.funcionario_id)===funcionario);
  const pend=visiveis.filter(p=>['aguardando','cobrar_etiqueta'].includes(p.status)||(p.divergencia_em&&!p.resolvido_em)||(!permissoesRet.aprovarDesconto&&Number(funcionarioProprioId)===Number(p.funcionario_id)&&!p.ciencia_em)).length;
  const novasPendencias=visiveis.filter(p=>['aguardando','cobrar_etiqueta'].includes(p.status)).some(p=>!retPolPendenciasVistas.has(p.id));
  retPolPendenciasVistas=new Set(visiveis.filter(p=>['aguardando','cobrar_etiqueta'].includes(p.status)).map(p=>p.id));
  box.innerHTML='<details id="ret-politica-conferencia" class="ret-politica-painel" '+((novasPendencias||(detalhesAberto??pend>0))?'open':'')+'><summary>Conferência e aprovações'+(pend?' · '+pend+' para conferir':'')+'</summary>'+
    '<p style="margin-top:8px">A gerente registra e o proprietário aprova o desconto. Os pedidos aguardando aprovação aparecem aqui; entram no saldo em aberto só depois de aprovados. Dar ciência não autoriza desconto em folha.</p>'+
    (visiveis.map(p=>{
      const proprio=Number(funcionarioProprioId)===Number(p.funcionario_id),div=p.divergencia_em&&!p.resolvido_em;
      const botoes=[];
      if(permissoesRet.aprovarDesconto&&p.status==='aguardando'&&!div){
        botoes.push(retPolBtn(p.id,'aprovar','Aprovar desconto'),retPolBtn(p.id,'recusar','Recusar · cobrar etiqueta'));
      }
      if(permissoesRet.lancarEquipe&&p.status==='cobrar_etiqueta')botoes.push(retPolBtn(p.id,'receber_etiqueta','Confirmar recebimento à vista'));
      if(proprio&&!p.ciencia_em&&!div&&['registrado','aprovado','pago_etiqueta'].includes(p.status))botoes.push(retPolBtn(p.id,'ciencia','Dar ciência'));
      if(proprio&&!p.divergencia_em)botoes.push(retPolBtn(p.id,'divergencia','Informar divergência'));
      if(permissoesRet.aprovarDesconto&&div)botoes.push(retPolBtn(p.id,'resolver','Registrar tratativa'));
      const data=v=>v?new Date(v).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'}):'—';
      return '<article class="ret-politica-item"><strong>'+retPolEsc(p.funcionario_nome)+' · '+retPolEsc(p.modalidade==='irregular'&&p.status==='cobrar_etiqueta'?'Ocorrência registrada · cobrar etiqueta à vista':retPolStatus[p.status])+'</strong>'+
        '<p>Retirada em '+data(p.retirada_em)+' · Registrada por '+retPolEsc(p.gerente_nome)+' em '+data(p.criado_em)+'</p>'+
        '<ul style="margin:5px 0 5px 18px">'+p.itens.map(i=>{
          const unit=p.modalidade==='beneficio'&&['aguardando','aprovado'].includes(p.status)?i.beneficio:i.etiqueta;
          return '<li>'+retPolEsc(i.descricao)+' · '+retPolEsc(i.qtd)+' × '+fmt.brl(unit)+' = '+fmt.brl(Math.round(i.qtd*unit*100)/100)+'</li>';
        }).join('')+'</ul>'+
        '<p>Etiqueta: <b>'+fmt.brl(p.total_etiqueta)+'</b>'+(p.modalidade==='beneficio'?' · Com benefício: <b>'+fmt.brl(p.total_beneficio)+'</b>':'')+'</p>'+
        (p.referencia?'<p>Autorização: '+retPolEsc(p.referencia)+'</p>':'')+
        (p.decidido_em?'<p>Decisão de '+retPolEsc(p.decisor_nome)+' em '+data(p.decidido_em)+(p.motivo_decisao?' · '+retPolEsc(p.motivo_decisao):'')+'</p>':'')+
        (p.ciencia_em?'<p>Ciência registrada em '+data(p.ciencia_em)+'</p>':'')+
        (p.divergencia?'<p><b>Divergência:</b> '+retPolEsc(p.divergencia)+'</p>':'')+(p.resolucao?'<p><b>Tratativa:</b> '+retPolEsc(p.resolucao)+'</p>':'')+
        (botoes.length?'<div class="ret-politica-acoes">'+botoes.join('')+'</div>':'')+'</article>';
    }).join('')||'<p style="padding:8px 0">Nenhum registro da nova política neste período. O histórico permanece na lista abaixo.</p>')+'</details>';
  if(permissoesRet.aprovarDesconto){
    box.insertAdjacentHTML('beforeend','<details id="ret-politica-regras" class="ret-politica-painel" '+(regrasAbertas?'open':'')+'><summary>Exclusões e suspensões do benefício</summary>'+
      '<p>Cadastre pelo código produtos promocionais ou excluídos. Para suspender o benefício de alguém, registre o motivo após a apuração.</p>'+
      '<div class="ret-politica-acoes"><input class="flt" id="ret-excluir-codigo" placeholder="Código do produto"><button class="btn btn-s" onclick="retPoliticaRestringir(\'produto\')">Excluir produto do benefício</button></div>'+
      '<div class="ret-politica-acoes"><select class="flt" id="ret-suspender-func"><option value="">Funcionário</option>'+funcionarios.map(f=>'<option value="'+Number(f.id)+'">'+retPolEsc(f.nome)+'</option>').join('')+'</select>'+
      '<button class="btn btn-s" onclick="retPoliticaRestringir(\'funcionario\')">Suspender benefício</button></div><div id="ret-restricoes-lista"></div></details>');
    carregarRestricoesRet();
  }
}
async function acaoRetPolitica(id,acao,btn){
  if(btn.disabled)return;
  const p=retPolLinhas.find(x=>Number(x.id)===id);if(!p)return;
  const dados={};
  if(['recusar','divergencia','resolver'].includes(acao)){
    dados.motivo=prompt(acao==='resolver'?'Descreva a tratativa da divergência:':'Informe o motivo:');
    if(!dados.motivo?.trim())return;
  }else if(acao==='receber_etiqueta'){
    const forma=prompt('Confirme que recebeu '+fmt.brl(p.total_etiqueta)+' à vista. Informe: pix, dinheiro, debito, credito, transferencia ou outro.','pix');
    if(forma===null)return;
    dados.formaPagamento=forma.trim().toLowerCase();dados.valorRecebido=p.total_etiqueta;
  }else if(!confirm(acao==='ciencia'?'Confirma que conferiu os itens e valores? Esta ciência não autoriza desconto em folha.':'Aprovar desconto e lançar esta retirada por '+fmt.brl(p.total_beneficio)+'?'))return;
  btn.disabled=true;
  try{
    const d=await api.post('/api/retiradas/politica/'+id+'/'+acao,dados);
    if(!d.ok){toast(d.erro||'Não foi possível concluir a ação.');return;}
    toast('Ação registrada.');await contextoRetPolitica().atualizar();
  }finally{btn.disabled=false;}
}
async function carregarRestricoesRet(){
  const el=document.getElementById('ret-restricoes-lista');if(!el)return;
  const d=await api.get('/api/retiradas/politica-restricoes');if(!d.ok){el.textContent=d.erro;return;}
  el.innerHTML=(d.data||[]).map(x=>'<p class="ret-politica-item">'+retPolEsc(x.nome||x.alvo_id)+' · '+retPolEsc(x.motivo)+
    ' <button class="btn btn-s" onclick="retPoliticaRestringir(\''+x.tipo+'\','+Number(x.alvo_id)+')">Restabelecer benefício</button></p>').join('');
}
async function retPoliticaRestringir(tipo,restabelecer){
  const codigo=document.getElementById('ret-excluir-codigo').value.trim(),alvoId=restabelecer||Number(document.getElementById('ret-suspender-func').value);
  if(!restabelecer&&!(tipo==='produto'?codigo:alvoId)){toast('Indique o cadastro primeiro.');return;}
  const motivo=prompt('Informe o motivo da alteração:');if(!motivo?.trim())return;
  const d=await api.post('/api/retiradas/politica-restricoes',{tipo,codigo,alvoId,ativo:!restabelecer,motivo});
  toast(d.ok?'Regra registrada.':d.erro);if(d.ok)await carregarRestricoesRet();
}
