'use strict';
(() => {
  const $=id=>document.getElementById(id);
  const api=window.BB.api,url='/api/caixa-dinheiro';
  const brl=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
  const dinheiro=v=>brl.format(Number(v)/100);
  const hora=v=>new Date(v).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'});
  const data=v=>v.split('-').reverse().join('/');
  const nomes={cega:'Contagem cega',abertura:'Abertura',ajuste_troco:'Ajuste de troco',contagem:'Contagem',sangria:'Sangria',recebimento:'Recebimento no escritório',
    fechamento:'Fechamento',inicio_escritorio:'Saldo inicial do escritório',entrada_escritorio:'Entrada no escritório',saida_escritorio:'Saída do escritório',
    conferencia_escritorio:'Conferência do escritório',config:'Limites da loja'};
  let estado,sequencia=0,acao,origem,enviando=false,tentativa;
  const criar=(tag,texto,classe)=>{const e=document.createElement(tag);e.textContent=texto;if(classe)e.className=classe;return e;};
  const par=(pai,texto,classe)=>pai.append(criar('p',texto,classe));
  function botao(pai,rotulo,fn,classe){
    const b=criar('button',rotulo,classe);b.type='button';b.addEventListener('click',fn);pai.append(b);
  }
  function escrever(e,d){
    const f=d.detalhes||{};
    const top=criar('div','','event-top');top.append(criar('strong',nomes[d.tipo]||d.tipo),criar('span',dinheiro(d.valor),'event-money'));e.append(top);
    par(e,(d.nome||'Responsável não identificado')+' · '+hora(d.criado_em)+(d.origem_id?' · Origem #'+d.origem_id:''),'event-meta');
    if(f.saldoAnterior!==undefined)par(e,'Saldo anterior: '+dinheiro(f.saldoAnterior)+' · Novo saldo: '+dinheiro(f.saldoAtual),'muted');
    if(f.esperado!==undefined)par(e,'Esperado: '+dinheiro(f.esperado)+' · Diferença: '+dinheiro(f.diferenca),f.diferenca?'alerta':'ok');
    if(d.tipo==='ajuste_troco')par(e,'Troco de '+f.alvo+': '+dinheiro(f.anterior)+' → '+dinheiro(d.valor));
    if(f.xmenu)par(e,'Origem XMenu: '+dinheiro(f.xmenu.valor)+' · Ajuste: '+dinheiro(f.xmenu.ajuste)+(f.xmenu.motivo?' · '+f.xmenu.motivo:''),'muted');
    if(f.troco!==undefined)par(e,'Troco reservado: '+dinheiro(f.troco));
    if(f.denominacoes)par(e,'Contagem: '+Object.entries(f.denominacoes).filter(([,q])=>q>0).sort((a,b)=>Number(b[0])-Number(a[0])).map(([d,q])=>q+' × '+dinheiro(d)).join(' · '),'muted');
    if(f.notas)par(e,'Notas altas contadas: '+f.notas);
    if(f.destino||f.motivo||f.referencia)par(e,[f.motivo,f.destino,f.referencia].filter(Boolean).join(' · '));
    if(f.retiradoPor)par(e,'Retirado por: '+f.retiradoPor);
    if(f.observacao)par(e,f.observacao,'muted');
  }
  async function carregar(dia=$('dia').value){
    const vez=++sequencia;
    $('status').textContent='Carregando…';$('conteudo').hidden=true;
    try{
      const resposta=await api.get(url+(dia?'?dia='+encodeURIComponent(dia):''));
      if(vez!==sequencia)return;
      if(!resposta.ok)throw Error(resposta.erro||'Falha ao consultar o caixa.');
      estado=resposta.data;$('dia').value=estado.dia;$('dia').max=estado.hoje;
      render();$('status').textContent='';$('conteudo').hidden=false;
    }catch(e){if(vez===sequencia)$('status').textContent=e.message||'Não foi possível carregar.';}
  }
  function render(){
    for(const id of ['overview','approval-list','pendencias','caixa-resumo','caixa-acoes','escritorio-resumo','escritorio-acoes','sangrias','historico'])$(id).replaceChildren();
    const {eventos,sangrias,abertos,config}=estado;
    const atual=estado.hoje===estado.dia,abertura=eventos.find(e=>e.tipo==='abertura'),fechamento=eventos.find(e=>e.tipo==='fechamento');
    const contagem=eventos.find(e=>['contagem','fechamento','abertura'].includes(e.tipo));
    const depois=contagem?eventos.filter(e=>e.tipo==='sangria'&&e.id>contagem.id):[];
    const pendentes=sangrias.filter(s=>s.recebido===null);
    const divergentes=sangrias.filter(s=>s.recebido!==null&&s.recebido!==s.valor);
    if(pendentes.length)par($('pendencias'),pendentes.length+' sangria(s) aguardando conferência · '+dinheiro(pendentes.reduce((s,e)=>s+e.valor,0))+' em trânsito.','alerta');
    if(divergentes.length)par($('pendencias'),divergentes.length+' sangria(s) desta data com diferença de recebimento.','alerta');
    if(abertos.length){
      par($('pendencias'),'Falta fechamento em '+abertos.length+' dia(s). Selecione a data para concluir.','alerta');
      const div=criar('div','','acoes');$('pendencias').append(div);
      for(const ab of abertos.slice(0,7))botao(div,data(ab.dia),()=>carregar(ab.dia));
    }
    const aprovacoes=(estado.pedidos||[]).filter(p=>p.status==='pendente');
    $('approval-panel').hidden=!estado.escritorio;
    if(estado.escritorio&&!aprovacoes.length)par($('approval-list'),'Nenhuma correção aguardando aprovação.','empty-state');
    for(const p of aprovacoes){
      const item=criar('article','','linha-registro');$('approval-list').append(item);
      par(item,'Correção #'+p.id+' · '+nomes[p.tipo]+' · '+data(p.dia)+' · '+p.status,p.status==='pendente'?'alerta':'muted');
      par(item,p.nome+' · '+dinheiro(p.anterior.valor)+' → '+dinheiro(p.proposta.valor));
      if(p.tipo==='fechamento')par(item,'Troco: '+dinheiro(p.anterior.detalhes.troco)+' → '+dinheiro(p.proposta.detalhes.troco));
      if(['contagem','fechamento'].includes(p.tipo))par(item,'PDV: '+dinheiro(p.anterior.detalhes.liquido)+' → '+dinheiro(p.proposta.detalhes.liquido));
      par(item,p.justificativa);
      const acoes=criar('div','','acoes');item.append(acoes);
      if(estado.aprova&&p.status==='pendente')for(const status of ['aprovada','rejeitada'])botao(acoes,status==='aprovada'?'Aprovar':'Rejeitar',async()=>{
        if(!confirm('Confirmar decisão: '+status+'?'))return;
        try{const r=await api.post(url+'/correcoes/decidir',{id:p.id,status});if(!r.ok)throw Error(r.erro);await carregar();}catch(e){alert(e.message);}
      });
    }
    const resumo=$('caixa-resumo');
    par(resumo,fechamento?'Fechado':estado.cega?'Fechamento em andamento':abertura?'Aberto':'Sem abertura', 'status-pill '+(fechamento||abertura&&!estado.cega?'good':estado.cega?'warn':''));
    const ajuste=alvo=>alvo&&eventos.find(x=>x.tipo==='ajuste_troco'&&x.origem_id===alvo.id);
    const trocoInicial=ajuste(abertura)?.valor??abertura?.valor;
    const trocoFinal=ajuste(fechamento)?.valor??fechamento?.detalhes.troco;
    const card=(label,valor,nota,classe='')=>{const el=criar('div','','overview-item '+classe);$('overview').append(el);par(el,label,'k-label');el.append(criar('strong',valor));par(el,nota,'muted');};
    card('Situação do caixa',fechamento?'Fechado':estado.cega?'Em fechamento':abertura?'Aberto':'Sem abertura',data(estado.dia),fechamento||abertura&&!estado.cega?'good':estado.cega?'attention':'');
    card('Troco inicial',abertura?dinheiro(trocoInicial):'—','Valor registrado na abertura');
    if(estado.escritorio)card('Saldo no escritório',Number(estado.saldo?.inicializado)?dinheiro(estado.saldo.saldo):'—','Saldo atual registrado');
    if(estado.escritorio){card('Aprovações pendentes',String(aprovacoes.length),'Solicitações de todas as datas',aprovacoes.length?'attention':'good');$('hist-gerencial').textContent='Histórico e aprovações'+(aprovacoes.length?' ('+aprovacoes.length+')':'');}
    else card('Sangrias pendentes',String(pendentes.length),'Aguardando recebimento',pendentes.length?'attention':'good');
    if(abertura)par(resumo,'Troco inicial: '+dinheiro(trocoInicial));
    if(fechamento)par(resumo,'Troco reservado vigente: '+dinheiro(trocoFinal));
    if(config)par(resumo,'Limite de dinheiro no caixa: '+dinheiro(config.valor),'muted');
    else par(resumo,'A gerência precisa configurar o limite de dinheiro no caixa.','muted');
    if(!fechamento&&atual)par(resumo,'Recebeu nota de R$ 100 ou R$ 200? Retire na hora, encaminhe ao escritório e registre a sangria com o motivo Notas altas.','alerta');
    if(contagem&&contagem.tipo!=='abertura'){
      escrever(resumo,contagem);
      const delta=trocoInicial-(contagem.detalhes.trocoAbertura??abertura.valor);
      if(delta&&Number.isSafeInteger(contagem.detalhes.esperado)){
        const revisto=contagem.detalhes.esperado+delta;
        par(resumo,'Com o troco corrigido — esperado: '+dinheiro(revisto)+' · diferença: '+dinheiro(contagem.valor-revisto),'alerta');
      }
    }
    if(config&&contagem&&!fechamento){
      const estimado=contagem.valor-depois.reduce((s,e)=>s+e.valor,0);
      if(estimado>=config.valor)par(resumo,'Limite atingido na última conferência, descontadas as sangrias posteriores. Registre a sangria.','alerta');
    }
    const add=(pai,rotulo,tipo)=>botao($(pai),rotulo,()=>abrir(tipo),['abertura','cega','fechamento','entrada_escritorio','inicio_escritorio'].includes(tipo)?'principal':'');
    if(!abertura&&atual)add('caixa-acoes','Abrir com troco','abertura');
    if(estado.trocoRetroativo){
      if(!abertura)add('caixa-acoes','Lançar troco anterior','abertura');
      if(abertura)botao($('caixa-acoes'),'Corrigir troco de abertura',()=>abrir('ajuste_troco',{alvo:'abertura',valor:trocoInicial}));
      if(fechamento)botao($('caixa-acoes'),'Corrigir troco reservado',()=>abrir('ajuste_troco',{alvo:'fechamento',valor:trocoFinal}));
    }
    if(abertura&&!fechamento){
      if(atual&&!estado.cega){add('caixa-acoes','Conferir dinheiro','contagem');add('caixa-acoes','Registrar sangria','sangria');}
      if(estado.cega){par(resumo,'Contagem bloqueada: '+dinheiro(estado.cega.valor),'ok');add('caixa-acoes','Concluir fechamento','fechamento');}else add('caixa-acoes','Iniciar fechamento cego','cega');
    }
    $('hist-nav').hidden=!estado.escritorio;
    if(!estado.escritorio){histSeq++;histData=null;$('hist-kpis').replaceChildren();$('hist-resultados').replaceChildren();abaHist(false);}
    $('hist-inicio').max=$('hist-fim').max=estado.hoje;
    $('escritorio').hidden=!estado.escritorio;
    if(estado.escritorio){
      const iniciado=Number(estado.saldo.inicializado)>0;
      par($('escritorio-resumo'),iniciado?'Saldo atual registrado':'Informe o dinheiro que já existe no escritório para começar.','muted');
      if(iniciado)par($('escritorio-resumo'),dinheiro(estado.saldo.saldo),'saldo-hero');
      const ultima=eventos.find(e=>e.tipo==='conferencia_escritorio');
      if(ultima)par($('escritorio-resumo'),'Conferência do dia: '+dinheiro(ultima.valor)+' · '+ultima.nome+' · '+hora(ultima.criado_em),'muted');
      else par($('escritorio-resumo'),'Nenhuma conferência do escritório nesta data.','muted');
      if(atual){
        if(!iniciado)add('escritorio-acoes','Registrar saldo inicial','inicio_escritorio');
        if(iniciado){add('escritorio-acoes','Registrar entrada','entrada_escritorio');add('escritorio-acoes','Registrar saída','saida_escritorio');add('escritorio-acoes','Conferir escritório','conferencia_escritorio');}
        botao($('escritorio-acoes'),config?'Alterar limites':'Configurar limites',()=>abrir('config'));
      }
    }
    for(const s of sangrias){
      const item=criar('article','','linha-registro');$('sangrias').append(item);
      const estadoS=s.recebido===null?'Aguardando entrada':s.recebido===s.valor?'Conciliada':'Valor divergente';
      const top=criar('div','','event-top');top.append(criar('strong','Sangria #'+s.id),criar('span',dinheiro(s.valor),'event-money'));item.append(top);
      par(item,estadoS,'status-pill '+(s.recebido===null?'warn':s.recebido===s.valor?'good':'bad'));
      par(item,s.nome+' · '+hora(s.criado_em)+' · PDV: '+s.detalhes.referencia+' · '+s.detalhes.motivo,'muted');
      if(s.detalhes.observacao)par(item,s.detalhes.observacao,'muted');
      if(s.recebido===null&&estado.escritorio&&Number(estado.saldo.inicializado)>0)
        botao(item,'Conferir chegada no escritório',()=>abrir('recebimento',s));
      if(s.recebido!==null){
        par(item,'Contado: '+dinheiro(s.recebido)+' · '+s.recebido_por+' · '+hora(s.recebido_em),'muted');
        if(s.recebido!==s.valor){par(item,'Diferença: '+dinheiro(s.recebido-s.valor),'alerta');par(item,s.conferido?.observacao||'');}
      }
    }
    if(!sangrias.length)par($('sangrias'),'Nenhuma sangria registrada ou aguardando conferência.','empty-state');
    for(const d of eventos){
      const item=criar('article','','linha-registro');$('historico').append(item);escrever(item,d);
      if(estado.escritorio&&!['config','ajuste_troco'].includes(d.tipo)&&!(estado.pedidos||[]).some(p=>p.evento_id===d.id&&p.status==='pendente'))botao(item,'Solicitar correção',()=>abrir('correcao',d));
    }
    if(!eventos.length)par($('historico'),'Sem registros nesta data.','empty-state');
  }
  let histSeq=0,histData=null;
  function abaHist(ativa){
    if(ativa&&!estado?.escritorio)return;
    $('hist-area').hidden=!ativa;$('operacao-area').hidden=ativa;
    $('hist-operacao').setAttribute('aria-pressed',String(!ativa));$('hist-gerencial').setAttribute('aria-pressed',String(ativa));
    if(ativa){if(!$('hist-fim').value){$('hist-fim').value=estado.hoje;$('hist-inicio').value=estado.hoje.slice(0,8)+'01';}consultarHist();}
  }
  async function consultarHist(){
    if(!estado?.escritorio)return;
    const vez=++histSeq;histData=null;$('hist-kpis').replaceChildren();$('hist-resultados').replaceChildren();$('hist-status').textContent='Consultando…';
    try{
      const r=await api.get(url+'/historico?inicio='+encodeURIComponent($('hist-inicio').value)+'&fim='+encodeURIComponent($('hist-fim').value));
      if(vez!==histSeq)return;if(!r.ok)throw Error(r.erro);histData=r.data;renderHist();$('hist-status').textContent='';
    }catch(e){if(vez===histSeq)$('hist-status').textContent=e.message||'Não foi possível consultar o histórico.';}
  }
  function renderHist(){
    if(!histData)return;
    const h=histData,k=$('hist-kpis'),out=$('hist-resultados');k.replaceChildren();out.replaceChildren();
    const ev=h.eventos,conf=ev.filter(e=>['contagem','fechamento','conferencia_escritorio'].includes(e.tipo));
    const divs=ev.filter(e=>Number(e.detalhes?.diferenca||0)!==0);
    const mov=ev.filter(e=>['inicio_escritorio','recebimento','entrada_escritorio','saida_escritorio'].includes(e.tipo));
    const pend=h.pedidos.filter(p=>p.status==='pendente');
    const ultimo=ev.find(e=>['contagem','fechamento','abertura'].includes(e.tipo));
    const cega=h.cegas[0], cegaMaisRecente=cega&&(!ultimo||new Date(cega.criado_em)>new Date(ultimo.criado_em));
    const saldoFim=Number(h.anterior.saldo)+mov.reduce((a,e)=>a+(e.tipo==='saida_escritorio'?-e.valor:e.valor),0);
    const indicador=(titulo,valor,nota)=>{const d=criar('div','','hist-kpi');k.append(d);par(d,titulo,'muted');d.append(criar('strong',valor));if(nota)par(d,nota,'muted');};
    indicador('Último valor contado / abertura',cegaMaisRecente?dinheiro(cega.valor):ultimo?dinheiro(ultimo.valor):'—',cegaMaisRecente?'Contagem cega · '+data(cega.dia):ultimo?nomes[ultimo.tipo]+' · '+data(ultimo.dia):'Sem registro no período');
    indicador('Escritório — saldo no fim do período',Number(h.anterior.inicializado)||mov.some(e=>e.tipo==='inicio_escritorio')?dinheiro(saldoFim):'—','Saldo atual: '+(Number(h.saldo.inicializado)?dinheiro(h.saldo.saldo):'não inicializado'));
    indicador('Conferências realizadas',String(conf.length),'Contagens, fechamentos e escritório');
    indicador('Divergências registradas',String(divs.length),'Sobras: '+dinheiro(divs.reduce((a,e)=>a+Math.max(0,Number(e.detalhes.diferenca)),0))+' · Faltas: '+dinheiro(divs.reduce((a,e)=>a+Math.max(0,-Number(e.detalhes.diferenca)),0)));
    indicador('Correções pendentes',String(pend.length),'Inclui solicitações anteriores ao período');
    const filtro=$('hist-tipo').value;
    function tabela(titulo,headers,rows){
      out.append(criar('h2',titulo));if(!rows.length){par(out,'Nenhum registro encontrado.','muted');return null;}
      const w=criar('div','','hist-table'),t=criar('table',''),th=criar('thead',''),tr=criar('tr',''),tb=criar('tbody','');w.append(t);t.append(th,tb);th.append(tr);out.append(w);
      for(const v of headers)tr.append(criar('th',v));
      for(const vals of rows){const row=criar('tr','');tb.append(row);for(const v of vals){const td=criar('td','');if(v instanceof Node)td.append(v);else td.textContent=v;row.append(td);}}
      return tb;
    }
    const valor=v=>v===undefined||v===null?'—':dinheiro(v);
    if(filtro!=='correcoes'){
      const lista=ev.filter(e=>filtro==='todos'||filtro==='conferencias'&&conf.includes(e)||filtro==='divergencias'&&divs.includes(e)||filtro==='caixa'&&['abertura','ajuste_troco','contagem','sangria','fechamento'].includes(e.tipo)||filtro==='escritorio'&&!['abertura','ajuste_troco','contagem','sangria','fechamento'].includes(e.tipo));
      tabela('Movimentações e conferências',['Data / hora','Registro','Valor','Esperado','Diferença','Saldo escritório','Responsável','Detalhes'],lista.map(e=>{
        const f=e.detalhes||{},det=criar('details','');det.append(criar('summary','Ver registro #'+e.id));escrever(det,e);
        const diff=criar('span',valor(f.diferenca),Number(f.diferenca)?'alerta':'');
        return [data(e.dia)+' · '+hora(e.criado_em),nomes[e.tipo]||e.tipo,valor(e.valor),valor(f.esperado),diff,valor(f.saldoAtual),e.nome||'Usuário #'+e.usuario_id,det];
      }));
      if(['todos','conferencias','caixa'].includes(filtro))tabela('Contagens cegas originais',['Data','Contado','Responsável','Registro','Situação'],h.cegas.map(c=>[data(c.dia),dinheiro(c.valor),c.nome||'Usuário #'+c.usuario_id,hora(c.criado_em),ev.some(e=>e.dia===c.dia&&e.tipo==='fechamento')?'Fechamento registrado':'Aguardando conclusão']));
    }
    if(['todos','correcoes'].includes(filtro)){
      tabela('Alterações e aprovações',['Data do lançamento','Alteração','Solicitante','Justificativa','Decisão','Ações'],h.pedidos.map(p=>{
        const d=criar('details','');d.append(criar('summary',dinheiro(p.anterior.valor)+' → '+dinheiro(p.proposta.valor)));
        for(const [ch,rot] of [['troco','Troco'],['liquido','PDV']])if(p.anterior.detalhes?.[ch]!==undefined||p.proposta.detalhes?.[ch]!==undefined)par(d,rot+': '+valor(p.anterior.detalhes?.[ch])+' → '+valor(p.proposta.detalhes?.[ch]));
        const a=criar('div','','acoes');if(h.aprova&&p.status==='pendente')for(const status of ['aprovada','rejeitada'])botao(a,status==='aprovada'?'Aprovar':'Rejeitar',async()=>{
          if(!confirm('Confirmar decisão sobre a correção #'+p.id+'?'))return;
          for(const b of a.querySelectorAll('button'))b.disabled=true;
          try{const r=await api.post(url+'/correcoes/decidir',{id:p.id,status});if(!r.ok)throw Error(r.erro);await carregar();await consultarHist();}catch(e){alert(e.message);for(const b of a.querySelectorAll('button'))b.disabled=false;}
        });else a.textContent='—';
        return [data(p.dia)+' · #'+p.evento_id,d,(p.nome||'Usuário #'+p.solicitante)+' · '+hora(p.criado_em),p.justificativa,p.status+(p.decidido_em?' · '+(p.decisor_nome||'Usuário #'+p.decisor)+' · '+hora(p.decidido_em):''),a];
      }));
    }
  }
  $('approval-open').onclick=()=>{$('hist-tipo').value='correcoes';abaHist(true);};
  $('hist-operacao').onclick=()=>abaHist(false);$('hist-gerencial').onclick=()=>abaHist(true);$('hist-buscar').onclick=consultarHist;$('hist-tipo').onchange=renderHist;
  function campo(nome,rotulo,{tipo='moeda',opcoes=[],opcional=false,valor=''}={}){
    const label=criar('label',rotulo,'campo');
    const el=document.createElement(tipo==='lista'?'select':'input');el.name=nome;el.required=!opcional;
    if(tipo==='lista'){
      el.append(new Option('Selecione',''));
      for(const op of opcoes)el.append(new Option(op,op));
    }else{
      el.type=tipo==='numero'?'number':'text';el.maxLength=tipo==='moeda'?18:400;
      if(tipo==='moeda'){el.inputMode='decimal';el.placeholder='0,00';}
      if(tipo==='numero'){el.min=0;el.max=10000;el.step=1;}
    }
    el.value=valor;label.append(el);$('campos').append(label);
  }
  function abrir(tipo,s=null){
    acao=tipo;origem=s;tentativa=null;$('campos').replaceChildren();$('erro-form').hidden=true;
    if(tipo==='correcao'){
      $('titulo-modal').textContent='Solicitar correção';
      $('ajuda').textContent=nomes[s.tipo]+' · valor atual: '+dinheiro(s.valor)+'. O saldo só muda após aprovação.';
      const fmt=v=>(Number(v)/100).toFixed(2).replace('.',',');
      campo('valor','Novo valor (R$)',{valor:fmt(s.valor)});
      if(['contagem','fechamento'].includes(s.tipo))campo('liquido','Movimento líquido PDV (R$)',{valor:fmt(s.detalhes.liquido)});
      if(s.tipo==='fechamento')campo('troco','Troco reservado (R$)',{valor:fmt(s.detalhes.troco)});
      campo('justificativa','Justificativa obrigatória',{tipo:'texto'});
      $('modal').showModal();return;
    }
    $('titulo-modal').textContent=nomes[tipo];
    $('ajuda').textContent=tipo==='cega'?'Conte o dinheiro antes de consultar o PDV. Após salvar, o valor fica bloqueado.':tipo==='ajuste_troco'?'Valor atual: '+dinheiro(s.valor)+'. O registro original ficará no histórico.':tipo==='recebimento'?'Sangria #'+s.id+' · Saiu do caixa: '+dinheiro(s.valor)+'. Conte o que chegou e registre o valor real.':
      tipo==='entrada_escritorio'?'Saldo atual: '+dinheiro(estado.saldo.saldo)+'. Informe apenas o dinheiro novo recebido, sem repetir sangrias já registradas.':tipo==='conferencia_escritorio'?'Conte todo o dinheiro existente. Esta operação não altera o saldo.':
      tipo==='sangria'?'Para notas de R$ 100 ou R$ 200, informe o valor total retirado e selecione Notas altas. O escritório confirma a chegada.':
      ['contagem','fechamento'].includes(tipo)?'Informe os valores acumulados do dia no PDV. As sangrias registradas aqui serão subtraídas pelo sistema.':'';
    const rotulos={cega:'Dinheiro efetivamente contado (R$)',ajuste_troco:'Novo valor do troco (R$)',abertura:'Troco de abertura (R$)',config:'Valor que aciona a sangria (R$)',contagem:'Dinheiro contado no caixa (R$)',
      fechamento:'Dinheiro contado no fechamento (R$)',recebimento:'Valor contado no escritório (R$)',sangria:'Valor retirado do caixa (R$)',
      inicio_escritorio:'Dinheiro já existente no escritório (R$)',entrada_escritorio:'Valor recebido (R$)',saida_escritorio:'Valor retirado do escritório (R$)',conferencia_escritorio:'Dinheiro contado no escritório (R$)'};
    campo('valor',rotulos[tipo],{valor:tipo==='config'&&estado.config?(estado.config.valor/100).toFixed(2).replace('.',','):''});
    if(tipo==='fechamento'){const v=$('campos').querySelector('[name=valor]');v.value=(estado.cega.valor/100).toFixed(2).replace('.',',');v.readOnly=true;}
    if(['cega','contagem','conferencia_escritorio','recebimento'].includes(tipo)){
      const painel=criar('details','','contagem-assistida');
      painel.append(criar('summary','Contar por cédulas e moedas (opcional)'));
      const grade=criar('div','','grade-denominacoes');painel.append(grade);
      const total=criar('p','Total contado: '+dinheiro(0),'ok');painel.append(total);
      const valor=$('campos').querySelector('[name=valor]');
      const ds=[20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1];
      for(const d of ds){
        const label=criar('label',dinheiro(d),'campo');const inp=document.createElement('input');
        inp.type='number';inp.min=0;inp.max=10000;inp.step=1;inp.inputMode='numeric';inp.value='0';inp.dataset.denom=String(d);label.append(inp);grade.append(label);
      }
      const calcular=()=>{const n=[...grade.querySelectorAll('input')].reduce((s,i)=>s+Number(i.dataset.denom)*Number(i.value||0),0);total.textContent='Total contado: '+dinheiro(n);if(painel.open)valor.value=(n/100).toFixed(2).replace('.',',');};
      grade.addEventListener('input',calcular);painel.addEventListener('toggle',()=>{valor.readOnly=painel.open;if(painel.open)calcular();});$('campos').append(painel);
    }
    if(['contagem','fechamento'].includes(tipo)){
      campo('liquido','Movimento líquido em dinheiro do PDV, sem sangrias (R$)');
      if(tipo==='fechamento'){
        const x=estado.xmenu;
        if(x){
          par($('campos'),'XMenu — vendas em dinheiro importadas: '+dinheiro(x.valor)+'. Não inclui ajustes de suprimentos ou outras saídas.','ok');
          campo('fontePDV','Origem do movimento',{tipo:'lista',opcoes:['Manual','XMenu'],valor:'Manual'});
          campo('ajustePDV','Ajuste líquido adicional (R$)',{valor:'0,00',opcional:true});
          campo('motivoPDV','Motivo do ajuste (se houver)',{tipo:'texto',opcional:true});
          const fonte=$('campos').querySelector('[name=fontePDV]'),aj=$('campos').querySelector('[name=ajustePDV]'),mot=$('campos').querySelector('[name=motivoPDV]'),liq=$('campos').querySelector('[name=liquido]');
          const atualizar=()=>{const usa=fonte.value==='XMenu';aj.disabled=mot.disabled=!usa;liq.readOnly=usa;if(usa){try{liq.value=((x.valor+parse(aj.value||'0'))/100).toFixed(2).replace('.',',');}catch{liq.value='';}}};
          fonte.addEventListener('change',atualizar);aj.addEventListener('input',atualizar);atualizar();
        }else par($('campos'),'Sem relatório único de formas de pagamento para esta data. Use o movimento manual ou importe o relatório no módulo Faturamento.','muted');
      }
      par($('campos'),'Vendas em dinheiro + suprimentos − devoluções e outras saídas, sem incluir troco inicial nem as sangrias que você registrou aqui.','muted');
    }
    if(tipo==='fechamento')campo('troco','Troco que ficará no caixa para a próxima abertura (R$)');
    if(tipo==='sangria'){
      campo('referencia','Referência da sangria no PDV (número ou caixa + horário)',{tipo:'texto'});
      campo('motivo','Motivo',{tipo:'lista',opcoes:['Limite atingido','Notas altas','Outro']});
    }
    if(tipo==='entrada_escritorio'){
      campo('motivo','Origem do dinheiro (ex.: fechamento de 23/12)',{tipo:'texto'});
      campo('referencia','Referência ou comprovante (opcional)',{tipo:'texto',opcional:true});
      const resumo=criar('p','Novo saldo: '+dinheiro(estado.saldo.saldo),'ok');$('campos').append(resumo);
      $('campos').querySelector('[name=valor]').addEventListener('input',e=>{try{resumo.textContent='Novo saldo: '+dinheiro(Number(estado.saldo.saldo)+parse(e.target.value));}catch{resumo.textContent='Informe o valor recebido.';}});
    }
    if(tipo==='saida_escritorio'){
      campo('retiradoPor','Quem retirou o dinheiro',{tipo:'texto'});
      campo('motivo','Finalidade (ex.: depósito, troco ou despesa)',{tipo:'texto'});
      campo('destino','Destino (ex.: banco, caixa ou fornecedor)',{tipo:'texto'});
      campo('referencia','Referência ou comprovante (opcional)',{tipo:'texto',opcional:true});
    }
    const justificativa=tipo==='ajuste_troco'||(tipo==='abertura'&&estado.trocoRetroativo);
    if(!['config','cega'].includes(tipo))campo('observacao',justificativa?'Motivo ou referência do comprovante':'Observação (obrigatória se houver diferença)',{tipo:'texto',opcional:!justificativa});
    $('modal').showModal();
  }
  function parse(v){
    const texto=String(v||'').trim().replace(/\s/g,'');
    const num=/^-?\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(texto)?texto.replace(/\./g,'').replace(',','.') : texto.replace(',','.');
    if(!/^-?\d+(\.\d{1,2})?$/.test(num))throw Error('Informe valores em reais, como 150,00.');
    return Math.round(Number(num)*100);
  }
  $('formulario').addEventListener('submit',async event=>{
    event.preventDefault();
    if(enviando)return;
    const erro=$('erro-form');erro.hidden=true;
    try{
      const campos=Object.fromEntries(new FormData(event.currentTarget));
      for(const k of ['valor','troco','liquido'])if(k in campos)campos[k]=parse(campos[k]);
      const painel=$('campos').querySelector('.contagem-assistida');
      if(painel?.open)campos.denominacoes=Object.fromEntries([...painel.querySelectorAll('[data-denom]')].map(i=>[i.dataset.denom,Number(i.value||0)]));
      if(campos.fontePDV==='XMenu'){campos.fontePDV='xmenu';campos.xmenuId=estado.xmenu.id;campos.xmenuValor=estado.xmenu.valor;campos.ajustePDV=parse(campos.ajustePDV||'0');}else{delete campos.fontePDV;delete campos.ajustePDV;delete campos.motivoPDV;}
      const payload={...campos,tipo:acao,dia:acao==='recebimento'?estado.hoje:estado.dia,origem:origem?.id,...(acao==='ajuste_troco'?{alvo:origem.alvo,valorAnterior:origem.valor}:{})};
      const chaveDados=JSON.stringify(payload);
      if(tentativa&&tentativa.dados!==chaveDados)
        throw Error('O registro anterior pode ter sido recebido. Reenvie os mesmos dados ou atualize e confira o histórico antes de mudar.');
      if(!tentativa)tentativa={dados:chaveDados,chave:crypto.randomUUID()};
      enviando=true;$('salvar').disabled=true;$('cancelar').disabled=true;
      const res=await api.post(acao==='cega'?url+'/contagem-cega':acao==='correcao'?url+'/correcoes':url,{...payload,evento:origem?.id,chave:tentativa.chave});
      if(!res.ok){if(res.validacao)tentativa=null;throw Error(res.erro||'Não foi possível confirmar o registro.');}
      $('modal').close();await carregar();
      if(!$('conteudo').hidden)$('status').textContent='Registro salvo.';
    }catch(e){erro.textContent=e.message||'Confira o histórico antes de tentar novamente.';erro.hidden=false;}
    finally{enviando=false;$('salvar').disabled=false;$('cancelar').disabled=false;}
  });
  $('cancelar').onclick=()=>$('modal').close();
  $('modal').addEventListener('cancel',e=>{if(enviando)e.preventDefault();});
  $('atualizar').onclick=()=>carregar();
  $('dia').onchange=()=>carregar();
  window.BB.modulo({nome:'caixa-dinheiro',init:()=>carregar(),reload:()=>carregar()});
})();
