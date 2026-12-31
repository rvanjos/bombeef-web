'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const storage = new AsyncLocalStorage();
let modoEstrito = false;

function executarNaLoja(lojaId, callback) {
  const id = Number(lojaId);
  if (!Number.isSafeInteger(id) || id<=0) throw new Error('Contexto de loja obrigatório');
  modoEstrito = true;
  return storage.run({ lojaId: id, sistema: false }, callback);
}

function executarComoSistema(callback) {
  return storage.run({ lojaId: null, sistema: true }, callback);
}

function lojaAtual() {
  return storage.getStore()?.lojaId || null;
}

function contextoAtual() {
  const ctx = storage.getStore();
  if (ctx?.sistema) return { lojaId: null, sistema: true };
  if (ctx?.lojaId) return { lojaId: Number(ctx.lojaId), sistema: false };
  return { lojaId: null, sistema: !modoEstrito };
}

function protegerPoolPorLoja(pool) {
  if (pool.__bbTenantProtected) return pool;
  pool.__bbTenantProtected = true;

  const conectarOriginal = pool.connect.bind(pool);

  async function aplicarContexto(queryOriginal, cache = {}) {
    const ctx = contextoAtual();
    const chave = `${ctx.sistema ? 1 : 0}:${ctx.lojaId || ''}`;
    if (cache.chave === chave) return;

    await queryOriginal(`SELECT set_config('app.bb_system',$1,false), set_config('app.loja_id',$2,false)`, [ctx.sistema ? '1' : '0',ctx.lojaId ? String(ctx.lojaId) : '']);
    cache.chave = chave;
  }

  async function limparContexto(queryOriginal) {
    await queryOriginal(`SELECT set_config('app.loja_id','',false), set_config('app.bb_system','',false)`);
  }

  async function prepararClient(client) {
    if (!client || typeof client.query !== 'function') return client;
    if (client.__bbTenantWrapped) return client;

    client.__bbTenantWrapped = true;
    const queryOriginal = client.query.bind(client);
    const releaseOriginal = client.release.bind(client);
    const cache = { chave: null };
    let emTransacao = false;

    client.query = async (...queryArgs) => {
      await aplicarContexto(queryOriginal, cache);

      const sql = typeof queryArgs[0] === 'string'
        ? queryArgs[0]
        : String(queryArgs[0]?.text || '');
      const normalizada = sql.trim().replace(/\s+/g, ' ').toUpperCase();

      const resultado = await queryOriginal(...queryArgs);

      if (/^(BEGIN|START TRANSACTION)\b/.test(normalizada)) emTransacao = true;
      else if (/^ROLLBACK\s+TO\b/.test(normalizada)) cache.chave = null;
      else if (/^(COMMIT|ROLLBACK)\b/.test(normalizada)) {emTransacao = false;cache.chave=null;}

      return resultado;
    };

    client.release = (...releaseArgs) => {
      let descartar=releaseArgs[0]||false;
      Promise.resolve()
        .then(() => emTransacao ? queryOriginal('ROLLBACK') : null)
        .then(() => limparContexto(queryOriginal))
        .catch(() => {descartar=true;})
        .finally(() => {
          emTransacao = false;
          client.query = queryOriginal;
          client.release = releaseOriginal;
          client.__bbTenantWrapped = false;
          releaseOriginal(descartar);
        });
    };

    return client;
  }

  pool.query = async function consultaComContexto(...args) {
    const client = await conectarOriginal();
    const queryOriginal = client.query.bind(client);
    try {
      await aplicarContexto(queryOriginal, { chave: null });
      return await queryOriginal(...args);
    } finally {
      let descartar=false;
      try{await limparContexto(queryOriginal);}catch(_){descartar=true;}
      client.release(descartar);
    }
  };

  // Compatível tanto com `await pool.connect()` quanto com `pool.connect(callback)`.
  pool.connect = function conexaoComContexto(...args) {
    const ultimo = args[args.length - 1];
    if (typeof ultimo === 'function') {
      const callback = args.pop();
      return conectarOriginal(...args, (err, client) => {
        if (err) return callback(err);
        prepararClient(client)
          .then(clientPreparado => callback(null, clientPreparado, (...doneArgs) => clientPreparado.release(...doneArgs)))
          .catch(callback);
      });
    }
    return conectarOriginal(...args).then(prepararClient);
  };

  return pool;
}

module.exports = {
  executarNaLoja,
  executarComoSistema,
  lojaAtual,
  contextoAtual,
  protegerPoolPorLoja,
};
