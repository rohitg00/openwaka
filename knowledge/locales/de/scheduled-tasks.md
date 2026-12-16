---
id: scheduled-tasks
title: Geplante Aufgaben und Nachfassen
summary: Bitten Sie Waka, etwas später oder nach einem wiederkehrenden Zeitplan zu erledigen. Die Ergebnisse kommen in den Chat zurück, in dem Sie gefragt haben.
source: d966492e69ab
---

## Überblick

Eine geplante Aufgabe weist Waka an, später eine gespeicherte Anweisung auszuführen, etwa eine Erinnerung, einen Wochenbericht oder eine regelmäßige Prüfung. Das Ergebnis geht an den Chat, in dem die Aufgabe erstellt wurde: Ihren Web-, WhatsApp- oder Telegram-Chat oder den Slack-Thread bzw. die Slack-Direktnachricht.

Zeitpläne sind einmalig, wöchentlich (an gewählten Tagen oder jeden Tag), monatlich (Tag 1 bis 31; kürzere Monate nutzen ihren letzten Tag) oder alle N Minuten. Uhrzeiten richten sich nach Ihrer Zeitzone bei der Erstellung (Konto, sonst Team, sonst UTC).

Eine persönliche Aufgabe (der Standard in Direktchats) ist nur für Sie sichtbar und läuft in Ihrem Namen, mit Ihren privaten Dateien und Verbindungen. Eine Team-Aufgabe (der Standard in gemeinsamen Slack-Räumen) ist für alle Mitglieder sichtbar und läuft als Team, ohne die privaten Dateien oder Verbindungen einer Person.

Eine persönliche Aufgabe läuft entweder in diesem Chat und setzt die Unterhaltung fort oder jedes Mal getrennt. Ein getrennter Lauf beginnt ohne bisherigen Verlauf und sieht nur seine Anweisung, sein eigenes Aufgaben-Gedächtnis und seine letzten drei Ergebnisse. Team-Aufgaben laufen immer getrennt. Aufgaben, die auf der Seite Geplante Aufgaben der Web-App erstellt werden, sind immer persönlich und laufen jedes Mal getrennt. Sie werden an Ihren Web-Chat zugestellt (oder an Ihren verknüpften WhatsApp-Chat, sofern dieser verbunden ist und Sie ihn auswählen).

Hängt Ihre Anfrage von etwas ab, das noch nicht fertig ist, etwa einem Build oder einer Antwort, plant Waka selbst ein Nachfassen und sagt Ihnen, wann.

## Verfügbarkeit und Voraussetzungen

Verfügbar im angemeldeten Web-Chat, in verknüpften WhatsApp- und Telegram-Chats, in Slack und auf der Seite Geplante Aufgaben der Web-App. Jeder Lauf zählt als normale Anfrage. In WhatsApp kann ein Ergebnis, das mehr als 24 Stunden nach Ihrer letzten Nachricht gesendet wird, warten, bis Sie wieder schreiben.

## Verwendung

- Erstellen: „Fasse jeden Werktag um 9 Uhr die gestern offenen Tickets zusammen.“ Waka zeigt die Details und speichert, nachdem Sie freigegeben haben.
- Auflisten: „Welche Aufgaben habe ich?“
- Ändern: Bitten Sie darum, sie zu bearbeiten, zu pausieren oder fortzusetzen.
- Abbrechen: endgültig, nach Freigabe. Um vorerst zu stoppen, pausieren Sie. Verpasste Termine werden übersprungen.
- E-Mail: Wenn E-Mail auf der Installation eingerichtet ist, schickt Ihnen eine Aufgabe, die in den Web-Chat liefert, zusätzlich den Anfang jedes neuen Ergebnisses und einen Hinweis, wenn ein Lauf fehlschlägt. Siehe [E-Mails von Waka](email-notifications.md).
- Verlauf exportieren: Auf der Seite einer Aufgabe in der Web-App lädt die Schaltfläche „CSV exportieren“ im Tab Läufe die dort gezeigten Läufe herunter (die letzten 50).

## Grenzen

