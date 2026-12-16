# Customer Reality Audit

Perspektive: Inhaber eines SHK-Betriebs mit acht Mitarbeitern. Montag, 6:45 Uhr, erster Kaffee, danach Baustelle. Ich habe zehn Minuten fürs Büro.

Stand der Bewertung: Code aus PR #1 (Revenue-Kern + Gedächtnis), 15.12.2026. Kennzeichnung: **[belegt]** = aus dem Code oder überprüfbarer Quelle, **[Hypothese]** = muss mit echten Betrieben geprüft werden.

## Das ehrliche Urteil

**Heute würde ich WERKFLOW nicht kaufen, weil ich es nicht benutzen kann.** Es gibt keine Oberfläche, keine Anmeldung und keine Verbindung zu meinem Postfach [belegt]. Die Logik darunter ist gut, aber für mich unsichtbar.

**Was mich überzeugen würde:** Ich verbinde mein Postfach, und am nächsten Morgen sehe ich eine Liste: „Diese 7 Angebote warten auf Antwort, für 4 liegt eine Nachfass-Mail bereit, Frau Schulz wartet seit 3 Tagen auf *deine* Antwort.“ Ein Klick auf „Freigeben“, fertig. Das spart mir die Suche im Postfach und holt Aufträge zurück, die ich sonst vergessen hätte.

## Bewertung der bestehenden Funktionen

| Funktion | Problem | Häufigkeit | Nutzen für mich | Zuverlässigkeit | Muss ich mich umstellen? | Urteil |
|---|---|---|---|---|---|---|
| Offene Angebote erkennen | Angebote geraten in Vergessenheit | Wöchentlich, mehrfach [Hypothese] | Hoch, wenn die Liste stimmt | Gut bei sauberen Angeboten (PDF + Betreff), unsicher bei „Scan_001.pdf“ [belegt] | Nein | **Kern** |
| Nachfass-Entwurf | Nachfassen ist unangenehm und kostet Zeit | Wöchentlich [Hypothese] | Mittel bis hoch | Texte sind korrekt, aber noch generisch [belegt] | Nein | **Kern** |
| „Kunde wartet auf deine Antwort“ | Ich übersehe Rückfragen im vollen Postfach | Täglich [Hypothese] | **Sehr hoch, und für mich überraschend** | Gut [belegt] | Nein | **Kern, nach vorne stellen** |
| Kein Versand bei Beschwerde, Widerspruch, Antwort | Peinliche Automatik-Mails | Selten, aber teuer | Vertrauensbasis | Gut [belegt] | Nein | **Kern** |
| Genau-einmal-Versand | Doppelte Mails wirken unprofessionell | Selten | Unsichtbar, aber nötig | Gut [belegt] | Nein | Kern (unsichtbar) |
| Antwort erkennen und Status vorschlagen | Ich pflege keinen Status | Täglich | Mittel | Regelbasiert, deutsch, solide bei klaren Sätzen [belegt] | Nein | Kern |
| Gedächtnis (Präferenzen, Vereinbarungen) | „Kunde ist bis 20.03. im Urlaub“ geht verloren | Wöchentlich [Hypothese] | Mittel, wächst mit der Zeit | Gut [belegt] | Etwas: Ich muss es WERKFLOW sagen können | Kern, aber Eingabe muss mühelos sein (Sprache, ein Satz) |
| Lernen aus Korrekturen | Texte passen nicht zu meinem Ton | Anfangs häufig | Mittel | Gut, vorsichtig [belegt] | Nein | Kern |
| Statistik je Nachfass-Schritt | – | – | Für mich erst nach Monaten interessant | Ehrlich gekennzeichnet [belegt] | – | Später sichtbar machen |
| Agenten als Begriff | – | – | Keiner. Mich interessieren Ergebnisse | – | – | **Aus der Oberfläche entfernen** |

## Kaufentscheidende Lücken (nach Gewicht)

1. **Postfach-Anbindung.** Ohne sie existiert das Produkt für den Kunden nicht. Wichtig sind Microsoft 365 und IMAP (IONOS, Strato, T-Online). Gmail erst nach Googles Sicherheitsprüfung.
2. **Morgen-Ansicht, mobil.** Der Inhaber steht morgens auf der Baustelle oder im Transporter. Die erste Ansicht muss am Handy in 60 Sekunden zu erledigen sein.
3. **Freigeben in einem Tap**, mit Bearbeiten als Ausnahme.
4. **Sichtbarer Nutzen (Erfolgskonto).** Ohne ihn kündigt der Kunde nach drei Monaten, weil er nicht mehr weiß, wofür er zahlt.
5. **Schutz beim Start.** Beim ersten Verbinden darf nichts rausgehen. Das ist bereits gebaut: Angebote über 90 Tage werden nie automatisch angeschrieben, und Automatik ist standardmäßig aus.
6. **Pause-Schalter.** „Alles anhalten“ muss es geben, zum Beispiel im Urlaub oder bei Ärger. Er fehlte und wird jetzt gebaut.

## Unnötige Komplexität (gestrichen oder versteckt)

- **Fünf Agenten in der Navigation:** Gestrichen. Der Kunde sieht Bereiche wie „Heute“, „Angebote“, „Kunden“, „Nachrichten“ und „Einstellungen“. Agenten bleiben eine interne Architektur.
- **Neun Dashboard-Bereiche aus dem ersten Briefing:** zu viele für den Start. Für Pilotkunden reichen fünf.
- **Analytics als eigener Bereich:** Für die Pilotphase zu früh, weil Auswertungen ohne Datenmenge nichts aussagen. Die Zahlen laufen ins Erfolgskonto.
- **Workflow Builder in natürlicher Sprache:** Siehe Roadmap. Die zwei, drei Automatisierungen, die ein SHK-Betrieb braucht, sind als Einstellungen schneller verstanden als ein Baukasten.

## Was mich zum Kündigen bringen würde

1. Eine einzige peinliche Mail an einen Kunden, der sich gerade beschwert hat.
2. Eine Liste voller falscher Treffer, zum Beispiel Rechnungen, die als Angebote erkannt werden.
3. Ich sehe nicht, was WERKFLOW für mich getan hat.
4. Einrichtung dauert länger als 15 Minuten.
5. Preis über 150 € ohne erkennbaren Auftrag, der dadurch zustande kam. [Hypothese]

Gegen die Punkte 1 und 2 ist der Kern gebaut und getestet. Gegen Punkt 3 hilft das Erfolgskonto, das in diesem Abschnitt entsteht. Für Punkt 4 braucht es das Onboarding, das noch fehlt.
