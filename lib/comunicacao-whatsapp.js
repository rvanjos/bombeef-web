'use strict';
// Canal manual: prepara um link, nunca envia mensagem nem confirma entrega.
// Futuro adaptador Meta pode reutilizar o destinatário normalizado e a finalidade.
function normalizarTelefoneBrasil(telefone){
 const raw=String(telefone??'').trim();
 if(!raw||!/^[+\d\s().-]+$/.test(raw))return null;
 let n=raw.replace(/\D/g,'');
 if(n.length===10||n.length===11){if(raw.startsWith('+'))return null;n='55'+n;}
 if(!/^55[1-9]\d(?:[2-5]\d{7}|9\d{8})$/.test(n))return null;
 return n;
}
function prepararEnvioManual({telefone,mensagem}={}){
 const numero=normalizarTelefoneBrasil(telefone);
 if(!numero||typeof mensagem!=='string'||!mensagem.trim()||mensagem.length>1500)return null;
 return {canal:'whatsapp_manual',url:'https://wa.me/'+numero+'?text='+encodeURIComponent(mensagem)};
}
function lembreteDocumentoRH({telefone,ativo,visualizado,confirmado,exigeConfirmacao}={}){
 if(ativo!==true||confirmado|| (visualizado&&!exigeConfirmacao))return null;
 const texto=visualizado?'Olá! Há uma confirmação de recebimento pendente no Portal do RH do Bom Beef. Acesse o sistema em RH > Meus documentos e confirme o recebimento quando estiver pronto. Obrigado!':'Olá! Há um documento pendente no Portal do RH do Bom Beef. Acesse o sistema em RH > Meus documentos, visualize o arquivo e confirme o recebimento quando solicitado. Obrigado!';
 return prepararEnvioManual({telefone,mensagem:texto});
}
function podeCobrarFiado(usuario){
 return ['admin','gestor'].includes(usuario?.perfil)||
   (usuario?.perfil==='gerente_operacional'&&usuario?.permissoes?.fiado_pagamentos===true);
}
function prepararCobrancaFiado({telefone,nome,loja,saldoCentavos}={}){
 if(!Number.isSafeInteger(saldoCentavos)||saldoCentavos<=0)return null;
 const limpar=v=>String(v??'').replace(/[\r\n\t*_~`]/g,' ').replace(/\s+/g,' ').trim().slice(0,120);
 const cliente=limpar(nome),unidade=limpar(loja);
 if(!cliente||!unidade)return null;
 const valor=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(saldoCentavos/100);
 const mensagem='Olá, '+cliente+'! Tudo bem?\n\nAqui é da '+unidade+'. Conferimos seu saldo em aberto e o valor atualizado é de *'+valor+'*.\n\nPodemos combinar o pagamento? Se já tiver realizado, por favor nos avise para conferirmos.\n\nObrigado pela preferência!';
 const envio=prepararEnvioManual({telefone,mensagem});
 return envio?{...envio,mensagem,numero:normalizarTelefoneBrasil(telefone)}:null;
}
module.exports={normalizarTelefoneBrasil,prepararEnvioManual,lembreteDocumentoRH,podeCobrarFiado,prepararCobrancaFiado};
