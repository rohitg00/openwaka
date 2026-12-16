---
id: scheduled-tasks
title: Tarefas agendadas e follow-ups
summary: Peça para a Waka fazer algo mais tarde ou de forma recorrente; os resultados voltam para o chat onde você pediu.
source: d966492e69ab
---

## O que faz

Uma tarefa agendada faz a Waka executar uma instrução salva mais tarde, como um lembrete, um relatório semanal ou uma checagem periódica. O resultado vai para o chat onde a tarefa foi criada: seu chat na web, no WhatsApp ou no Telegram, ou a thread ou DM no Slack.

Os agendamentos podem ser únicos, semanais (em dias escolhidos ou todo dia), mensais (do dia 1 ao 31; meses mais curtos usam o último dia) ou a cada N minutos. Os horários seguem o seu fuso horário no momento da criação (o da conta; se não houver, o da equipe; se não houver, UTC).

Uma tarefa pessoal (o padrão em chats diretos) fica visível só para você e roda em seu nome, com seus arquivos e conexões privados. Uma tarefa da equipe (o padrão em salas compartilhadas do Slack) fica visível para todos os membros e roda em nome da equipe, sem os arquivos ou conexões privados de ninguém.

Uma tarefa pessoal roda neste chat, continuando a conversa, ou separadamente a cada vez. Uma execução separada começa do zero e só vê a instrução, a memória da própria tarefa e os três últimos resultados. As tarefas da equipe sempre rodam separadamente. As tarefas criadas na página "Tarefas agendadas" do app web são sempre pessoais e rodam separadamente a cada vez, enviando os resultados para o seu chat na web (ou para o seu chat vinculado do WhatsApp, se você escolher essa opção quando ele estiver conectado).

Quando seu pedido depende de algo que ainda não está pronto, como um build ou uma resposta, a Waka agenda o próprio follow-up e avisa quando vai ser.

## Disponibilidade e pré-requisitos

Disponível no chat na web com login, nos chats vinculados do WhatsApp e do Telegram, no Slack e na página "Tarefas agendadas" do app web. Cada execução conta como um pedido normal. No WhatsApp, um resultado enviado mais de 24 horas depois da sua última mensagem pode ficar esperando até você escrever de novo.

## Como usar

- Criar: "Todo dia útil às 9, resuma as pendências abertas de ontem." A Waka mostra os detalhes e salva depois que você aprovar.
- Listar: "Quais tarefas eu tenho?"
- Alterar: peça para editar, pausar ou retomar a tarefa.
- Cancelar: é definitivo e precisa de aprovação. Para parar por enquanto, pause; os horários perdidos são pulados.
- E-mail: quando o e-mail está configurado na instalação, uma tarefa que entrega no chat web também envia por e-mail o início de cada novo resultado e um aviso quando uma execução falha. Veja [E-mails da Waka](email-notifications.md).
- Exportar o histórico de execuções: na página da tarefa no app web, a aba Execuções tem um botão Exportar CSV que baixa as execuções mostradas ali (as últimas 50).

## Limites

- Tarefas pessoais no Slack exigem uma DM verificada. Membros podem agendar tarefas da equipe em canais internos verificados, DMs em grupo e [canais do Slack Connect](channel-slack.md) habilitados. Por padrão, o membro que criou a tarefa recebe uma prévia por DM. Com pedidos externos e envio automático habilitados, participantes externos podem agendar tarefas da equipe no fuso do workspace e gerenciá-las nesse canal. Voltar à prévia bloqueia essas postagens até que um membro crie uma tarefa ou o envio automático seja reativado. Destinos externos pausados ou não verificados bloqueiam a entrega.
- Até 30 tarefas ativas ou pausadas por membro em cada equipe, ao criar pelo chat.
- Repetição a cada N minutos: no mínimo 10 minutos (30 minutos em implantações Vercel Hobby, que verificam a cada 15 minutos) e no máximo 31 dias.
- Títulos de até 60 caracteres e instruções de até 2.000.
- Um follow-up só é salvo sem aprovação se for pessoal, único, para este chat, com prazo de até 7 dias, sem orçamento personalizado de dados AIsa, e se você tiver menos de 5 tarefas pessoais únicas ativas.
- Uma tarefa pode ter um orçamento pré-aprovado de dados AIsa por execução, definido com sua aprovação no chat ou na página "Tarefas agendadas". Consultas pagas da AIsa dentro desse orçamento rodam automaticamente em cada execução agendada; aumentar ou habilitar o orçamento, ou alterar a instrução, o agendamento, a visibilidade ou retomar a tarefa no chat pede sua aprovação. Voltar uma tarefa da equipe para pessoal também exige informar a instrução completa para você revisar o que rodará em seu nome.
- Uma execução não pode criar tarefas nem fazer outras ações que precisam de aprovação. Ela pode cancelar a própria tarefa pessoal ou adiar uma tarefa única (até 3 vezes dentro de 7 dias após a criação, quando a tarefa não tem orçamento positivo explícito de dados AIsa).
- Só quem criou uma tarefa pessoal pode gerenciá-la. Qualquer membro pode pausar uma tarefa da equipe; as outras alterações precisam de quem a criou ou de um admin.
- Numa tarefa criada no WhatsApp, no Telegram ou no Slack, somente quem a criou pode alterar a instrução (no chat ou na página "Tarefas agendadas"). Você não pode mudar onde ela entrega nem rodá-la agora pelo app web; para mover para outro chat, cancele e crie uma nova. Você ainda pode renomear, mudar o agendamento ou o orçamento de dados AIsa e pausar ou retomar.

## Equívocos comuns

- Uma execução sem nada a relatar pode não mandar mensagem. Silêncio não é falha.
- Uma execução que não conseguiu verificar algo (uma fonte falhou, uma conta expirou) diz quais verificações não fez; ela nunca trata isso como se nada tivesse mudado.
- A Waka não "lembra de checar depois" a menos que tenha agendado um follow-up.
- Responder a um resultado de execução separada continua o seu chat normal, que não viu essa execução.
- Mudar o seu fuso horário não muda o horário das tarefas existentes.
