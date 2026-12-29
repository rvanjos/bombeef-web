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
  const beneficio=modalidade.value==='beneficio',preferePix=el('r-pix-opcao')?.checked===true;
  const pix=modalidade.value==='pix_avista'||(modalidade.value==='etiqueta'&&preferePix);
  el('r-bloco-referencia').hidden=canal.value!=='whatsapp';
  el('r-pagamento-ato').hidden=beneficio;
  el('r-forma-agora-campo').hidden=pix;
  el('r-preencher-minimo').hidden=pix;
  el('r-pix-total').hidden=!pix;
  if(beneficio||trocouModalidade)el('r-pago-agora').value='0.00';
  el('r-regra-beneficio').textContent=beneficio
    ? ((preferePix?'Pix solicitado; aguarde a aprovação do desconto antes de cobrar. ':'O desconto depende da aprovação do proprietário. ')+ 'Itens sem benefício, como Wagyu, ficam pelo preço de etiqueta no mesmo lançamento.')
    : pix?'Confira o valor da retirada e o Pix na conta da loja antes de registrar o valor recebido.':modalidade.value==='irregular'?'Informe a ocorrência. Se ainda não recebeu, deixe o valor recebido em zero para registrar a cobrança integral pendente.':'O preço vem do cadastro do produto. Se for ajustado nesta retirada, informe o motivo.';
  el('btn-salvar').textContent=beneficio?'Registrar e enviar para aprovação':pix?'Registrar Pix recebido':'Registrar retirada';
  document.querySelectorAll('#ret-itens input[id^=ret-preco-]').forEach(c=>{
    const idx=c.id.replace('ret-preco-','');
    const sem=el('ret-sem-'+idx),grupo=el('ret-sem-label-'+idx);
    if(grupo)grupo.hidden=!beneficio||!el('ret-prodId-'+idx)?.value;
    const modo=beneficio&&sem?.checked?'sem_beneficio':pix?'etiqueta':modalidade.value;
    if(c.dataset.modoPreco!==modo){
      c.value=c.dataset[modo==='beneficio'?'custo':'etiqueta']||'';
      c.dataset.modoPreco=modo;
      if(c.value)c.dataset.precoPadrao=c.value;else delete c.dataset.precoPadrao;
    }
    c.readOnly=!permissoesRet.editar||modo==='irregular'||modo==='sem_beneficio'||c.dataset.precoPadrao===undefined;
  });
  calcTotalRet();
}
const retPolEsc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const retPolStatus={aguardando:'Desconto aguardando proprietário',cobrar_etiqueta:'Desconto recusado · preço de etiqueta a cobrar',registrado:'Registrado pelo preço de etiqueta',aprovado:'Desconto aprovado',pago_etiqueta:'Quitado pelo preço de etiqueta'};
let retPolLinhas=[],retPolReq=0,retPolPendenciasVistas=new Set(),retPolSelecionados=new Set(),retPolLote=false;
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
  const tratativasAbertas=box.querySelector('#ret-politica-tratativas')?.open;
  const historicoAberto=box.querySelector('#ret-politica-historico')?.open;
  const d=await api.get('/api/retiradas/politica?mes='+encodeURIComponent(mes)).catch(()=>({ok:false}));
  if(seq!==retPolReq)return;
  if(!d.ok){box.textContent=d.erro||'Não foi possível carregar a conferência.';return;}
  retPolLinhas=d.data||[];
  const funcionario=Number(filtro);
  const visiveis=retPolLinhas.filter(p=>!funcionario||Number(p.funcionario_id)===funcionario);
  const equipe=permissoesRet.visualizarEquipe;
  const divergente=p=>p.divergencia_em&&!p.resolvido_em;
  const aprovar=p=>p.status==='aguardando'&&!divergente(p);
  const tratar=p=>p.status==='cobrar_etiqueta'||divergente(p);
  const fila=equipe?visiveis.filter(aprovar):visiveis;
  const tratativas=equipe?visiveis.filter(tratar):[];
  retPolSelecionados=new Set([...retPolSelecionados].filter(id=>fila.some(p=>Number(p.id)===id)&&permissoesRet.aprovarDesconto));
  const historico=equipe?visiveis.filter(p=>!aprovar(p)&&!tratar(p)):[];
  const pend=fila.filter(p=>aprovar(p)||tratar(p)||(!equipe&&Number(funcionarioProprioId)===Number(p.funcionario_id)&&!p.ciencia_em)).length;
  const novasPendencias=fila.filter(aprovar).some(p=>!retPolPendenciasVistas.has(p.id));
  retPolPendenciasVistas=new Set(fila.filter(aprovar).map(p=>p.id));
  const card=p=>{
      const proprio=Number(funcionarioProprioId)===Number(p.funcionario_id),div=p.divergencia_em&&!p.resolvido_em;
      const botoes=[];
      if(permissoesRet.aprovarDesconto&&p.status==='aguardando'&&!div){
        botoes.push('<button type="button" class="btn btn-s" onclick="abrirEdicaoRetPolitica('+Number(p.id)+')">Ajustar itens e custo</button>',
          retPolBtn(p.id,'aprovar','Aprovar desconto'),retPolBtn(p.id,'recusar','Recusar desconto · informar motivo'));
        if(p.pix_apos_aprovacao)botoes.push(retPolBtn(p.id,'aprovar_pix','Aprovar e confirmar Pix recebido'));
      }
      if(permissoesRet.pagamentos&&p.status==='cobrar_etiqueta')botoes.push(retPolBtn(p.id,'receber_etiqueta','Confirmar recebimento à vista'));
      if(proprio&&!p.ciencia_em&&!div&&['registrado','aprovado','pago_etiqueta'].includes(p.status))botoes.push(retPolBtn(p.id,'ciencia','Dar ciência'));
      if(proprio&&!p.divergencia_em)botoes.push(retPolBtn(p.id,'divergencia','Informar divergência'));
      if(permissoesRet.aprovarDesconto&&div)botoes.push(retPolBtn(p.id,'resolver','Registrar tratativa'));
      const data=v=>v?new Date(v).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'}):'—';
      return '<article class="ret-politica-item ret-aprov-card">'+(permissoesRet.aprovarDesconto&&aprovar(p)?'<label class="ret-aprov-check"><input type="checkbox" data-ret-aprov="'+Number(p.id)+'" '+(retPolSelecionados.has(Number(p.id))?'checked':'')+' onchange="selecionarRetPol('+Number(p.id)+',this.checked)"> Selecionar</label>':'')+'<strong>'+retPolEsc(p.funcionario_nome)+' · '+retPolEsc(p.modalidade==='irregular'&&p.status==='cobrar_etiqueta'?'Ocorrência registrada · cobrar etiqueta à vista':retPolStatus[p.status])+'</strong>'+
        '<p>Retirada em '+data(p.retirada_em)+' · Registrada por '+retPolEsc(p.gerente_nome)+' em '+data(p.criado_em)+'</p>'+
        '<div class="ret-aprov-table"><table><thead><tr><th>Produto</th><th>Qtd.</th><th>Valor unitário aplicado</th><th>Total</th></tr></thead><tbody>'+p.itens.map(i=>{
          const unit=p.modalidade==='beneficio'&&['aguardando','aprovado'].includes(p.status)?i.beneficio:i.etiqueta;
          return '<tr><td>'+retPolEsc(i.descricao)+(i.sem_beneficio?' · Sem benefício':'')+(i.ajuste_preco?'<small> Custo corrigido: '+fmt.brl(i.ajuste_preco.anterior)+' → '+fmt.brl(i.ajuste_preco.valor)+' · '+retPolEsc(i.ajuste_preco.motivo)+'</small>':'')+'</td><td>'+retPolEsc(i.qtd)+'</td><td>'+fmt.brl(unit)+'</td><td>'+fmt.brl(Math.round(i.qtd*unit*100)/100)+'</td></tr>';
        }).join('')+'</tbody></table></div>'+
        '<p>Etiqueta: <b>'+fmt.brl(p.total_etiqueta)+'</b>'+(p.modalidade==='beneficio'?' · Com benefício: <b>'+fmt.brl(p.total_beneficio)+'</b>':'')+'</p>'+
        (p.pix_apos_aprovacao?'<p>'+(p.recebido_em?'Recebimento confirmado.':'Pix solicitado · confira o recebimento antes de dar baixa.')+'</p>':'')+
        (p.referencia?'<p>Autorização: '+retPolEsc(p.referencia)+'</p>':'')+
        (p.decidido_em?'<p>Decisão de '+retPolEsc(p.decisor_nome)+' em '+data(p.decidido_em)+(p.motivo_decisao?' · '+retPolEsc(p.motivo_decisao):'')+'</p>':'')+
        (p.editado_em?'<p>Corrigido em '+data(p.editado_em)+' · '+retPolEsc(p.motivo_edicao)+'</p>':'')+
        (p.ciencia_em?'<p>Ciência registrada em '+data(p.ciencia_em)+'</p>':'')+
        (p.divergencia?'<p><b>Divergência:</b> '+retPolEsc(p.divergencia)+'</p>':'')+(p.resolucao?'<p><b>Tratativa:</b> '+retPolEsc(p.resolucao)+'</p>':'')+
        (botoes.length?'<div class="ret-politica-acoes">'+botoes.join('')+'</div>':'')+
        '<div id="ret-edicao-'+Number(p.id)+'"></div></article>';
  };
  box.innerHTML='<details id="ret-politica-conferencia" class="ret-politica-painel" '+((novasPendencias||((!equipe||fila.length>0)&&(detalhesAberto??pend>0)))?'open':'')+'><summary>Conferência e aprovações'+(pend?' · '+pend+' para conferir':'')+'</summary>'+
    '<p style="margin-top:8px">'+(equipe?'Após a aprovação, consulte o lançamento na lista de retiradas abaixo.':'O desconto depende de aprovação do proprietário. Dar ciência não autoriza desconto em folha.')+'</p>'+
    (permissoesRet.aprovarDesconto&&fila.length?'<div class="ret-aprov-kpis"><div><small>Pendências</small><b>'+fila.length+'</b></div><div><small>Total etiqueta</small><b>'+fmt.brl(fila.reduce((s,p)=>s+Number(p.total_etiqueta),0))+'</b></div><div><small>Total benefício</small><b>'+fmt.brl(fila.reduce((s,p)=>s+Number(p.total_beneficio),0))+'</b></div></div><div class="ret-aprov-bar"><label><input type="checkbox" id="ret-aprov-todos" onchange="selecionarRetPolTodos(this.checked)"> Todas visíveis</label><b id="ret-aprov-contagem"></b><button class="btn btn-s" data-ret-lote onclick="decidirRetPolLote(\'aprovar\')">Aprovar selecionadas</button><button class="btn btn-s" data-ret-lote onclick="decidirRetPolLote(\'recusar\')">Recusar selecionadas</button></div>':'')+(fila.map(card).join('')||'<p style="padding:8px 0">'+(equipe?'Nenhuma aprovação pendente.':'Nenhum registro neste período.')+'</p>')+'</details>';
  if(tratativas.length)box.insertAdjacentHTML('beforeend','<details id="ret-politica-tratativas" class="ret-politica-painel" '+((tratativasAbertas??true)?'open':'')+'><summary>Cobranças e divergências · '+tratativas.length+'</summary>'+tratativas.map(card).join('')+'</details>');
  if(historico.length)box.insertAdjacentHTML('beforeend','<details id="ret-politica-historico" class="ret-politica-painel" '+(historicoAberto?'open':'')+'><summary>Histórico de decisões · '+historico.length+'</summary>'+historico.map(card).join('')+'</details>');
  if(permissoesRet.aprovarDesconto){
    box.insertAdjacentHTML('beforeend','<details id="ret-politica-regras" class="ret-politica-painel" '+(regrasAbertas?'open':'')+'><summary>Exclusões e suspensões do benefício</summary>'+
      '<p>Cadastre pelo código produtos promocionais ou excluídos. Para suspender o benefício de alguém, registre o motivo após a apuração.</p>'+
      '<div class="ret-politica-acoes"><input class="flt" id="ret-excluir-codigo" placeholder="Código do produto"><button class="btn btn-s" onclick="retPoliticaRestringir(\'produto\')">Excluir produto do benefício</button></div>'+
      '<div class="ret-politica-acoes"><select class="flt" id="ret-suspender-func"><option value="">Funcionário</option>'+funcionarios.map(f=>'<option value="'+Number(f.id)+'">'+retPolEsc(f.nome)+'</option>').join('')+'</select>'+
      '<button class="btn btn-s" onclick="retPoliticaRestringir(\'funcionario\')">Suspender benefício</button></div><div id="ret-restricoes-lista"></div></details>');
    carregarRestricoesRet();
  }
  atualizarRetPolSelecao();
}
async function acaoRetPolitica(id,acao,btn){
  if(retPolLote)return;
  if(btn.disabled)return;
  const p=retPolLinhas.find(x=>Number(x.id)===id);if(!p)return;
  const dados={versao:Number(p.versao||0)};
  if(['recusar','divergencia','resolver'].includes(acao)){
    dados.motivo=prompt(acao==='resolver'?'Descreva a tratativa da divergência:':acao==='recusar'?'Justifique a recusa. O produto será cobrado pelo preço de etiqueta:':'Informe o motivo:');
    if(!dados.motivo?.trim())return;
  }else if(acao==='aprovar_pix'){
    if(!confirm('Aprovar o desconto e confirmar que recebeu '+fmt.brl(p.total_beneficio)+' via Pix na conta da loja?'))return;
    dados.valorRecebido=Number(p.total_beneficio);
  }else if(acao==='receber_etiqueta'){
    const forma=prompt('Confirme que recebeu '+fmt.brl(p.total_etiqueta)+' à vista. Informe: pix, dinheiro, debito, credito, transferencia ou outro.','pix');
    if(forma===null)return;
    dados.formaPagamento=forma.trim().toLowerCase();dados.valorRecebido=p.total_etiqueta;
  }else if(!confirm(acao==='ciencia'?'Confirma que conferiu os itens e valores? Esta ciência não autoriza desconto em folha.':'Aprovar desconto e lançar esta retirada por '+fmt.brl(p.total_beneficio)+'?'))return;
  btn.disabled=true;
  try{
    const d=await api.post('/api/retiradas/politica/'+id+'/'+acao,dados);
    if(!d.ok){toast(d.erro||'Não foi possível concluir a ação.');return;}
    toast(acao==='aprovar_pix'?'Desconto aprovado e Pix registrado.':acao==='aprovar'?'Desconto aprovado. Confira na lista de retiradas.':acao==='recusar'?'Recusa registrada. A cobrança pelo preço de etiqueta está pendente.':'Ação registrada.');await contextoRetPolitica().atualizar();
  }finally{btn.disabled=false;}
}
function abrirEdicaoRetPolitica(id){
  if(retPolLote)return;
  const p=retPolLinhas.find(x=>Number(x.id)===id);
  const el=document.getElementById('ret-edicao-'+id);
  if(!el||!p||p.status!=='aguardando'||!contextoRetPolitica().permissoes.aprovarDesconto)return;
  el.innerHTML='<form class="ret-politica-item" onsubmit="return enviarEdicaoRetPolitica('+id+',event)"><strong>Corrigir pedido antes de decidir</strong>'+
    '<p>Altere quantidade ou custo unitário somente desta retirada. Use quantidade zero para remover um item. Produtos sem benefício mantêm a etiqueta.</p>'+
    p.itens.map(i=>'<div class="ret-aprov-edit"><strong>'+retPolEsc(i.descricao)+'</strong><label>Quantidade / kg <input class="flt" type="number" name="qtd" min="0" max="999999" step="0.001" required value="'+Number(i.qtd)+'"></label><label>Custo unitário (R$) <input class="flt" type="number" name="custo" min="0.0001" max="999999" step="0.0001" required '+(i.sem_beneficio?'readonly':'')+' value="'+Number(i.beneficio)+'"></label><small>Etiqueta: '+fmt.brl(i.etiqueta)+'</small></div>').join('')+
    '<label style="display:block">Motivo da correção <input class="flt" name="motivo" required maxlength="1000"></label>'+
    '<div class="ret-politica-acoes"><button type="submit" class="btn btn-s">Salvar correção</button>'+
    '<button type="button" class="btn btn-s" onclick="this.form.remove()">Cancelar</button></div></form>';
  el.querySelector('input')?.focus();
}
function enviarEdicaoRetPolitica(id,event){
  event.preventDefault();
  const form=event.currentTarget,btn=form.querySelector('button[type=submit]');
  if(btn.disabled)return false;
  const p=retPolLinhas.find(x=>Number(x.id)===id);
  if(!p)return false;
  const dados={versao:Number(p.versao||0),motivo:form.elements.motivo.value.trim(),
    quantidades:Array.from(form.querySelectorAll('[name=qtd]'),el=>el.valueAsNumber),custos:Array.from(form.querySelectorAll('[name=custo]'),el=>el.valueAsNumber)};
  if(!dados.motivo){toast('Informe o motivo da correção.');return false;}
  btn.disabled=true;
  api.post('/api/retiradas/politica/'+id+'/editar',dados).then(async d=>{
    if(!d.ok){toast(d.erro||'Não foi possível salvar a correção.');return;}
    toast('Correção registrada. Confira os valores antes de decidir.');
    await contextoRetPolitica().atualizar();
  }).catch(()=>toast('Não foi possível confirmar a correção. Atualize para conferir.')).finally(()=>{btn.disabled=false;});
  return false;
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

function atualizarRetPolSelecao(){
 const checks=[...document.querySelectorAll('[data-ret-aprov]')];const n=checks.filter(c=>c.checked).length;
 const c=document.getElementById('ret-aprov-contagem'),t=document.getElementById('ret-aprov-todos');
 if(c)c.textContent=n+' selecionada(s)';if(t){t.checked=!!checks.length&&n===checks.length;t.indeterminate=n>0&&n<checks.length;t.disabled=retPolLote;}
 document.querySelectorAll('[data-ret-lote]').forEach(b=>b.disabled=retPolLote||!n);
}
function selecionarRetPol(id,v){if(v)retPolSelecionados.add(id);else retPolSelecionados.delete(id);atualizarRetPolSelecao();}
function selecionarRetPolTodos(v){document.querySelectorAll('[data-ret-aprov]').forEach(c=>{c.checked=v;selecionarRetPol(Number(c.dataset.retAprov),v);});}
async function decidirRetPolLote(acao){
 if(retPolLote||!contextoRetPolitica().permissoes.aprovarDesconto)return;
 const ids=[...retPolSelecionados],linhas=retPolLinhas.filter(p=>ids.includes(Number(p.id))&&p.status==='aguardando'&&!(p.divergencia_em&&!p.resolvido_em));
 if(!linhas.length)return;
 const motivo=acao==='recusar'?prompt('Motivo da recusa de todos os selecionados. Será cobrado o preço de etiqueta.'):null;
 if(acao==='recusar'&&!motivo?.trim())return;
 if(acao==='aprovar'&&!confirm('Aprovar '+linhas.length+' retirada(s), total '+fmt.brl(linhas.reduce((s,p)=>s+Number(p.total_beneficio),0))+'? Nenhum Pix será confirmado automaticamente.'))return;
 retPolLote=true;atualizarRetPolSelecao();let ok=0;const erros=[];
 try{for(const p of linhas){try{const d=await api.post('/api/retiradas/politica/'+p.id+'/'+acao,{versao:Number(p.versao||0),motivo});if(d.ok){ok++;retPolSelecionados.delete(Number(p.id));}else erros.push('#'+p.id+' '+(d.erro||'Falha'));}catch(e){erros.push('#'+p.id+' Não confirmado');}}await contextoRetPolitica().atualizar();toast(ok+' concluída(s), '+erros.length+' não concluída(s).');if(erros.length)alert(erros.join('\n'));}finally{retPolLote=false;atualizarRetPolSelecao();}
}
