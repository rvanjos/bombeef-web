(function(root){
'use strict';

const st={
  view:localStorage.getItem('dre-main-view')||'demonstrativo',
  q:'',grupo:'nenhum',status:'todos',origem:'todas',
  mes:'',criterio:'data',de:'',ate:'',conta:'',
  sel:new Set(),detalhe:null,gruposFechados:new Set(),
  automaticas:new Map(),
  limite:100, ordem:'recentes',
  filtrosAvancados:false,
  ferramentas:false
};

const esc=v=>String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const norm=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim().toUpperCase();
const brl=v=>Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const txs=()=>{try{if(typeof root.getDreTransactions==='function'){const v=root.getDreTransactions();if(Array.isArray(v))return v;}}catch(_){}return Array.isArray(root.TXS)?root.TXS:[];};
const fornecedor=t=>t?.razaoSocial||t?.fornecedor||t?.portador||t?.boletoFornecedor||'';
const descricao=t=>t?.lancamento||t?.descricao||'Sem descrição';
const origem=t=>{
  const f=String(t?.fonte||'').toUpperCase();
  if(f==='CC')return'Cartão';
  if(['OFX','EXTRATO','XLSX','CSV'].includes(f))return'Banco';
  if(f.startsWith('BOLETO'))return'Boleto';
  if(f==='MANUAL')return'Manual';
  return f||'Outro';
};
const status=t=>{
  if(t?.ignorar)return'IGNORADO';
  if(st.automaticas.has(String(t?.id)))return'REIMPORTADO';
  if(t?.needsReview)return'REVISAR';
  if(!t?.categoria)return'PENDENTE';
  if(t?.boletoId||t?.vinculadoFaturaCC||t?.faturaCC)return'VINCULADO';
  return'CLASSIFICADO';
};
const dataBr=v=>{
  const s=String(v||'');
  const m=s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if(m)return `${m[3]}/${m[2]}/${m[1]}`;
  return s||'—';
};
const motivoIgnorado=t=>t.motivoIgnorado||(t.saldoInformativo?'Saldo bancário informativo':t.vinculadoFaturaCC?'Pagamento representado pela fatura':'Marcação antiga; motivo não registrado');
const rendimento=t=>['OFX','EXTRATO'].includes(t.fonte)&&Number(t.valor)>0&&t.categoria==='Juros de aplicacoes financeiras'&&/RENDIMENTO/i.test(descricao(t));
const temVinculo=t=>!!(t?.boletoId||t?.vinculadoFaturaCC||t?.faturaCC||t?.cartao_fatura_id||t?.cartaoItemRef);
// Use apenas a origem registrada no extrato; ausência de metadados não prova Itaú.
function contaBanco(t){
  if(origem(t)!=='Banco')return '';
  if(String(t.contaBancaria||'').trim())return String(t.contaBancaria).trim();
  const codigo=String(t.bankId||'').replace(/^0+/,'');
  const banco=String(t.banco||'').trim()||({'341':'Itaú','290':'PagBank'}[codigo])||(codigo?'Banco '+codigo:'Banco não identificado');
  return [banco,t.acctId||t.conta||''].filter(Boolean).join(' · ');
}
function dataIso(v){
  const s=String(v||'');
  if(/^\d{4}-\d{2}-\d{2}/.test(s))return s.slice(0,10);
  const m=s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m?`${m[3]}-${m[2]}-${m[1]}`:'';
}
function mesIso(v){
  const s=String(v||'');
  if(/^\d{4}-\d{2}/.test(s))return s.slice(0,7);
  const m=s.match(/^(\d{2})\/(\d{4})$/);
  return m?`${m[2]}-${m[1]}`:'';
}

function css(){
  if(document.getElementById('dre-workspace-v3-style'))return;
  const s=document.createElement('style');
  s.id='dre-workspace-v3-style';
  s.textContent=`
  #dre-main-tabs{display:grid;gap:9px;padding:10px 14px;background:#fff;border-bottom:1px solid var(--border);position:relative;z-index:45;flex-shrink:0}
  .dre-ws-tabs,.dre-ws-workbench,.dre-ws-imports,.dre-ws-heading{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
  .dre-ws-heading{justify-content:space-between}
  .dre-ws-heading h1{font-size:19px;line-height:1.2;margin:0;color:var(--text)}
  .dre-ws-workbench{justify-content:space-between;padding:9px 10px;background:#f8f5f1;border:1px solid var(--border);border-radius:10px}
  .dre-ws-imports button,.dre-ws-imports summary{font:inherit;font-size:12px;font-weight:700;min-height:36px;cursor:pointer}
  .dre-ws-upload{border:1px solid var(--border);background:#fff;color:var(--red);border-radius:8px;padding:7px 11px}
  .dre-ws-upload.primary{background:var(--red);border-color:var(--red);color:#fff}
  .dre-ws-upload:hover{box-shadow:inset 0 0 0 1px currentColor}
  .dre-ws-view-hint{font-size:11px;color:var(--muted);margin:0}
  .dre-main-tab{border:1px solid var(--border);background:#fff;border-radius:8px;padding:7px 12px;font-weight:700;font-size:12px;cursor:pointer;color:var(--text)}
  .dre-main-tab:hover{border-color:var(--red);color:var(--red)}
  .dre-main-tab.active{background:var(--red);color:#fff;border-color:var(--red)}
  .dre-ws-spacer{flex:1}
  .dre-ws-tools{border:1px solid var(--border);background:#fff;border-radius:8px;padding:7px 10px;font-size:11px;font-weight:700;cursor:pointer;color:var(--muted)}
  .dre-ws-tools.on{background:#fff7ed;border-color:#fdba74;color:#9a3412}

  body.dre-clean:not(.dre-tools-open) .toolbar-top{display:none!important}
  body.dre-clean:not(.dre-tools-open) #painel-pendencias{display:none!important}
  body.dre-clean:not(.dre-tools-open) #dz-area{display:none!important}
  body.dre-clean:not(.dre-tools-open) .banner.show{display:none!important}
  body.dre-clean .ctrl{display:none!important}
  body.dre-view-demonstrativo .main{display:none!important}
  body.dre-view-demonstrativo .dre-p{display:block!important;width:100%!important;min-width:0!important;min-height:0;flex:1;overflow-x:hidden;overflow-y:auto;border:0}
  body.dre-view-demonstrativo #painel-pendencias,body.dre-view-demonstrativo .prog,body.dre-view-demonstrativo #aviso-modo-dre{display:none!important}
  body.dre-view-demonstrativo .dre-hd button:last-child{display:none}
  body.dre-view-demonstrativo .dre-hd{gap:8px;flex-wrap:wrap}
  body.dre-view-demonstrativo .dre-hd>span{min-width:0;overflow-wrap:anywhere}
  body.dre-view-demonstrativo #dre-body{min-width:0;max-width:100%;max-height:68vh;max-height:68dvh;overflow:auto}
  body.dre-view-demonstrativo #dre-body>div:has(+table){position:sticky;left:0}
  body.dre-view-demonstrativo #dre-body:focus-visible{outline:2px solid var(--blue);outline-offset:-2px}
  #painel-cartoes{display:none!important}
  #dre-periodo{padding:6px;border:1px solid var(--border);border-radius:7px;max-width:145px}
  #dre-actions{position:relative}
  #dre-actions summary{cursor:pointer;list-style:none;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:#fff;display:flex;align-items:center}
  #dre-actions>div{position:absolute;right:0;top:calc(100% + 4px);min-width:210px;background:#fff;border:1px solid var(--border);border-radius:10px;padding:6px;box-shadow:0 8px 24px #0002;z-index:70}
  #dre-actions button{display:block;width:100%;text-align:left;border:0;background:#fff;padding:9px;border-radius:5px;cursor:pointer;font-size:12px}
  #dre-actions button:hover{background:#f8f4f0}
  .mbg{padding:12px;box-sizing:border-box}
  .mbg .md{max-height:calc(100dvh - 24px)!important;max-width:calc(100vw - 24px)!important;display:flex;flex-direction:column;overflow:hidden}
  .mbg .mdh,.mbg .mdf{flex-shrink:0;flex-wrap:wrap;gap:8px}
  .mbg .mdb{min-height:0;overflow:auto}
  .modal-overlay{padding:12px!important;box-sizing:border-box}
  .modal-overlay>div{max-height:calc(100dvh - 24px)!important;max-width:calc(100vw - 24px)!important}
  .dla-group{overflow-x:auto}
  .dla-row,.dla-headrow{min-width:1000px}
  @media(max-width:760px){.dla-row{min-width:0}#dre-main-tabs{padding:8px}.dre-main-tab{padding:6px 8px}}
  body.dre-clean .ctrl{padding:7px 12px}
  body.dre-clean .stats-grid{padding-top:8px;padding-bottom:8px}
  body.dre-clean .totals-row{padding-bottom:8px}

  #dre-lanc-area{display:none;flex:1;overflow:auto;background:#f7f4f0;padding:14px}
  body.dre-view-lancamentos #dre-lanc-area{display:block!important}
  body.dre-view-lancamentos #tbl-area,
  body.dre-view-lancamentos #painel-pendencias,
  body.dre-view-lancamentos .dre-p,
  body.dre-view-lancamentos .ctrl,
  body.dre-view-lancamentos .stats-grid,
  body.dre-view-lancamentos .totals-row,
  body.dre-view-lancamentos .prog,
  body.dre-view-lancamentos .banner{display:none!important}
  body.dre-view-conciliacao #tbl-area,body.dre-view-conciliacao #painel-pendencias,body.dre-view-conciliacao .dre-p,body.dre-view-conciliacao .ctrl,body.dre-view-conciliacao .stats-grid,body.dre-view-conciliacao .totals-row,body.dre-view-conciliacao .prog,body.dre-view-conciliacao .banner{display:none!important}
  body.dre-view-planejamento #tbl-area,body.dre-view-planejamento #painel-pendencias,body.dre-view-planejamento .dre-p,body.dre-view-planejamento .ctrl,body.dre-view-planejamento .stats-grid,body.dre-view-planejamento .totals-row,body.dre-view-planejamento .prog,body.dre-view-planejamento .banner{display:none!important}

  .dla-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}
  .dla-title{font-size:20px;font-weight:800;line-height:1.1}
  .dla-sub{font-size:11px;color:var(--muted);margin-top:4px;max-width:680px}
  .dla-top-actions{display:flex;gap:7px;flex-wrap:wrap}
  .dla-kpis{display:grid;grid-template-columns:repeat(5,minmax(120px,1fr));gap:8px;margin-bottom:10px}
  .dla-kpi{background:#fff;border:1px solid var(--border);border-radius:10px;padding:10px 12px;box-shadow:0 1px 4px rgba(0,0,0,.03)}
  .dla-kpi b{display:block;font-size:18px;line-height:1.1}
  .dla-kpi span{font-size:10px;color:var(--muted)}
  .dla-kpi.warn{border-left:4px solid #d97706}.dla-kpi.red{border-left:4px solid #b91c1c}.dla-kpi.green{border-left:4px solid #15803d}.dla-kpi.blue{border-left:4px solid #2563eb}
  .dla-filtros{display:grid;grid-template-columns:minmax(260px,2fr) repeat(3,minmax(140px,1fr));gap:8px;background:#fff;border:1px solid var(--border);border-radius:10px;padding:10px;margin-bottom:10px}
  .dla-filtros input,.dla-filtros select{padding:8px 10px;border:1px solid var(--border);border-radius:7px;font-size:12px;background:#fff}
  .dla-filtros label{display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--muted);min-width:0}
  .dla-filtros label>*{min-width:0;width:100%;box-sizing:border-box}
  .dla-filtros input:focus,.dla-filtros select:focus{outline:none;border-color:var(--red)}
  .dla-bulk{display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:#fff7ed;border:1px solid #fed7aa;border-radius:9px;padding:9px 10px;margin-bottom:10px}
  .dla-bulk select{padding:7px 9px;border:1px solid #fdba74;border-radius:7px;min-width:260px}
  .dla-group{background:#fff;border:1px solid var(--border);border-radius:10px;margin-bottom:9px;overflow:hidden;box-shadow:0 1px 5px rgba(0,0,0,.025)}
  .dla-gh{padding:9px 11px;background:#f8f6f3;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:10px;align-items:center;font-size:11px;cursor:pointer}
  .dla-gh-left{display:flex;align-items:center;gap:7px}.dla-gh strong{font-size:12px}
  .dla-gh-right{color:var(--muted);display:flex;gap:12px;white-space:nowrap}
  .dla-headrow,.dla-row{display:grid;grid-template-columns:30px 84px 86px minmax(230px,1.8fr) minmax(170px,1.2fr) 138px 108px 92px;gap:8px;align-items:center;padding:0 10px}
  .dla-headrow{min-height:32px;background:#fcfbfa;border-bottom:1px solid #eee;font-size:9px;color:var(--muted);text-transform:uppercase;font-weight:800;letter-spacing:.4px}
  .dla-row{min-height:48px;border-bottom:1px solid #f1ede8;font-size:11px}
  .dla-row:last-child{border-bottom:none}
  .dla-row:hover{background:#fdfaf7}
  .dla-desc{min-width:0}.dla-desc strong{display:block;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dla-desc small{display:block;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
  .dla-cat{width:100%;padding:5px 6px;border:1px solid var(--border);border-radius:6px;font-size:11px;background:#fff}
  .dla-cat.pendente{border-color:#f59e0b;background:#fffbeb}
  .dla-status{font-size:9px;font-weight:800;padding:3px 6px;border-radius:999px;text-align:center;background:#eef2f7;color:#475569}
  .dla-status.PENDENTE{background:#fef3c7;color:#92400e}.dla-status.REVISAR{background:#fee2e2;color:#991b1b}.dla-status.CLASSIFICADO{background:#dcfce7;color:#166534}.dla-status.VINCULADO{background:#dbeafe;color:#1d4ed8}.dla-status.IGNORADO{background:#e5e7eb;color:#6b7280}
  .dla-val{text-align:right;font-weight:800;font-family:'DM Mono',monospace}.dla-val.neg{color:#c0392b}.dla-val.pos{color:#1a7a4a}
  .dla-act{display:flex;gap:4px;justify-content:flex-end}.dla-act button{border:1px solid var(--border);background:#fff;border-radius:6px;padding:4px 7px;cursor:pointer}.dla-act button:hover{border-color:var(--red);color:var(--red)}
  .dla-empty{padding:36px;text-align:center;color:var(--muted);background:#fff;border:1px dashed var(--border);border-radius:10px}
  .dla-note{font-size:10px;color:var(--muted);margin:6px 2px 10px}

  #dre-lanc-drawer{position:fixed;top:0;right:-440px;width:min(440px,100vw);height:100vh;background:#fff;z-index:500;box-shadow:-12px 0 30px rgba(0,0,0,.16);transition:right .2s;display:flex;flex-direction:column}
  #dre-lanc-drawer.open{right:0}
  #dre-lanc-drawer-bg{position:fixed;inset:0;background:rgba(0,0,0,.28);z-index:499;display:none}
  #dre-lanc-drawer-bg.open{display:block}
  .dld-head{padding:16px 18px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
  .dld-title{font-size:15px;font-weight:800}.dld-close{border:0;background:none;font-size:22px;cursor:pointer;color:var(--muted)}
  .dld-body{padding:16px 18px;overflow:auto;flex:1}
  .dld-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px}
  .dld-field{background:#faf9f7;border:1px solid var(--border);border-radius:8px;padding:9px}.dld-field span{display:block;font-size:9px;color:var(--muted);text-transform:uppercase;font-weight:800;margin-bottom:3px}.dld-field b{font-size:11px;word-break:break-word}
  .dld-section{font-size:10px;color:var(--muted);font-weight:800;text-transform:uppercase;margin:14px 0 6px}
  .dld-actions{display:flex;gap:7px;flex-wrap:wrap}
  .dld-warning{padding:9px 10px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;font-size:10px;margin-bottom:10px}

  .dre-ws-context{display:flex;flex-wrap:wrap;align-items:end;gap:7px;min-width:0}
  .dre-ws-context label{display:grid;gap:3px;font-size:11px;color:var(--muted)}
  .dre-ws-context input,.dre-ws-context select,.dre-ws-context button{min-height:34px}
  .dre-ws-context select{max-width:100%}
  body.dre-view-demonstrativo:has(#dre-ws-regime:not(:disabled)) #dre-modo{display:none}
  .dre-ws-context .dre-ws-tools{color:var(--red);font-weight:800}
  .dre-ws-save{font-size:11px;color:var(--muted);align-self:center}
  .dre-ws-save[data-state="err"]{color:#991b1b}
  .dla-category{min-width:0}.dla-category input{max-width:100%}
  .dla-filtros details{grid-column:1/-1}
  .dla-filtros summary{cursor:pointer;font-weight:700;padding:8px 0}
  .dla-advanced{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr));gap:8px;padding-top:6px}
  @media(max-width:1050px){
    .dla-kpis{grid-template-columns:repeat(3,1fr)}
    .dla-filtros{grid-template-columns:1fr 1fr}
    .dla-headrow,.dla-row{grid-template-columns:28px 82px minmax(100px,1.8fr) minmax(100px,1fr) 82px 80px}
    .dla-headrow>*:nth-child(3),.dla-row>*:nth-child(3),
    .dla-headrow>*:nth-child(6),.dla-row>*:nth-child(6){display:none}
  }
  @media(max-width:700px){
    #dre-main-tabs{padding:8px;gap:7px}.dre-main-tab{padding:6px 9px;font-size:11px}.dre-ws-tools{white-space:nowrap}
    .dre-ws-workbench{gap:8px;padding:8px}.dre-ws-imports{width:100%}
    .dre-ws-imports button:not(#dre-actions button),#dre-actions summary{min-height:44px}
    #dre-lanc-area{padding:9px}.dla-top{flex-direction:column}.dla-kpis{grid-template-columns:1fr 1fr}.dla-filtros{grid-template-columns:1fr}
    .dla-headrow{display:none}.dla-row{grid-template-columns:28px minmax(0,1fr) auto;padding:9px}
    .dla-row>*{display:none!important}.dla-row>*:nth-child(1),.dla-row>*:nth-child(4),.dla-row>*:nth-child(7){display:block!important}
    .dla-row>*:nth-child(5){display:block!important;grid-column:2/-1;grid-row:2}
    .dla-row>*:nth-child(8){display:flex!important;grid-column:2/-1;grid-row:3}
    .dla-row>*:nth-child(7){grid-column:3}
    .dre-main-tab,.dre-ws-context input,.dre-ws-context select,.dre-ws-context button,.dla-cat,.dla-act button,.dla-filtros input,.dla-filtros select{min-height:44px}
    .dre-ws-context input,.dre-ws-context select,.dla-cat,.dla-filtros input,.dla-filtros select{font-size:16px}
    .dla-desc strong{white-space:normal}.dla-desc small{white-space:normal}
    #dre-actions>div{max-height:50dvh;overflow:auto}
    .dre-ws-imports{position:relative}#dre-actions{position:static}#dre-actions>div{left:0;right:0;min-width:0}
    #dre-actions summary,#dre-actions button{min-height:44px;display:flex;align-items:center}
    .dla-gh-right{display:none}.dld-grid{grid-template-columns:1fr}
  }`;
  s.textContent+=`
  /* Apresentação financeira: somente interface, sem alterar a fonte dos dados. */
  #dre-main-tabs{padding:12px 20px 10px;gap:10px;background:#fff;border-color:#e8e5df}
  .dre-ws-heading h1{font-size:23px;letter-spacing:-.6px;font-weight:700;color:#302522}
  .dre-ws-tabs{gap:18px;border-bottom:1px solid #e8e5df}
  .dre-main-tab{border:0;border-radius:0;background:transparent;padding:9px 2px 11px;color:#716963;font-weight:600;border-bottom:3px solid transparent}
  .dre-main-tab.active{background:transparent;color:#8b0000;border-bottom-color:#8b0000}
  .dre-ws-workbench{background:#faf9f7;border-color:#e8e5df;border-radius:8px}
  #dre-lanc-area{background:#f5f3ef;padding:18px 20px}
  .dla-title{font-size:23px;letter-spacing:-.5px;color:#302522}
  .dla-sub{font-size:12px;line-height:1.5;color:#736d66}
  .dla-kpis{gap:10px;margin:16px 0}
  .dla-kpi{border:1px solid #e6e2dd;border-top:3px solid #988c80;border-radius:9px;padding:13px 14px;box-shadow:none}
  .dla-kpi.blue{border-left:1px solid #e6e2dd;border-top-color:#68819a}
  .dla-kpi.warn{border-left:1px solid #e6e2dd;border-top-color:#b68e4a}
  .dla-kpi.red{border-left:1px solid #e6e2dd;border-top-color:#ae6258}
  .dla-kpi.green{border-left:1px solid #e6e2dd;border-top-color:#64846b}
  .dla-kpi b{font-size:23px;font-variant-numeric:tabular-nums;color:#302522}
  .dla-kpi span{font-size:11px}
  .dla-filtros{padding:12px;gap:10px;border-color:#e6e2dd;box-shadow:none}
  .dla-filtros input,.dla-filtros select{min-height:36px;border-color:#dedad4}
  .dla-group{border:1px solid #e6e2dd;box-shadow:none;overflow-x:auto;border-radius:10px}
  .dla-headrow,.dla-row{grid-template-columns:28px 88px 78px minmax(210px,1.8fr) minmax(155px,1.2fr) 110px 106px 86px;gap:10px;min-width:960px;padding:0 13px}
  .dla-headrow{min-height:39px;background:#f2f2ef;color:#656e65;font-size:10px;letter-spacing:.4px}
  .dla-row{min-height:62px;padding-top:9px;padding-bottom:9px;font-size:12px;border-bottom-color:#eeece8}
  .dla-row:hover{background:#faf9f7}
  .dla-desc strong{font-size:13px;font-weight:600;white-space:normal;overflow-wrap:anywhere;line-height:1.4}
  .dla-desc small{font-size:11px;line-height:1.4;white-space:normal;overflow-wrap:anywhere}
  .dla-cat{font-size:11px;min-height:32px;border-color:#e2dfda;border-radius:7px}
  .dla-status{font-size:10px;line-height:1.4;border-radius:5px;padding:5px 7px;font-weight:600;justify-self:start;text-align:left}
  .dla-status.PENDENTE{background:#f7eedc;color:#8b622a}.dla-status.REVISAR{background:#f5e4e0;color:#994d43}.dla-status.CLASSIFICADO{background:#e7efe7;color:#42684b}.dla-status.VINCULADO{background:#e6edf4;color:#426381}.dla-status.REIMPORTADO{background:#efebe6;color:#756454}
  .dla-val{font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}.dla-val.neg{color:#a34541}.dla-val.pos{color:#347253}
  .dla-act button{min-height:30px;color:#645b54;border-color:#e4dfd9;padding:5px 8px}
  .dla-act button:last-child{color:#8b0000;font-weight:600}
  .dla-note{font-size:11px;line-height:1.5;margin:10px 2px}
  .dla-row input[type=checkbox]{accent-color:#8b0000}
  .dld-head{padding:20px;background:#faf8f5}.dld-title{font-size:18px;line-height:1.4}
  .dld-field{padding:12px;background:#faf9f7}.dld-field b{font-size:13px}
  .dld-section{font-size:11px;letter-spacing:.5px}.dld-actions button{min-height:36px}
  @media(min-width:701px) and (max-width:1050px){
    .dla-headrow>*:nth-child(3),.dla-row>*:nth-child(3),.dla-headrow>*:nth-child(6),.dla-row>*:nth-child(6){display:block}
  }
  @media(max-width:700px){
    #dre-main-tabs{padding:9px}.dre-ws-tabs{gap:10px}.dre-main-tab{font-size:11px}
    #dre-lanc-area{padding:10px}.dla-kpi{padding:10px}.dla-kpi b{font-size:19px}
    .dla-row{min-width:0;grid-template-columns:24px minmax(0,1fr) auto;gap:7px;padding:12px}
    .dla-row>*:nth-child(2){display:block!important;grid-column:2;grid-row:1;font-size:11px;color:#746d65}
    .dla-row>*:nth-child(1){grid-row:1}.dla-row>*:nth-child(4){grid-column:2;grid-row:2}
    .dla-row>*:nth-child(7){grid-column:3;grid-row:2}
    .dla-row>*:nth-child(5){grid-column:2/-1;grid-row:4}
    .dla-row>*:nth-child(6){display:block!important;grid-column:2;grid-row:3}
    .dla-row>*:nth-child(8){grid-column:2/-1;grid-row:5}
    .dla-act button,.dla-cat{min-height:44px}.dla-cat{font-size:16px}
  }`;
  s.textContent+=`
  body.dre-view-lancamentos #dre-main-tabs{padding:7px 14px;gap:4px}
  body.dre-view-lancamentos .dre-ws-heading h1{font-size:19px}
  body.dre-view-lancamentos .dre-ws-tabs{gap:16px}
  body.dre-view-lancamentos .dre-main-tab{padding:5px 1px 7px}
  body.dre-view-lancamentos .dre-ws-workbench{padding:4px 8px}
  body.dre-view-lancamentos .dre-ws-context input,body.dre-view-lancamentos .dre-ws-context select,body.dre-view-lancamentos .dre-ws-context button{min-height:28px}
  body.dre-view-lancamentos #dre-dash{padding:3px 10px!important}
  body.dre-view-lancamentos #aviso-modo-dre{padding:3px 10px!important}
  #dre-lanc-area{padding:10px 14px;min-height:0}
  .dla-top{margin-bottom:6px;align-items:center}.dla-title{font-size:18px}
  .dla-kpis{gap:7px;margin:6px 0 8px}
  .dla-kpi{padding:6px 10px;border-top-width:2px}.dla-kpi b{font-size:18px;line-height:1.1}.dla-kpi span{font-size:10px}
  .dla-filtros{padding:7px;gap:6px;margin-bottom:5px;grid-template-columns:minmax(160px,2fr) minmax(100px,1fr) minmax(95px,1fr) minmax(120px,1fr) minmax(125px,1.2fr) auto}
  .dla-filtros input,.dla-filtros select{min-height:30px;padding:5px 7px}
  .dla-filtros label{gap:2px;font-size:10px}
  .dla-filter-clear{align-self:end;min-height:30px}
  .dla-filtros details{grid-column:1/-1}.dla-filtros summary{padding:2px 0;font-size:11px}
  .dla-note{margin:5px 1px;font-size:11px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
  .dla-note details{font-size:10px;color:var(--muted)}.dla-note summary{cursor:pointer}
  .dla-note select{font:inherit;border:1px solid var(--border);border-radius:5px;padding:4px;background:white}
  .dla-group{overflow:visible}.dla-list-scroll{overflow-x:auto;min-width:0;max-width:100%;max-height:56vh;max-height:56dvh;border-radius:10px}
  .dla-headrow{position:sticky;top:0;z-index:2;min-height:30px}
  .dla-row{min-height:42px;padding-top:5px;padding-bottom:5px;gap:8px}
  .dla-desc strong{font-size:12px;line-height:1.3}.dla-desc small{font-size:10px;line-height:1.25}
  .dla-cat{min-height:27px;padding:3px 5px}.dla-status{padding:3px 6px}.dla-act button{min-height:26px;padding:3px 6px}
  @media(min-width:1100px){.dla-filtros{grid-template-columns:minmax(180px,2fr) minmax(110px,1fr) minmax(100px,1fr) minmax(135px,1fr) minmax(140px,1.2fr) auto}}
  @media(max-width:1000px){.dla-filtros{grid-template-columns:repeat(3,minmax(0,1fr))}}
  @media(max-width:700px){#dre-lanc-area{padding:8px}.dla-top{align-items:flex-start}.dla-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.dla-filtros{grid-template-columns:repeat(2,minmax(0,1fr))}.dla-filtros label:first-child{grid-column:1/-1}.dla-filtros input,.dla-filtros select,.dla-filter-clear{min-height:44px}.dla-list-scroll{max-height:none;overflow:visible}.dla-row{padding:10px}.dla-cat,.dla-act button{min-height:44px}}
  `;
  document.head.appendChild(s);
}

function nav(){
  let n=document.getElementById('dre-main-tabs');
  if(!n){
    const ph=document.querySelector('.ph');
    if(!ph)return;
    n=document.createElement('div');n.id='dre-main-tabs';
    ph.insertAdjacentElement('afterend',n);
  }
  n.innerHTML=`
    <div class="dre-ws-heading">
      <h1>Resultado financeiro</h1>
      <div class="dre-ws-imports">
        <button type="button" class="dre-ws-upload primary" title="OFX, OFC, Excel ou CSV" onclick="document.getElementById('f-ofx').click()">Importar extrato OFX</button>
        <button type="button" class="dre-ws-upload" onclick="document.getElementById('f-cc').click()">Importar fatura de cartão</button>
        <details id="dre-actions"><summary>Mais ações ▾</summary><div>
          <button onclick="abrirControleFaturas()">Faturas e classificações</button>
          <button onclick="abrirManual()">Novo lançamento</button>
          <button onclick="abrirAuditoriaDREFranquia()">Auditar envio</button>
          <button onclick="gerarExcelDRE()">Exportar Excel</button>
          <button onclick="abrirSessoes()">Histórico de sessões</button>
        </div></details>
      </div>
    </div>
    <nav class="dre-ws-tabs" aria-label="Seções do DRE">
      <button class="dre-main-tab" data-v="demonstrativo" title="Consulte receitas, despesas e resultado por mês.">📊 Demonstrativo</button>
      <button class="dre-main-tab" data-v="lancamentos" title="Busque, edite e classifique os lançamentos.">🧾 Lançamentos</button>
      <button class="dre-main-tab" data-v="conferencia" title="Revise pendências, inconsistências e possíveis duplicidades.">🔎 Conferência</button>
      <button class="dre-main-tab" data-v="conciliacao" title="Confira vínculos entre extratos, boletos e faturas.">🔗 Conciliação</button>
      <button class="dre-main-tab" data-v="planejamento" title="Consulte metas e previsões do DRE.">📅 Planejamento</button>
      <span class="dre-ws-spacer"></span>
    </nav>
    <div class="dre-ws-workbench">
      <div class="dre-ws-context">
        <label>Mês do DRE<input type="month" id="dre-periodo" value="${document.getElementById('f-mesref')?.value||''}"></label>
        <label>Regime<select id="dre-ws-regime"><option value="comp">Competência</option><option value="caixa">Caixa</option></select></label>
        <button class="dre-ws-tools" onclick="salvarTodos()">Salvar DRE</button>
        <span id="dre-ws-save" class="dre-ws-save" role="status"></span>
      </div>
      <p class="dre-ws-view-hint" id="dre-ws-view-hint"></p>
    </div>`;
  const regime=n.querySelector('#dre-ws-regime'),original=document.getElementById('dre-modo');
  if(original){
    regime.value=original.value;
    regime.onchange=()=>{original.value=regime.value;original.dispatchEvent(new Event('change'));};
  }else regime.disabled=true;
  n.querySelectorAll('[data-v]').forEach(b=>b.onclick=()=>setView(b.dataset.v));
  n.querySelector('#dre-periodo').onchange=e=>{const real=document.getElementById('f-mesref');real.value=e.target.value;if(typeof root.trocarMes==='function')root.trocarMes();};
  n.querySelectorAll('#dre-actions button').forEach(b=>b.addEventListener('click',()=>document.getElementById('dre-actions').removeAttribute('open')));
}

function area(){
  if(!document.getElementById('dre-lanc-area')){
    const main=document.querySelector('.main');
    if(!main)return;
    const a=document.createElement('section');a.id='dre-lanc-area';main.prepend(a);
  }
  if(!document.getElementById('dre-lanc-drawer')){
    const bg=document.createElement('div');bg.id='dre-lanc-drawer-bg';bg.onclick=fecharDetalhes;document.body.appendChild(bg);
    const d=document.createElement('aside');d.id='dre-lanc-drawer';document.body.appendChild(d);
  }
}

function toggleFerramentas(){
  st.ferramentas=!st.ferramentas;
  localStorage.setItem('dre-ferramentas',st.ferramentas?'1':'0');
  document.body.classList.toggle('dre-tools-open',st.ferramentas);
  nav();marcarTab();
}

function marcarTab(){
  document.querySelectorAll('.dre-main-tab').forEach(b=>{
    const ativo=b.dataset.v===st.view;
    b.classList.toggle('active',ativo);
    if(ativo)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
    const hint=document.getElementById('dre-ws-view-hint');
    if(ativo&&hint)hint.textContent=b.title;
  });
}

function setView(v){
  if(v==='conferencia'){
    if(typeof root.abrirConferenciaDRE==='function')root.abrirConferenciaDRE();
    return;
  }
  st.view=v;
  localStorage.setItem('dre-main-view',v);
  document.body.classList.toggle('dre-view-lancamentos',v==='lancamentos');
  document.body.classList.toggle('dre-view-demonstrativo',v==='demonstrativo');
  document.body.classList.toggle('dre-view-conciliacao',v==='conciliacao');
  document.body.classList.toggle('dre-view-planejamento',v==='planejamento');
  document.body.classList.add('dre-clean');
  document.body.classList.toggle('dre-tools-open',false);
  if(v==='demonstrativo'&&typeof root.renderDRE==='function')root.renderDRE();
  marcarTab();
  if(v==='lancamentos')render();
  if((v==='conciliacao'||v==='planejamento')&&typeof root.dreFinanceViewRender==='function') root.dreFinanceViewRender(v);
}
root.dreSetView=setView;

let _catValsCache=null;
function catVals(){
  if(_catValsCache) return _catValsCache;
  const dl=document.getElementById('cats-dl');
  const vals=dl?[...dl.querySelectorAll('option')].map(o=>o.value).filter(Boolean):[];
  _catValsCache=[...new Set(vals)];
  return _catValsCache;
}
function catOptions(cur){
  const all=[...new Set([cur,...catVals()].filter(Boolean))];
  return '<option value="">— Sem categoria —</option>'+all.map(x=>`<option value="${esc(x)}" ${x===cur?'selected':''}>${esc(x)}</option>`).join('');
}

function passa(t){
  if(!t)return false;
  const data=dataIso(t.data);
  const mes=st.criterio==='data'?data.slice(0,7):mesIso(st.criterio==='caixa'?(t.mesCaixa||t.mes):t.mes);
  if(st.mes&&mes!==st.mes)return false;
  if(st.de&&(!data||data<st.de))return false;
  if(st.ate&&(!data||data>st.ate))return false;
  if(st.conta&&contaBanco(t)!==st.conta)return false;
  const blob=norm([descricao(t),fornecedor(t),t.categoria,t.fonte,t.valor,t.data,t.nf,t.parcela,contaBanco(t),t.bankId,t.acctId,t.fitid].join(' '));
  if(st.q&&!blob.includes(norm(st.q)))return false;
  if(st.status!=='todos'&&status(t)!==st.status)return false;
  if(st.origem!=='todas'&&origem(t)!==st.origem)return false;
  return true;
}
function listaFiltrada(){return txs().filter(passa).sort((a,b)=>{const x=dataIso(a.data),y=dataIso(b.data);if(st.ordem==='maior')return Math.abs(Number(b.valor)||0)-Math.abs(Number(a.valor)||0)||y.localeCompare(x);if(st.ordem==='menor')return Math.abs(Number(a.valor)||0)-Math.abs(Number(b.valor)||0)||y.localeCompare(x);if(!x||!y)return Number(!x)-Number(!y);return st.ordem==='antigos'?x.localeCompare(y):y.localeCompare(x);});}
function chaveGrupo(t){
  if(st.grupo==='fornecedor')return fornecedor(t)||'Sem fornecedor';
  if(st.grupo==='categoria')return t.categoria||'Sem categoria';
  if(st.grupo==='origem')return origem(t);
  if(st.grupo==='conta')return contaBanco(t)||'Sem origem bancária';
  if(st.grupo==='data')return dataBr(t.data);
  if(st.grupo==='status')return status(t);
  return'';
}
function grupos(l=listaFiltrada()){
  if(st.grupo==='nenhum')return[['',l]];
  const m=new Map();
  l.forEach(t=>{const k=chaveGrupo(t);if(!m.has(k))m.set(k,[]);m.get(k).push(t);});
  return [...m.entries()].sort((a,b)=>String(a[0]).localeCompare(String(b[0]),'pt-BR'));
}

const statusLabel=s=>({PENDENTE:'A classificar',REVISAR:'Revisar',CLASSIFICADO:'Classificado',VINCULADO:'Vinculado',IGNORADO:'Ignorado',REIMPORTADO:'Reimportado'}[s]||s);
function row(t){
  const s=status(t),v=Number(t.valor||0),id=String(t.id);
  return `<div class="dla-row" data-id="${esc(id)}">
    <input type="checkbox" ${st.sel.has(id)?'checked':''} onchange="dreLancSel('${esc(id)}',this.checked)">
    <span>${esc(dataBr(t.data))}</span>
    <span>${esc(origem(t))}</span>
    <div class="dla-desc"><strong title="${esc(descricao(t))}">${esc(descricao(t))}</strong><small>${esc(fornecedor(t)||'Sem fornecedor')}</small>${contaBanco(t)?`<small>${esc(contaBanco(t))}</small>`:''}</div>
    <div class="dla-category"><input aria-label="Categoria do lançamento" class="dla-cat ${!t.categoria?'pendente':''}" list="cats-dl" value="${esc(t.categoria||'')}" placeholder="— Sem categoria —" onchange="dreLancCategoria(this)"></div>
    <span class="dla-status ${esc(s)}" title="${t.ignorar?esc(motivoIgnorado(t)):esc(s)}">${esc(statusLabel(s))}</span>
    <span class="dla-val ${v<0?'neg':'pos'}">${brl(v)}</span>
    <div class="dla-act">
      <button title="${t.ignorar?'Reativar':'Ignorar'}" onclick="togIgn('${esc(id)}');dreLancRefresh()">${t.ignorar?'↩️':'🚫'}</button>
      <button title="Abrir detalhes" onclick="dreLancDetalhes('${esc(id)}')">Ver</button>
    </div>
  </div>`;
}

function render(){
  const a=document.getElementById('dre-lanc-area');if(!a)return;
  st.automaticas=new Map((root.DREFluxo?.deduplicar(txs()).suprimidos||[]).filter(t=>String(t.motivo).startsWith('Mesma identidade de origem:')).map(t=>[String(t.id),t]));
  const l=listaFiltrada();
  const ativos=l.filter(t=>!t.ignorar&&!st.automaticas.has(String(t.id)));
  const pend=ativos.filter(t=>!t.categoria).length;
  const rev=ativos.filter(t=>t.needsReview).length;
  const vinc=ativos.filter(temVinculo).length;
  const ign=l.filter(t=>t.ignorar).length;
  const visiveis=l.slice(0,st.limite);
  const gs=grupos(visiveis);

  a.innerHTML=`
    <div class="dla-top">
      <div><div class="dla-title">Lançamentos financeiros</div></div>
      <div class="dla-top-actions">
        ${st.status==='IGNORADO'&&txs().some(t=>t.ignorar&&rendimento(t))?'<button class="btn bs" onclick="dreLancReativarRendimentos()">Reativar rendimentos</button>':''}
        <button class="btn bs" onclick="dreLancSelecionarVisiveis()">Selecionar visíveis</button>
        <button class="btn bs" onclick="setTimeout(()=>{if(typeof abrirConferenciaDRE==='function')abrirConferenciaDRE()},0)">Abrir Conferência</button>
      </div>
    </div>
    <div class="dla-kpis">
      <div class="dla-kpi blue"><b>${ativos.length}</b><span>Lançamentos ativos</span></div>
      <div class="dla-kpi warn"><b>${pend}</b><span>Sem categoria</span></div>
      <div class="dla-kpi red"><b>${rev}</b><span>Precisam revisão</span></div>
      <div class="dla-kpi green"><b>${vinc}</b><span>Vinculados</span></div>
      <div class="dla-kpi"><b>${ign}</b><span>Ignorados</span></div>
    </div>
    <div class="dla-filtros">
      <label>Buscar<input id="dla-busca" placeholder="Fornecedor, descrição, banco, NF, valor..." value="${esc(st.q)}" oninput="dreLancBusca(this.value)"></label>
      <label>Status<select onchange="dreLancStatus(this.value)">
        <option value="todos">Todos os status</option>
        ${['PENDENTE','REVISAR','CLASSIFICADO','VINCULADO','IGNORADO','REIMPORTADO'].map(x=>`<option value="${x}" ${st.status===x?'selected':''}>${esc(statusLabel(x))}</option>`).join('')}
      </select></label>
      <label>Origem<select onchange="dreLancOrigem(this.value)">
        <option value="todas">Todas as origens</option>
        ${['Banco','Cartão','Boleto','Manual','Outro'].map(x=>`<option value="${x}" ${st.origem===x?'selected':''}>${x}</option>`).join('')}
      </select></label>
      <label>Mês específico<input type="month" value="${esc(st.mes)}" onchange="dreLancFiltro('mes',this.value)"></label>
      <label>Banco / conta<select onchange="dreLancFiltro('conta',this.value)"><option value="">Todos os bancos e origens</option>${[...new Set(txs().map(contaBanco).filter(Boolean))].sort().map(c=>`<option value="${esc(c)}" ${st.conta===c?'selected':''}>${esc(c)}</option>`).join('')}</select></label>
      <button class="btn bs dla-filter-clear" onclick="dreLancLimparFiltros()">Limpar filtros</button>
      <details ${st.filtrosAvancados?'open':''} ontoggle="dreLancFiltrosAvancados(this.open)"><summary>Mais filtros${st.de||st.ate||st.grupo!=='nenhum'||st.criterio!=='data'?' · ativos':''}</summary><div class="dla-advanced">
      <label>Agrupamento<select id="dla-grupo" onchange="dreLancGrupo(this.value)">
        <option value="nenhum">Sem agrupamento</option>
        <option value="fornecedor">Agrupar por fornecedor</option>
        <option value="categoria">Agrupar por categoria</option>
        <option value="origem">Agrupar por origem</option>
        <option value="conta">Agrupar por banco / conta</option>
        <option value="data">Agrupar por data</option>
        <option value="status">Agrupar por status</option>
      </select></label>
      <label>Filtrar o mês por<select onchange="dreLancFiltro('criterio',this.value)">${[['data','Data do lançamento'],['competencia','Competência do DRE'],['caixa','Mês de caixa']].map(([v,l])=>`<option value="${v}" ${st.criterio===v?'selected':''}>${l}</option>`).join('')}</select></label>
      <label>Data de início<input type="date" value="${esc(st.de)}" onchange="dreLancFiltro('de',this.value)"></label>
      <label>Data de fim<input type="date" value="${esc(st.ate)}" onchange="dreLancFiltro('ate',this.value)"></label>
      </div></details>
    </div>
    <div class="dla-note">${l.length} lançamento(s) encontrado(s) · Entradas: ${brl(ativos.reduce((s,t)=>s+Math.max(0,Number(t.valor)||0),0))} · Saídas: ${brl(ativos.reduce((s,t)=>s+Math.max(0,-Number(t.valor)||0),0))} · <label>Ordenar <select onchange="dreLancOrdem(this.value)">${[['recentes','Mais recentes'],['antigos','Mais antigos'],['maior','Maior valor absoluto'],['menor','Menor valor absoluto']].map(([v,l])=>`<option value="${v}" ${st.ordem===v?'selected':''}>${l}</option>`).join('')}</select></label><details><summary>Sobre os filtros e vínculos</summary>Os filtros desta lista são independentes do mês do Demonstrativo. Sem mês preenchido, mostra todo o histórico carregado. Para retirar o outro banco, filtre a conta e confira cada linha em Ver. “Ignorar” mantém o histórico e retira o lançamento do cálculo; vínculos exigem revisão antes de excluir. Banco não identificado precisa de conferência no extrato original.</details></div>
    ${st.sel.size?`<div class="dla-bulk"><strong>${st.sel.size} selecionado(s)</strong><select id="dla-bulk-cat"><option value="">Escolha a categoria...</option>${catOptions('').replace('<option value="">— Sem categoria —</option>','')}</select><button class="btn bg" onclick="dreLancAplicarLote()">Aplicar categoria</button><button class="btn bs" onclick="dreLancLimparSel()">Limpar seleção</button></div>`:''}
    <div class="dla-list-scroll">${visiveis.length?gs.map(([k,it])=>{
      const key=encodeURIComponent(k||'_todos_'),fechado=st.gruposFechados.has(key);
      return `<div class="dla-group">
        ${st.grupo!=='nenhum'?`<div class="dla-gh" onclick="dreLancToggleGrupo('${key}')"><div class="dla-gh-left"><span>${fechado?'▸':'▾'}</span><strong>${esc(k)}</strong></div><div class="dla-gh-right"><span>${it.length} lançamento(s)</span><span>${brl(it.reduce((s,t)=>s+Number(t.valor||0),0))}</span></div></div>`:''}
        ${fechado?'':`<div class="dla-headrow"><span></span><span>Data</span><span>Origem</span><span>Lançamento / fornecedor</span><span>Categoria</span><span>Status</span><span style="text-align:right">Valor</span><span style="text-align:right">Ações</span></div>${it.map(row).join('')}`}
      </div>`;
    }).join(''):'<div class="dla-empty">Nenhum lançamento encontrado com estes filtros.</div>'}</div>
    ${l.length>visiveis.length?`<div style="display:flex;justify-content:center;padding:14px"><button class="btn bs" onclick="dreLancMais()">Mostrar mais ${Math.min(100,l.length-visiveis.length)} de ${l.length-visiveis.length} restantes</button></div>`:''}
  `;
  const grupo=a.querySelector('#dla-grupo');
  if(grupo)grupo.value=st.grupo;
}

function detalheHtml(t){
  const id=String(t.id);
  const v=Number(t.valor||0);
  const vinculacao=temVinculo(t);
  return `
    <div class="dld-head"><div><div class="dld-title">${esc(descricao(t))}</div><div style="font-size:10px;color:var(--muted);margin-top:3px">${esc(fornecedor(t)||'Sem fornecedor')}</div></div><button class="dld-close" onclick="dreLancFecharDetalhes()">×</button></div>
    <div class="dld-body">
      ${vinculacao?'<div class="dld-warning">🔗 Este lançamento possui vínculo financeiro. Revise o vínculo antes de excluir para não quebrar a conciliação.</div>':''}
      ${st.automaticas.has(id)?`<div class="dld-warning">Cópia desconsiderada automaticamente no cálculo do DRE. ${esc(st.automaticas.get(id).motivo)}</div>`:''}
      ${t.ignorar?`<div class="dld-warning">Motivo: ${esc(motivoIgnorado(t))}. Um rendimento confirmado pode ser reativado abaixo.</div>`:''}
      <div class="dld-grid">
        <div class="dld-field"><span>Data</span><b>${esc(dataBr(t.data))}</b></div>
        <div class="dld-field"><span>Valor</span><b>${esc(brl(v))}</b></div>
        <div class="dld-field"><span>Origem</span><b>${esc(origem(t))}</b></div>
        <div class="dld-field"><span>Banco / conta de origem</span><b>${esc(contaBanco(t)||'Não se aplica')}</b></div>
        <div class="dld-field"><span>Código bancário / conta</span><b>${esc([t.bankId,t.acctId].filter(Boolean).join(' / ')||'Não registrado')}</b></div>
        <div class="dld-field"><span>Status</span><b>${esc(status(t))}</b></div>
        <div class="dld-field"><span>Mês DRE</span><b>${esc(t.mes||'—')}</b></div>
        <div class="dld-field"><span>Mês Caixa</span><b>${esc(t.mesCaixa||'—')}</b></div>
        <div class="dld-field"><span>NF / referência</span><b>${esc(t.nf||t.fitid||t.referencia||'—')}</b></div>
        <div class="dld-field"><span>ID</span><b>${esc(id)}</b></div>
      </div>
      <div class="dld-section">Categoria</div>
      <select class="dla-cat ${!t.categoria?'pendente':''}" style="width:100%;margin-bottom:12px" onchange="setCat('${esc(id)}',this.value);dreLancRefresh();dreLancDetalhes('${esc(id)}')">${catOptions(t.categoria||'')}</select>
      <div class="dld-section">Ações</div>
      <div class="dld-actions">
        <button class="btn bs" onclick="togIgn('${esc(id)}');dreLancRefresh();dreLancDetalhes('${esc(id)}')">${t.ignorar?'↩️ Reativar':'🚫 Ignorar'}</button>
        ${!vinculacao && typeof root.excluirLanc==='function'? `<button class="btn br" onclick="dreLancExcluir('${esc(id)}')">🗑️ Excluir lançamento</button>`:''}
      </div>
    </div>`;
}
function abrirDetalhes(id){
  const t=txs().find(x=>String(x.id)===String(id));if(!t)return;
  st.detalhe=id;
  const d=document.getElementById('dre-lanc-drawer'),bg=document.getElementById('dre-lanc-drawer-bg');
  d.innerHTML=detalheHtml(t);d.classList.add('open');bg.classList.add('open');
}
function fecharDetalhes(){st.detalhe=null;document.getElementById('dre-lanc-drawer')?.classList.remove('open');document.getElementById('dre-lanc-drawer-bg')?.classList.remove('open');}
let refreshTimer;
function refresh(){_catValsCache=null;clearTimeout(refreshTimer);const p=document.getElementById('dre-periodo'),real=document.getElementById('f-mesref');if(p&&real)p.value=real.value;if(st.view==='lancamentos')refreshTimer=setTimeout(render,40);}
function wrapRender(){
  if(root.__dreWsWrapped||typeof root.render!=='function')return;
  root.__dreWsWrapped=true;
  const base=root.render;
  root.render=function(){const r=base.apply(this,arguments);refresh();return r;};
}

root.dreLancReativarRendimentos=()=>{
  const itens=txs().filter(t=>t.ignorar&&rendimento(t));
  itens.forEach(t=>{t.ignorar=false;t.motivoIgnorado=null;t.ignorarAlteradoEm=new Date().toISOString();});
  if(typeof root.autoSv==='function')root.autoSv();
  if(typeof root.updStats==='function')root.updStats();
  if(typeof root.renderDRE==='function')root.renderDRE();
  render();if(typeof root.toast==='function')root.toast(itens.length+' rendimento(s) reativado(s)');
};
root.dreLancFiltrosAvancados=aberto=>{st.filtrosAvancados=aberto;};
root.dreLancCategoria=async input=>{
  const id=input.closest('[data-id]')?.dataset.id;
  const anterior=txs().find(t=>String(t.id)===id)?.categoria||'';
  input.disabled=true;
  root.setSt?.('load');
  try{
    if(!await root.setCat(id,input.value)){input.value=anterior;root.setSt?.('err');return;}
    refresh();
  }catch(_){input.value=anterior;root.setSt?.('err');}
  finally{input.disabled=false;}
};
root.dreLancRefresh=refresh;
root.dreLancBusca=v=>{const campo=document.getElementById('dla-busca'),pos=campo?.selectionStart;st.q=v;st.limite=100;st.sel.clear();render();const novo=document.getElementById('dla-busca');novo?.focus();if(pos!=null)novo?.setSelectionRange(pos,pos);};
root.dreLancFiltro=(campo,v)=>{if(!['mes','criterio','de','ate','conta'].includes(campo))return;st[campo]=v;st.limite=100;st.sel.clear();render();};
root.dreLancLimparFiltros=()=>{Object.assign(st,{q:'',mes:'',criterio:'data',de:'',ate:'',conta:'',status:'todos',origem:'todas',limite:100,ordem:'recentes'});st.grupo='nenhum';st.filtrosAvancados=false;st.sel.clear();render();};
root.dreLancGrupo=v=>{st.grupo=v;st.limite=100;render();};
root.dreLancOrdem=v=>{if(!['recentes','antigos','maior','menor'].includes(v))return;st.ordem=v;st.limite=100;st.sel.clear();render();};
root.dreLancMais=()=>{st.limite+=100;render();};
root.dreLancStatus=v=>{st.status=v;st.sel.clear();st.limite=100;render();};
root.dreLancOrigem=v=>{st.origem=v;st.sel.clear();st.limite=100;render();};
root.dreLancSel=(id,on)=>{on?st.sel.add(String(id)):st.sel.delete(String(id));render();};
root.dreLancLimparSel=()=>{st.sel.clear();render();};
root.dreLancSelecionarVisiveis=()=>{listaFiltrada().slice(0,st.limite).forEach(t=>st.sel.add(String(t.id)));render();};
root.dreLancToggleGrupo=k=>{st.gruposFechados.has(k)?st.gruposFechados.delete(k):st.gruposFechados.add(k);render();};
root.dreLancAplicarLote=()=>{
  const cat=document.getElementById('dla-bulk-cat')?.value;
  if(!cat)return alert('Escolha uma categoria.');
  if(!confirm(`Aplicar "${cat}" em ${st.sel.size} lançamento(s)?`))return;
  [...st.sel].forEach(id=>{if(typeof root.setCat==='function')root.setCat(id,cat);});
  st.sel.clear();render();
};
root.dreLancDetalhes=abrirDetalhes;
root.dreLancFecharDetalhes=fecharDetalhes;
root.dreLancExcluir=id=>{
  const t=txs().find(x=>String(x.id)===String(id));if(!t)return;
  if(temVinculo(t)){alert('Este lançamento possui vínculo financeiro. Desvincule antes de excluir.');return;}
  fecharDetalhes();
  root.excluirLanc(id);
  setTimeout(refresh,80);
};

function init(){
  css();nav();area();wrapRender();
  const grade=document.getElementById('dre-body');
  if(grade){
    grade.tabIndex=0;
    grade.setAttribute('role','region');
    grade.setAttribute('aria-label','Tabela do demonstrativo por mês');
  }
  document.body.classList.add('dre-clean');
  document.body.classList.toggle('dre-tools-open',st.ferramentas);
  setView(['lancamentos','conciliacao','planejamento'].includes(st.view)?st.view:'demonstrativo');
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>setTimeout(init,180));else setTimeout(init,180);
})(window);
