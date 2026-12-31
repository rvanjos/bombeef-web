/**
 * public/js/api.js — Bom Beef Sistema de Gestão
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Uso exclusivo. Reprodução proibida.
 */
(function(w) {
  'use strict';

  const _emIframe = w.self !== w.top;

  // Retiradas: a visão gerencial é a entrada padrão. O fluxo operacional
  // completo permanece disponível com ?legacy=1 para lançamentos avançados.
  if (/\/retiradas\.html$/i.test(w.location.pathname) && new URLSearchParams(w.location.search).get('legacy') !== '1') {
    w.location.replace('/retiradas-gestao.html');
    return;
  }

  // Iframes compartilham sessionStorage com o portal. Cada módulo mantém a
  // sessão com que abriu para não apagar/trocar o acesso das outras telas.
  let _frameToken = _emIframe ? (sessionStorage.getItem('bb_token') || '') : '';
  let _lojaAlterada = false;
  function identidadeToken(tk) {
    try { const p=JSON.parse(atob(tk.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')));return [p.id,p.lojaId,p.sessaoId].join(':'); }
    catch (_) { return null; }
  }
  function invalidarFrame(){
    _lojaAlterada=true;_frameToken='';w.__bbUsuario=null;
    if(document.documentElement)document.documentElement.style.visibility='hidden';
  }
  function getToken() {
    return _emIframe ? (!_lojaAlterada && identidadeToken(_frameToken) && identidadeToken(_frameToken)===identidadeToken(sessionStorage.getItem('bb_token')||'') ? _frameToken : '') : (sessionStorage.getItem('bb_token') || '');
  }
  function setToken(tk) {
    if (!tk) return;
    if (_emIframe) {
      if (_lojaAlterada) return;
      if (_frameToken && identidadeToken(_frameToken) !== identidadeToken(tk)) {
        invalidarFrame();
        return;
      }
      _frameToken = tk;
    } else sessionStorage.setItem('bb_token', tk);
  }
  function acessoDisponivel() {
    if (_lojaAlterada) return false;
    if (getToken()) return true;
    if (_emIframe) { try { w.parent.postMessage({ type:'bb_request_auth' }, w.location.origin); } catch (_) {} }
    return false;
  }

  let _logoutEmAndamento = false;
  function handle401() {
    if (_logoutEmAndamento) return;
    if (_emIframe) {
      // Um módulo pode carregar com token antigo antes de o portal repassar o
      // token atual. Isso não deve encerrar a sessão inteira do usuário.
      // Pede nova autenticação ao portal e deixa somente esta requisição falhar.
      try { w.parent.postMessage({ type: 'bb_request_auth' }, '*'); } catch (_) {}
      return;
    }
    sessionStorage.removeItem('bb_token');
    localStorage.removeItem('bb_token');
    _logoutEmAndamento = true;
    w.location.href = '/';
  }

  let _refreshing = false;
  let _refreshProm = null;
  async function tryRefresh() {
    if (!_refreshing) {
      _refreshing = true;
      const tk = getToken();
      _refreshProm = fetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + tk }
      }).then(r => r.json()).then(r => getToken() === tk ? r : ({ok:false,alterado:true})).catch(() => ({ ok: false }))
        .finally(() => { _refreshing = false; });
    }
    return _refreshProm;
  }

  async function apiFetch(path, opts = {}) {
    if (!acessoDisponivel()) return {ok:false,erro:'Aguardando acesso à loja'};
    const tkInicial = getToken();
    const makeHeaders = () => ({
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + getToken(),
      ...(opts.headers || {}),
    });
    let res;
    try {
      res = await fetch(path, { cache: 'no-store', ...opts, headers: makeHeaders() });
    } catch (_) {
      return { ok: false, erro: 'Sem conexão com o servidor' };
    }
    if (getToken() !== tkInicial || _lojaAlterada) return {ok:false,erro:'Acesso atualizado. Recarregue o módulo'};
    if (res.status === 401) {
      try {
        const ref = await tryRefresh();
        if (ref?.alterado || getToken() !== tkInicial || _lojaAlterada) return {ok:false,erro:'Acesso atualizado. Recarregue o módulo'};
        if (ref && ref.ok && ref.token) {
          setToken(ref.token);
          res = await fetch(path, { cache: 'no-store', ...opts, headers: makeHeaders() });
          if (res.status !== 401) {
            try { return await res.json(); }
            catch(_) { return { ok: false, erro: 'Resposta inválida' }; }
          }
        }
      } catch(_) {}
      handle401();
      throw new Error('Sessão expirada');
    }
    try { return await res.json(); }
    catch (_) { return { ok: false, erro: 'Resposta inválida do servidor' }; }
  }

  async function apiUpload(path, formData, method = 'POST') {
    if (!acessoDisponivel()) return {ok:false,erro:'Aguardando acesso à loja'};
    const tkInicial = getToken();
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: { 'Authorization': 'Bearer ' + getToken() },
        body: formData,
      });
    } catch (_) { return { ok: false, erro: 'Sem conexão com o servidor' }; }
    if (getToken() !== tkInicial || _lojaAlterada) return {ok:false,erro:'Acesso atualizado. Recarregue o módulo'};
    if (res.status === 401) {
      try {
        const ref = await tryRefresh();
        if (ref?.alterado || getToken() !== tkInicial || _lojaAlterada) return {ok:false,erro:'Acesso atualizado. Recarregue o módulo'};
        if (ref && ref.ok && ref.token) {
          setToken(ref.token);
          res = await fetch(path, {
            method,
            headers: { 'Authorization': 'Bearer ' + ref.token },
            body: formData,
          });
          if (res.status !== 401) {
            try { return await res.json(); } catch(_) { return { ok:false }; }
          }
        }
      } catch(_) {}
      handle401();
      throw new Error('Sessão expirada');
    }
    try { return await res.json(); }
    catch (_) { return { ok: false, erro: 'Resposta inválida do servidor' }; }
  }

  const api = {
    token:  getToken,
    setToken,
    get:    (path)       => apiFetch(path),
    post:   (path, body) => apiFetch(path, { method: 'POST',  body: JSON.stringify(body) }),
    put:    (path, body) => apiFetch(path, { method: 'PUT',   body: JSON.stringify(body) }),
    patch:  (path, body) => apiFetch(path, { method: 'PATCH', body: JSON.stringify(body) }),
    delete: (path, body) => apiFetch(path, { method: 'DELETE', ...(body ? { body: JSON.stringify(body) } : {}) }),
    upload: apiUpload,
  };

  const fmt = {
    brl: v => 'R$ ' + parseFloat(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    n:   v => parseInt(v || 0).toLocaleString('pt-BR'),
    pct: v => parseFloat(v || 0).toFixed(1) + '%',
    date: iso => {
      if (!iso) return '—';
      const s = String(iso).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '⚠️ data inválida';
      const [y, m, d] = s.split('-');
      return `${d}/${m}/${y}`;
    },
    dateInput: iso => iso ? String(iso).slice(0, 10) : '',
    mesAtual: () => {
      const d = new Date();
      return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    },
    mesFromDate: iso => {
      if (!iso) return '';
      const s = String(iso).slice(0, 10);
      return s.slice(5, 7) + '/' + s.slice(0, 4);
    },
  };

  let _toastTimer;
  function toast(msg, ms = 2500) {
    let el = document.getElementById('bb-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'bb-toast';
      el.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%) translateY(60px);background:#333;color:#fff;padding:9px 20px;border-radius:9px;font-size:13px;z-index:9999;transition:transform .3s;pointer-events:none;font-family:DM Sans,sans-serif;white-space:nowrap;max-width:90vw;overflow:hidden;text-overflow:ellipsis;';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.transform = 'translateX(-50%) translateY(0)';
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => { el.style.transform = 'translateX(-50%) translateY(60px)'; }, ms);
  }

  const _mod = { nome: null, init: null, reload: null, eventos: [] };
  let _initFeito = false;
  function _rodarInit(usuario) {
    if (_initFeito || typeof _mod.init !== 'function') return;
    _initFeito = true;
    try { _mod.init(usuario); }
    catch (e) { console.error('[BB] init de "' + _mod.nome + '":', e); }
  }
  function modulo(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    _mod.nome    = cfg.nome    || 'modulo';
    _mod.init    = cfg.init    || null;
    _mod.reload  = cfg.reload  || null;
    _mod.eventos = Array.isArray(cfg.eventos) ? cfg.eventos : [];
    if (_bbReady) _rodarInit(w.__bbUsuario || _usuarioDoToken());
  }
  function recarregar() {
    if (typeof _mod.reload !== 'function') return;
    try { _mod.reload(); }
    catch (e) { console.error('[BB] reload de "' + _mod.nome + '":', e); }
  }

  let _tReload = null;
  w.addEventListener('message', function (e) {
    if (!e.data || e.data.type !== 'bb_data_changed') return;
    if (!_mod.eventos.length || typeof _mod.reload !== 'function') return;
    const tipo = e.data.evento && e.data.evento.type;
    if (_mod.eventos.indexOf(tipo) === -1) return;
    clearTimeout(_tReload);
    _tReload = setTimeout(recarregar, 400);
  });

  let _bbReady = false;
  function _payloadDoToken() {
    try {
      const parte = getToken().split('.')[1];
      if (!parte) return {};
      const base64 = parte.replace(/-/g,'+').replace(/_/g,'/');
      const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
      return JSON.parse(atob(padded));
    } catch (_) { return {}; }
  }
  function _usuarioDoToken() {
    const p = _payloadDoToken();
    if (!p || !p.perfil) return {};
    return {
      id: p.id || null,
      nome: p.nome || '',
      email: p.email || '',
      perfil: p.perfil || '',
      sessaoId: p.sessaoId || null,
      lojaId: p.lojaId || null,
      lojaCodigo: p.lojaCodigo || null,
      empresaId: p.empresaId || null,
      vinculoLojaId: p.vinculoLojaId || null,
      lojaNome: p.lojaNome || '',
    };
  }
  function _perfilDoToken() {
    return _payloadDoToken().perfil || '';
  }
  function _injetarVisaoMultiloja(usuario) {
    if (!/\/config\.html$/i.test(location.pathname)) return;
    const perfil = usuario?.perfil || _perfilDoToken();
    if (perfil !== 'admin' || usuario?.admin_global!==true || _payloadDoToken().lojaCodigo!=='valinhos' || document.getElementById('bb-multiloja-admin-link')) return;
    const btn = document.createElement('button');
    btn.id = 'bb-multiloja-admin-link';
    btn.type = 'button';
    btn.innerHTML = '🏢 <span>Visão Multi-loja</span>';
    btn.title = 'Abrir visão administrativa consolidada de todas as lojas';
    btn.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9990;border:0;border-radius:10px;background:#8B0000;color:#fff;padding:10px 14px;font:700 12px DM Sans,sans-serif;box-shadow:0 6px 20px rgba(90,0,0,.24);cursor:pointer;display:flex;gap:7px;align-items:center';
    btn.onclick = () => {
      try { w.top.open('/admin-multiloja.html', '_blank'); }
      catch (_) { w.open('/admin-multiloja.html', '_blank'); }
    };
    document.body.appendChild(btn);
  }

  function _injetarPendenciasFuncionarios(usuario) {
    if (!/\/rh\.html$/i.test(location.pathname)) return;
    const perfil = usuario?.perfil || _perfilDoToken();
    if (perfil !== 'admin' || document.getElementById('bb-rh-pendencias-tab')) return;
    const tabs = document.querySelector('.tabs');
    if (!tabs) return;
    const btn = document.createElement('button');
    btn.id = 'bb-rh-pendencias-tab';
    btn.type = 'button';
    btn.className = 'tab';
    btn.textContent = '💳 Pendências Funcionários';
    btn.title = 'Relatório financeiro das retiradas pendentes por funcionário';
    btn.onclick = () => { w.location.href = '/funcionarios-pendencias.html'; };
    const relatorio = [...tabs.querySelectorAll('button')].find(b => /Relatório/i.test(b.textContent || ''));
    if (relatorio) tabs.insertBefore(btn, relatorio);
    else tabs.appendChild(btn);
  }

  function _dispararReady(usuario) {
    const usuarioEfetivo = usuario && usuario.perfil ? usuario : (w.__bbUsuario || _usuarioDoToken());
    if (usuarioEfetivo && usuarioEfetivo.perfil && !w.__bbUsuario) w.__bbUsuario = usuarioEfetivo;
    if (_lojaAlterada || !getToken() || document.readyState==='loading') return;
    if (_bbReady) {
      _injetarVisaoMultiloja(usuarioEfetivo);
      _injetarPendenciasFuncionarios(usuarioEfetivo);
      return;
    }
    _bbReady = true;
    _injetarVisaoMultiloja(usuarioEfetivo);
    _injetarPendenciasFuncionarios(usuarioEfetivo);
    if (typeof w.onBBReady === 'function') {
      try { w.onBBReady(usuarioEfetivo); } catch(e) { console.error('[BB] onBBReady:', e); }
    }
    _rodarInit(usuarioEfetivo);
  }

  window.addEventListener('message', e => {
    if (e.origin !== w.location.origin || (_emIframe && e.source !== w.parent)) return;
    if (_emIframe && e.data?.type === 'bb_logout') { invalidarFrame(); return; }
    if (e.data?.type === 'bb_token' && e.data.token) {
      setToken(e.data.token);
      if (_lojaAlterada) return;
      w.__bbUsuario = e.data.usuario || _usuarioDoToken();
      _dispararReady(w.__bbUsuario);
    }
  });

  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>_dispararReady(w.__bbUsuario||_usuarioDoToken()),{once:true});
  if (getToken()) {
    setTimeout(() => _dispararReady(w.__bbUsuario || _usuarioDoToken()), 50);
    if (_emIframe && !w.__bbUsuario) {
      try { w.parent.postMessage({ type: 'bb_request_auth' }, '*'); } catch (_) {}
    }
  } else if (_emIframe) {
    function _pedirToken() {
      try { w.parent.postMessage({ type: 'bb_request_auth' }, '*'); } catch (_) {}
    }
    _pedirToken();
    [500, 1500, 4000].forEach(d => setTimeout(() => {
      if (_bbReady) return;
      if (getToken()) _dispararReady(w.__bbUsuario || _usuarioDoToken());
      else _pedirToken();
    }, d));
  }

  w.BB = { api, fmt, toast, modulo, recarregar };

})(window);
