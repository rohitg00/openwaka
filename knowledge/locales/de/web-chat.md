---
id: web-chat
title: Web-Chat
summary: Chatten Sie mit Waka auf der Seite Chat: eine private Unterhaltung pro Team, gestreamte Antworten, anklickbare Freigaben, private Downloads und Verbindungskarten für WhatsApp, Telegram und Slack.
source: 246383223d79
---

## Überblick

Die Seite Chat der Waka-Web-Konsole ist eine private Eins-zu-eins-Unterhaltung zwischen Ihnen und dem Waka Ihres Teams. Sie nutzt dieselben Skills, Dateien und Verbindungen wie WhatsApp, Telegram und Slack. Antworten erscheinen laufend, während Waka sie schreibt, und die Ergebnisse geplanter Aufgaben, die Sie hier erstellt haben, erscheinen in derselben Unterhaltung.

## Verfügbarkeit und Voraussetzungen

- Der Web-Chat braucht keine Einrichtung. Er funktioniert, sobald Sie angemeldet sind, und die Seite Chat ist die Seite, auf der sich die Konsole nach der Anmeldung öffnet.
- Sie haben eine Unterhaltung pro Team. Wenn Sie in der Konsole das Team wechseln, öffnet sich die Unterhaltung dieses Teams.

## Verwendung

- Öffnen Sie Chat und tippen Sie Ihre Anfrage. In einer neuen, leeren Unterhaltung beginnt Waka mit einer kurzen Vorstellung in Ihrer Sprache: was er ist und drei Aufgaben, die er mit den Skills und Verbindungen Ihres Teams sofort erledigen kann. Diese erste Antwort zählt als normale Anfrage. Wenn Ihre erste Nachricht nur ein Gruß oder eine Frage dazu ist, was Waka ist, antwortet er kurz und bietet drei Aufgaben zur Auswahl an.
- Vor Ihrer ersten Nachricht schlägt die Seite über dem Nachrichtenfeld bis zu vier Aufgaben vor. Klicken Sie auf eine, um eine fertige Anfrage in das Nachrichtenfeld zu setzen; Sie können sie bearbeiten, und nichts wird gesendet, bevor Sie senden.
- Freigaben und Fragen erscheinen als Schaltflächen unter der Antwort von Waka. Klicken Sie auf eine, tippen Sie ihre Nummer oder Beschriftung, oder antworten Sie für die aktive Freigabe mit einem kurzen Bestätigungs- oder Abbruchwort in Ihrer Sprache (siehe [Freigaben](approvals.md)). Die Schaltflächen werden gesperrt, sobald Sie gewählt haben oder die Unterhaltung weitergegangen ist. Aufforderungen, sich bei einem verbundenen Dienst anzumelden oder WhatsApp, Telegram oder Slack zu verbinden (für Admins), erscheinen im Chat als Link oder Schaltflächenkarte.
- Um Waka Bilder oder Dateien zu senden, klicken Sie auf die Büroklammer, ziehen Sie sie auf das Nachrichtenfeld oder fügen Sie einen Screenshot ein. Jede Datei wird sofort hochgeladen. Senden Sie, sobald sie bereit sind, mit oder ohne Text. Ihre Bilder und Videos erscheinen in Ihrer Nachricht, andere Dateien als Links, die nur Sie öffnen können.
- Stoppen Sie eine Antwort mit Stopp, solange sie läuft.
- Wird die Antwort unterbrochen, zum Beispiel durch eine abgebrochene Verbindung, zeigt die Seite „Arbeitet noch…“ und prüft bis zu 30 Minuten lang weiter, ob die Antwort da ist. Sie können in der Zwischenzeit eine weitere Nachricht senden.
- Dateien, die Waka sendet, kommen als Download-Link an, den nur Sie öffnen können. Bilder (PNG, JPEG, GIF, WebP) und Videos (MP4, WebM, MOV) erscheinen auch in der Antwort: Klicken Sie auf ein Bild oder auf die Schaltfläche zum Vergrößern bei einem Video, um es größer anzuzeigen. Andere Dateien, auch SVG, bleiben reine Links.
- Über dem Nachrichtenfeld kann jeweils ein Hinweis erscheinen, den Sie ausblenden können. Nach einer Antwort bietet er, wenn Sie keine geplante Aufgabe haben, an, die Arbeit regelmäßig zu wiederholen: Bei Auswahl wird eine Anfrage entworfen, die Sie bearbeiten und senden. Sobald Sie eine geplante Aufgabe haben, zeigt er auf Chat-Apps, die Ihr Team anbietet und die Sie noch nicht verknüpft haben.

## Grenzen

- Eine Nachricht kann bis zu 10 Dateien mit jeweils höchstens 25 MB enthalten. Sprachaufnahmen, die Sie anhängen, werden im Web-Chat nicht transkribiert. Um Waka eine Sprachnachricht zu senden, nutzen Sie WhatsApp, Telegram oder Slack.
- Dateien, die Waka sendet, sind auf jeweils 25 MB begrenzt.
- Stopp bittet Waka, abzubrechen. Eine Antwort, die fast fertig ist, kann trotzdem noch abgeschlossen werden.
- Antworten stellen Markdown dar, auch Tabellen.

## Häufige Irrtümer

- „Mein Web-Chat und WhatsApp teilen sich einen Verlauf.“ Nein. Jede App führt ihre eigene Unterhaltung. Dateien und Gedächtnis gelten übergreifend.
- „Zwei Browser-Tabs ergeben zwei Unterhaltungen.“ Nein. Beide Tabs zeigen dieselbe Unterhaltung, und Nachrichten, die gesendet werden, während Waka arbeitet, warten, bis sie an der Reihe sind.
