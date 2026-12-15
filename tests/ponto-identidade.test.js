const assert=require('node:assert/strict');
const {test}=require('node:test');
const {funcionarioDoPonto}=require('../lib/ponto-identidade');
const user={id:17,lojaId:2};
const dani={id:12,nome:'Daniela de Fária',login_nome:'  DANIELA DE FARIA '};
const jiu={id:13,nome:'Jiuscelene',login_nome:'Daniela de Faria'};
const database=rows=>({query:async(sql,params)=>{
  assert.match(sql,/f\.usuario_id=\$1 AND f\.loja_id=\$2/);
  assert.deepEqual(params,[17,2]);
  return {rows};
}});
test('aceita um único vínculo consistente, pelo nome ou e-mail de login',async()=>{
  assert.equal((await funcionarioDoPonto(database([dani]),user)).funcionario.id,12);
  const alias={...dani,login_nome:'Dani',email:'dani@exemplo.com',login_email:'DANI@EXEMPLO.COM'};
  assert.equal((await funcionarioDoPonto(database([alias]),user)).funcionario.id,12);
});
test('bloqueia nome de outra pessoa, vínculo duplicado e ausência de vínculo',async()=>{
  for(const rows of [[jiu],[dani,jiu],[]]){
    const r=await funcionarioDoPonto(database(rows),user);
    assert.ok(r.erro);
    assert.equal(r.funcionario,undefined);
  }
});
