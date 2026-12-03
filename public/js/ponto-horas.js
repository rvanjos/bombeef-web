(function(root,factory){
  const horas=factory();
  if(typeof module==='object'&&module.exports)module.exports=horas;
  if(root)root.PontoHoras=horas;
})(typeof window==='object'?window:null,function(){
  const minuto=t=>Math.floor(Date.parse(t)/60000);
  function registrado(r){
    if(!r.entrada||!r.saida)return null;
    const intervalo=r.saida_intervalo&&r.retorno_intervalo
      ? Math.max(0,minuto(r.retorno_intervalo)-minuto(r.saida_intervalo)):0;
    return Math.max(0,minuto(r.saida)-minuto(r.entrada)-intervalo);
  }
  const extraAprovada=r=>r.aprovacao_status==='aprovado'&&!r.troca_folga?Math.max(0,Number(r.extra_minutos)||0):0;
  const previsto=h=>Math.max(0,Math.round(Number(h)*60));
  function apurado(r,jornada,batidas=registrado(r)){
    return batidas===null?null:Math.min(batidas,previsto(jornada))+extraAprovada(r);
  }
  const formatar=n=>n===null?'—':Math.floor(n/60)+'h'+String(n%60).padStart(2,'0');
  return {registrado,extraAprovada,previsto,apurado,formatar};
});
