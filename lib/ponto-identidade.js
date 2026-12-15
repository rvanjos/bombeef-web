'use strict';

const nome = valor => String(valor || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
const email = valor => String(valor || '').trim().toLowerCase();

async function funcionarioDoPonto(pool, user) {
  if (!user?.id || !user?.lojaId) return { erro:'Identifique sua conta e a loja para acessar o ponto.' };
  const {rows} = await pool.query(`
    SELECT f.id, f.usa_ponto, f.nome, f.email, u.nome AS login_nome, u.email AS login_email
    FROM funcionarios f JOIN usuarios u ON u.id=f.usuario_id AND u.ativo=true
    WHERE f.usuario_id=$1 AND f.loja_id=$2 AND f.ativo=true AND COALESCE(f.freelancer,false)=false
    ORDER BY f.id LIMIT 2
  `, [user.id, user.lojaId]);
  if (!rows.length) return { erro:'Seu login não está vinculado a um funcionário nesta loja. Procure o administrador.' };
  if (rows.length !== 1) return { erro:'Seu login está vinculado a mais de um funcionário. O administrador precisa corrigir o vínculo.' };
  const f = rows[0];
  const mesmoNome = nome(f.nome) && nome(f.nome) === nome(f.login_nome);
  const mesmoEmail = email(f.email) && email(f.email) === email(f.login_email);
  if (!mesmoNome && !mesmoEmail) return { erro:'O vínculo do seu login com o cadastro do funcionário precisa ser conferido pelo administrador.' };
  return { funcionario:f };
}

module.exports = { funcionarioDoPonto };
