---
id: email-notifications
title: E-mails da Waka
summary: Quais e-mails a Waka envia (códigos de acesso, convites, mudanças de equipe e conta, cobrança, tarefas agendadas, contas expiradas), quem recebe cada um e em qual idioma.
source: a2dfae9335bc
---

## O que faz

Quando o e-mail está configurado na instalação, a Waka envia e-mails curtos sobre sua conta, sua equipe e seu trabalho. Cada e-mail tem um título, algumas linhas e, em geral, um botão que abre a página certa no app web, e diz no final por que você o recebeu.

E-mails para você:

- Códigos de acesso e códigos de verificação adicional.
- Um e-mail de boas-vindas quando você cria uma conta.
- Um aviso para o endereço anterior quando o e-mail da sua conta muda, e uma confirmação depois que sua conta é excluída.
- Um convite quando um admin convida você para uma equipe.
- Quando um admin remove você de uma equipe, quando sua função muda entre Admin e Membro, ou quando uma equipe de que você faz parte é excluída.
- Quando alguém aceita um convite que você enviou.
- Para uma tarefa que você criou na web: o início de cada novo resultado e um aviso quando uma execução falha.
- Quando uma das suas contas conectadas privadas expira e precisa ser reconectada.

E-mails para os admins da equipe:

- Quando alguém entra na equipe pelo link de convite.
- Quando uma conta conectada da equipe expira.
- Cobrança: pagamento recebido (créditos do plano ou uma recarga), falha na renovação, um lembrete cerca de um dia antes do fim do período de carência de uma renovação não paga, uma assinatura encerrada, faturas e lembretes de recarga, alertas de orçamento e de uso, e pedidos de mais créditos feitos por membros.

## Disponibilidade e pré-requisitos

Os e-mails exigem que o e-mail esteja configurado na instalação; no serviço hospedado em openwaka.com ele está. Sem isso, a Waka não envia nenhum e-mail e todo o resto continua funcionando: os convites viram links para copiar, e os avisos listados aqui simplesmente não são enviados.

Os e-mails de cobrança vão para até cinco dos admins mais antigos da equipe com endereço de e-mail verificado. Os e-mails vão apenas para endereços reais, nunca para contas provisórias criadas para apps de mensagens.

## Como usar

- Idioma: cada e-mail usa o idioma salvo no seu "Perfil". Os códigos de acesso usam o idioma da página em que você estava, e o e-mail de boas-vindas também, quando ainda não há idioma salvo.
- Links: os botões abrem a página de que você precisa, como "Membros", "Cobrança", "Tarefas agendadas" ou "Integrações". Entre na sua conta se for solicitado.
- Imagens: o logotipo e as fontes da Waka são carregados do site da instalação. Se o seu app de e-mail bloquear imagens, o texto continua legível por completo.

## Limites

- Não é possível desativar e-mails individualmente. Códigos de acesso, convites e e-mails de cobrança são necessários para usar a Waka.
- O e-mail da tarefa agendada contém cerca dos primeiros 400 caracteres do resultado, então essa parte fica guardada na sua caixa de entrada. O resultado completo continua no chat web.
- Os e-mails são enviados uma vez, quando as coisas acontecem. Se o envio falhar, a Waka não tenta de novo e a ação em si continua valendo.
- A Waka não envia e-mails de marketing, sequências de boas-vindas nem lembretes de inatividade.

## Equívocos comuns

- Responder a um e-mail da Waka não chega à Waka nem à sua equipe. Use o app web ou um app de mensagens vinculado.
- Um e-mail não concede acesso. Um membro removido continua removido mesmo que abra um e-mail de convite antigo.
- Os resultados de tarefas que entregam no WhatsApp, Telegram ou Slack chegam nesse chat, não por e-mail.
