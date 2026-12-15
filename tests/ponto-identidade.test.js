const assert=require('node:assert/strict');
const {test}=require('node:test');
const {funcionarioDoPonto}=require('../lib/ponto-identidade');
const user={id:17,lojaId:2};
const database=rows=>({query:async(sql,params)=>{
  assert.match(sql,/lojas l ON l\.id=\$2[\s\S]*f\.loja_id=l\.id[\s\S]*u\.id=\$1/);
  assert.deepEqual(params,[17,2]);
  return {rows};
}});
const equipe=[
  {id:12,nome:'Daniela Aparecida de Faria',usuario_id:20},
  {id:13,nome:'Jiuscelene De Lourdes Vieira',usuario_id:17},
  {id:14,nome:'Lucas Krebs Pereira',usuario_id:null},
];
const como=(login_email,rows=equipe,loja_codigo='valinhos')=>database(rows.map(f=>({...f,login_email,loja_codigo,login_id:17})));

test('restaura o ponto para as três contas de Valinhos com apelido, vínculo trocado ou ausente',async()=>{
  for(const [login,id] of [['dani@valinhos',12],['jiu@valinhos',13],['lucas@bbvalinhos',14]]){
    assert.equal((await funcionarioDoPonto(como(login),user)).funcionario.id,id);
  }
});
test('não usa outro cartão se o cadastro esperado faltar, estiver duplicado ou for de outra loja',async()=>{
  for(const db of [como('dani@valinhos',equipe.slice(1)),como('dani@valinhos',[...equipe,{...equipe[0],id:18}]),como('dani@valinhos',equipe,'indaiatuba')]){
    assert.ok((await funcionarioDoPonto(db,user)).erro);
  }
});
test('outra conta não acessa cadastro reservado, mesmo se estiver vinculada por engano',async()=>{
  const outros=[{...equipe[1],email:'outra@valinhos'}];
  assert.ok((await funcionarioDoPonto(como('outra@valinhos',outros),user)).erro);
});
test('mantém o vínculo pessoal válido nas demais lojas, por nome ou e-mail',async()=>{
  const base={id:18,nome:'João da Silva',usuario_id:17};
  for(const registro of [{...base,login_nome:'  JOAO DA SILVA '},{...base,email:'joao@exemplo.com'}]){
    assert.equal((await funcionarioDoPonto(como('joao@exemplo.com',[registro],'indaiatuba'),user)).funcionario.id,18);
  }
});
