const test=require('node:test'),assert=require('node:assert/strict');
const H=require('../public/js/ponto-horas');
const dia={entrada:'2026-12-03T09:00:59-03:00',saida_intervalo:'2026-12-03T12:00:55-03:00',retorno_intervalo:'2026-12-03T13:00:01-03:00',saida:'2026-12-03T18:20:01-03:00'};
test('8h20 pelas batidas entram como 8h e deixam saldo zero sem extra aprovada',()=>{
  assert.equal(H.registrado(dia),500);
  assert.equal(H.apurado(dia,8),480);
  assert.equal(H.apurado({...dia,extra_minutos:35,aprovacao_status:'pendente'},8),480);
  assert.equal(H.apurado({...dia,extra_minutos:35,aprovacao_status:'rejeitado'},8),480);
});
test('extra aprovada usa jornada do dia; troca de folga não credita a extra',()=>{
  const r={...dia,saida:'2026-12-03T18:35:00-03:00',extra_minutos:35,aprovacao_status:'aprovado'};
  assert.equal(H.apurado(r,8),515);
  assert.equal(H.apurado({...r,troca_folga:true},8),480);
  assert.equal(H.apurado(dia,5),300);
});
test('jornada incompleta e déficit não ganham crédito fictício',()=>{
  assert.equal(H.apurado({...dia,saida:null},8),null);
  assert.equal(H.apurado({...dia,saida:'2026-12-03T17:50:00-03:00'},8),470);
});
