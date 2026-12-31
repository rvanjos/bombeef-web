# Comunicação WhatsApp — etapa 1

- Canal manual: prepara link HTTPS wa.me para cada destinatário pendente, com texto genérico. A ação exige clique do gestor; o operador revisa e envia no WhatsApp. Não usa API, QR code, sessão automatizada ou credenciais Meta.
- RH: somente consulta administrativa da loja ativa, documentos ativos e funcionários ativos com pendência de visualização ou confirmação. Não envia títulos, arquivos, dados salariais nem outros dados do documento. Telefones ausentes/inválidos não geram links; número brasileiro normalizado com DDI 55.
- O sistema não registra entrega nem envio pelo simples clique. A confirmação continua exclusivamente no Portal RH.
- Próximas etapas: reutilizar a preparação de mensagem em outros módulos, definir finalidade, autorização e destinatários por loja. Se houver demanda por automação, criar adaptador oficial Meta, configuração por loja, consentimento quando aplicável, templates aprovados, fila, idempotência e webhooks de status. Não alterar a lógica de documentos nem misturar credenciais entre lojas. A integração Meta não está implementada.
