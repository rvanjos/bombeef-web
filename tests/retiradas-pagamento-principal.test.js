const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const html=fs.readFileSync('public/retiradas-gestao.html','utf8');
function tela(){const {JSDOM}=require(process.env.JSDOM_PATH),dom=new JSDOM(html,{runScripts:'outside-only',url:'http://localhost/retiradas-gestao.html'}),w=dom.window;
 const data=[{id:1,funcionario_id:7,funcionario_nome:'Ana',descricao:'A',dt_retirada:'2026-08-01',valor_total:30,saldo_restante:10,status:'parcial'},{id:2,funcionario_id:7,funcionario_nome:'Ana',descricao:'B',dt_retirada:'2026-09-01',valor_total:20,saldo_restante:20,status:'pendente'}];
 w.BB={api:{get:async()=>({ok:true,data}),post:async()=>({ok:true,abatimentos:[{},{}]})},fmt:{brl:n=>'R$ '+Number(n).toFixed(2),date:s=>s},toast:()=>{},modulo:()=>{}};
 const src=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).join('\n');w.eval(src+`;retiradas=${JSON.stringify(data)};permissoes={pagamentos:true};carregar=async()=>{};window.testPermissoes=p=>permissoes=p;`);w.document.getElementById('func').innerHTML='<option value="">Todos</option><option value="7">Ana</option>';
 return{dom,w,el:id=>w.document.getElementById(id)};
}
test('tela principal abre pagamento sem navegar para Nova retirada e envia saldo parcial correto',async()=>{const {dom,w,el}=tela();try{await w.abrirPagamentoSaldo(7);assert.ok(el('modal-pag').classList.contains('open'));assert.equal(w.location.pathname,'/retiradas-gestao.html');assert.equal(el('m-valor').value,'30.00');assert.match(el('m-desc').textContent,/2 lançamento/);let body,n=0,done;w.BB.api.post=async(p,b)=>{assert.equal(p,'/api/retiradas/pagamentos');n++;body=b;return new Promise(r=>done=r)};const p=w.confirmarPag();await w.confirmarPag();assert.equal(n,1);assert.equal(body.valorPago,30);assert.equal(body.saldoEsperado,30);assert.equal(body.criterio,'antigas');done({ok:true,abatimentos:[{},{}]});await p;}finally{dom.window.close()}});
test('Pagar item permite quitar todos sem sair do modal',async()=>{const {dom,w,el}=tela();try{await w.abrirPag(1);assert.equal(el('m-valor').value,'10.00');w.quitarSaldoPrincipal();assert.equal(el('m-valor').value,'30.00');assert.match(el('m-prev').textContent,/Quita 2/);}finally{dom.window.close()}});
test('falha mantém formulário e saldo não é confirmado com consulta inválida',async()=>{const{dom,w,el}=tela();try{await w.abrirPagamentoSaldo(7);w.BB.api.post=async()=>({ok:false,erro:'Saldo mudou'});await w.confirmarPag();assert.ok(el('modal-pag').classList.contains('open'));assert.equal(el('m-func').disabled,false);w.BB.api.get=async()=>({ok:false});await w.consultarSaldoPagamento();assert.equal(el('m-confirmar').disabled,true);assert.equal(el('m-valor').value,'');}finally{dom.window.close()}});
test('pagamento respeita permissão e Nova retirada abre cadastro diretamente',async()=>{const {dom,w,el}=tela();try{w.testPermissoes({pagamentos:false});await w.abrirPagamentoSaldo(7);assert.ok(!el('modal-pag').classList.contains('open'));assert.match(html,/legacy=1&acao=nova/);assert.match(fs.readFileSync('public/retiradas.html','utf8'),/get\('acao'\) === 'nova'\) abrirModal/);}finally{dom.window.close()}});

test('gestão mostra pedidos antes de virarem saldo e os atualiza após aprovação',async()=>{
 const {JSDOM}=require(process.env.JSDOM_PATH),dom=new JSDOM(html,{runScripts:'outside-only',url:'http://localhost/retiradas-gestao.html'}),w=dom.window;
 try{
  const pedido={id:42,funcionario_id:7,funcionario_nome:'Ana',gerente_nome:'Daniela',modalidade:'beneficio',status:'aguardando',
    itens:[{descricao:'Maminha',qtd:1,beneficio:25,etiqueta:35}],total_beneficio:25,total_etiqueta:35};
  const b=w.document.getElementById('ret-politica'),posts=[];
  w.confirm=()=>true;
  w.BB={fmt:{brl:n=>'R$ '+Number(n).toFixed(2),date:String},toast(){},modulo(){},api:{
   get:async url=>url.startsWith('/api/retiradas/politica?')?{ok:true,data:[pedido]}:
     url.includes('/limites')?{ok:true,permissoes:{visualizarEquipe:true,aprovarDesconto:true},data:[]}:{ok:true,data:pedido.status==='aprovado'?[
       {id:36,funcionario_id:7,funcionario_nome:'Ana',descricao:'Maminha',mes:'12/2026',valor_total:50,saldo_restante:50,status:'pendente'}
     ]:[]},
   post:async (url,body)=>{
    posts.push([url,JSON.parse(JSON.stringify(body))]);
    if(url.endsWith('/editar')){pedido.itens[0].qtd=2;pedido.total_beneficio=50;pedido.versao=1;}
    else pedido.status='aprovado';
    return {ok:true};
   }
  }};
  const src=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).join('\n;\n');
  w.eval(src+'\n;'+fs.readFileSync('public/js/retiradas-politica.js','utf8')+'\n;window.carregarTeste=carregar;');
  await w.carregarTeste();
  assert.equal(b.hidden,false);
  assert.equal(b.querySelector('details').open,true);
  assert.match(b.textContent,/Daniela/);
  assert.match(b.textContent,/Maminha/);
  assert.match(w.document.getElementById('k-aberto').textContent,/0\.00/);
  w.abrirEdicaoRetPolitica(42);
  const form=b.querySelector('form');
  form.elements.qtd.value='2';
  form.elements.motivo.value='Corrigi a quantidade';
  w.enviarEdicaoRetPolitica(42,{currentTarget:form,preventDefault(){}});
  await new Promise(r=>setImmediate(r));
  const btn=Array.from(b.querySelectorAll('button')).find(x=>x.textContent==='Aprovar desconto');
  await w.acaoRetPolitica(42,'aprovar',btn);
  assert.deepEqual(posts,[
   ['/api/retiradas/politica/42/editar',{versao:0,motivo:'Corrigi a quantidade',quantidades:[2]}],
   ['/api/retiradas/politica/42/aprovar',{versao:1}]
  ]);
  assert.doesNotMatch(b.querySelector('#ret-politica-conferencia').textContent,/Maminha/);
  assert.match(b.querySelector('#ret-politica-historico').textContent,/Desconto aprovado/);
  assert.match(w.document.getElementById('tbody').textContent,/Maminha/);
  assert.match(w.document.getElementById('k-aberto').textContent,/50\.00/);
  assert.doesNotMatch(b.textContent,/Aprovar desconto/);
 }finally{w.close();}
});