- Persönliche Slack-Aufgaben erfordern eine verifizierte Direktnachricht. Mitglieder können Team-Aufgaben in verifizierten internen Kanälen, Gruppen-Direktnachrichten und aktivierten [Slack-Connect-Kanälen](channel-slack.md) planen. Beiträge gehen standardmäßig zur Prüfung an das Mitglied, das die Aufgabe angelegt hat, in die Direktnachricht. Sind externe Anfragen und automatische Beiträge aktiviert, können externe Teilnehmer Team-Aufgaben in der Zeitzone des Workspaces planen und in diesem Kanal verwalten. Die Umstellung auf Vorschau blockiert diese Beiträge, bis ein Mitglied eine Aufgabe anlegt oder das automatische Posten wieder aufgenommen wird. Pausierte oder nicht verifizierte externe Ziele blockieren die Zustellung.
- Beim Erstellen aus dem Chat sind bis zu 30 aktive oder pausierte Aufgaben pro Mitglied in einem Team möglich.
- Wiederholung alle N Minuten: mindestens 10 Minuten (30 Minuten bei Vercel-Hobby-Bereitstellungen, die alle 15 Minuten abfragen), höchstens 31 Tage.
- Titel bis zu 60 Zeichen, Anweisungen bis zu 2.000.
- Ein Nachfassen wird nur dann ohne Freigabe gespeichert, wenn es persönlich und einmalig ist, für diesen Chat gilt, innerhalb von 7 Tagen fällig ist, kein eigenes AIsa-Datenbudget hat und Sie weniger als 5 aktive einmalige persönliche Aufgaben haben.
- Eine Aufgabe kann ein vorab freigegebenes AIsa-Datenbudget pro Lauf haben, das mit Ihrer Freigabe im Chat oder auf der Seite Geplante Aufgaben festgelegt wird. Kostenpflichtige AIsa-Abfragen innerhalb dieses Budgets laufen bei jedem geplanten Lauf automatisch. Das Erhöhen oder Aktivieren des Budgets, das Ändern der Anweisung, des Zeitplans oder der Sichtbarkeit einer Aufgabe oder das Fortsetzen im Chat erfordert Ihre Freigabe. Wird eine Team-Aufgabe wieder auf persönlich gestellt, müssen Sie außerdem die vollständige Anweisung angeben, damit Sie prüfen können, was in Ihrem Namen läuft.
- Ein Lauf kann keine Aufgaben erstellen und keine anderen Aktionen ausführen, die eine Freigabe brauchen. Er kann seine eigene persönliche Aufgabe abbrechen oder eine einmalige Aufgabe nach hinten verschieben (bis zu 3 Mal innerhalb von 7 Tagen nach der Erstellung, wenn die Aufgabe kein ausdrückliches positives AIsa-Datenbudget hat).
- Nur die Person, die sie erstellt hat, verwaltet eine persönliche Aufgabe. Jedes Mitglied kann eine Team-Aufgabe pausieren. Andere Änderungen brauchen die Person, die sie erstellt hat, oder einen Admin.
- Bei einer Aufgabe, die in WhatsApp, Telegram oder Slack erstellt wurde, kann nur die erstellende Person die Anweisung ändern (im Chat oder auf der Seite Geplante Aufgaben). Sie können in der Web-App weder ändern, wohin sie zugestellt wird, noch sie sofort ausführen. Um sie in einen anderen Chat zu verlegen, brechen Sie sie ab und erstellen eine neue. Sie können sie weiterhin umbenennen, ihren Zeitplan oder ihr AIsa-Datenbudget ändern und sie pausieren oder fortsetzen.

## Häufige Irrtümer

- Ein Lauf, der nichts zu berichten hat, sendet möglicherweise keine Nachricht. Schweigen ist kein Fehler.
- Ein Lauf, der etwas nicht prüfen konnte (eine Quelle ist ausgefallen, ein Konto ist abgelaufen), sagt, welche Prüfungen er nicht durchführen konnte. Er meldet das nie als „nichts geändert“.
- Waka denkt nicht von selbst daran, „später nachzusehen“, es sei denn, er hat ein Nachfassen geplant.
- Eine Antwort auf ein getrennt ausgeführtes Ergebnis setzt Ihren normalen Chat fort, der diesen Lauf nicht gesehen hat.
- Wenn Sie Ihre Zeitzone ändern, werden bestehende Aufgaben nicht verschoben.
