# Comunicação WhatsApp — etapa 1

- Canal manual: prepara link HTTPS wa.me para cada destinatário pendente, com texto genérico. A ação exige clique do gestor; o operador revisa e envia no WhatsApp. Não usa API, QR code, sessão automatizada ou credenciais Meta.
- RH: somente consulta administrativa da loja ativa, documentos ativos e funcionários ativos com pendência de visualização ou confirmação. Não envia títulos, arquivos, dados salariais nem outros dados do documento. Telefones ausentes/inválidos não geram links; número brasileiro normalizado com DDI 55.
- O sistema não registra entrega nem envio pelo simples clique. A confirmação continua exclusivamente no Portal RH.
- Próximas etapas: reutilizar a preparação de mensagem em outros módulos, definir finalidade, autorização e destinatários por loja. Se houver demanda por automação, criar adaptador oficial Meta, configuração por loja, consentimento quando aplicável, templates aprovados, fila, idempotência e webhooks de status. Não alterar a lógica de documentos nem misturar credenciais entre lojas. A integração Meta não está implementada.

## Etapa 2 — Fiado
Cobrança manual individual a partir do painel, clientes, detalhes e extrato. Saldo consultado no servidor, apenas vendas abertas/parciais e unidade ativa. Perfil admin/gestor ou gerente operacional com fiado_pagamentos. Prévia de destinatário, telefone, valor e mensagem; validade local de dois minutos e atualização quando houver evento de mudança. Não lança pagamentos, não registra entrega, não envia automaticamente nem inclui chave PIX não configurada. Preserva cópia de extrato e simulador de negociação. Revisão visual do RH prioriza título, destinatário, arquivo e competência, sem mudar registros ou regras de recebimento.
