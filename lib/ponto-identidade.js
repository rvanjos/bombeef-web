'use strict';

const nome = valor => String(valor || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
const email = valor => String(valor || '').trim().toLowerCase();

// Contas legadas da equipe: o login é um apelido e os vínculos podem estar trocados.
// O valor é o nome completo no cadastro da loja; não modifica o cadastro nem o histórico.
const EQUIPE_VALINHOS = new Map([
  ['dani@valinhos','daniela aparecida de faria'],
  ['jiu@valinhos','jiuscelene de lourdes vieira'],
  ['lucas@bbvalinhos','lucas krebs pereira'],
]);
const cadastrosReservados = new Set(EQUIPE_VALINHOS.values());

async function funcionarioDoPonto(pool, user) {
  if (!user?.id || !user?.lojaId) return { erro:'Identifique sua conta e a loja para acessar o ponto.' };
  const {rows} = await pool.query(`
    SELECT f.id, f.usa_ponto, f.nome, f.email, f.usuario_id, u.nome AS login_nome,
           u.email AS login_email, l.codigo AS loja_codigo, u.id AS login_id
    FROM usuarios u JOIN lojas l ON l.id=$2
    JOIN funcionarios f ON f.loja_id=l.id
    WHERE u.id=$1 AND u.ativo=true AND f.ativo=true AND COALESCE(f.freelancer,false)=false
      AND (l.codigo='valinhos' OR f.usuario_id=u.id)
  `, [user.id, user.lojaId]);

  const sessao=rows[0];
  const valinhos=sessao?.loja_codigo==='valinhos';
  const nomeLegado=valinhos ? EQUIPE_VALINHOS.get(email(sessao.login_email)) : undefined;
  const candidatos=nomeLegado
    ? rows.filter(f => nome(f.nome)===nomeLegado)
    : rows.filter(f => Number(f.usuario_id)===Number(f.login_id));

  if (!candidatos.length) return { erro:'Seu login não está vinculado a um funcionário nesta loja. Procure o administrador.' };
  if (candidatos.length !== 1) return { erro:'Seu login está vinculado a mais de um funcionário. O administrador precisa corrigir o vínculo.' };
  const f=candidatos[0];
  if (nomeLegado) return { funcionario:f };
  if (valinhos && cadastrosReservados.has(nome(f.nome))) return { erro:'O cadastro está reservado à conta pessoal do funcionário. Procure o administrador.' };
  const mesmoNome = nome(f.nome) && nome(f.nome) === nome(f.login_nome);
  const mesmoEmail = email(f.email) && email(f.email) === email(f.login_email);
  if (!mesmoNome && !mesmoEmail) return { erro:'O vínculo do seu login com o cadastro do funcionário precisa ser conferido pelo administrador.' };
  return { funcionario:f };
}

module.exports = { funcionarioDoPonto };
