# Produktstruktur und Roadmap

**[belegt]** = überprüfbar. **[Hypothese]** = muss in Interviews bestätigt werden. Alle Bewertungen auf einer Skala von 1 bis 5 sind Einschätzungen und keine Messwerte.

## 1. Zehn Probleme eines SHK-Betriebs (8 Mitarbeiter)

| # | Problem | Häufigkeit | Schaden | Automatisierbar | Umsetzbar | Zahlungsbereitschaft | Wettbewerb | Summe |
|---|---|---|---|---|---|---|---|---|
| 1 | Angebote ohne Nachfassen gehen verloren | 4 | 5 | 4 | 5 | 4 | 2 | **24** |
| 2 | Kundenanfragen bleiben liegen oder werden spät beantwortet | 5 | 4 | 3 | 4 | 4 | 3 | **23** |
| 3 | Wiederkehrende Wartungen (Heizung, Therme) werden nicht aktiv angeboten | 3 | 4 | 4 | 4 | 4 | 2 | **21** |
| 4 | Termin-Koordination mit Kunden (Hin und Her) | 5 | 3 | 3 | 3 | 3 | 4 | 21 |
| 5 | Fehlende Infos bei Anfragen (Fotos, Gerätetyp, Adresse) | 4 | 3 | 4 | 4 | 3 | 2 | 20 |
| 6 | Bewertungen werden nicht eingeholt | 4 | 2 | 5 | 5 | 2 | 3 | 21 |
| 7 | Angebotserstellung dauert lange | 4 | 4 | 2 | 2 | 4 | 5 | 21 |
| 8 | Rechnungen, Mahnungen, Zahlungseingang | 4 | 4 | 3 | 3 | 3 | 5 | 22 |
| 9 | Einsatzplanung der Monteure | 5 | 3 | 2 | 2 | 4 | 5 | 21 |
| 10 | Wissen steckt im Kopf des Inhabers | 3 | 3 | 2 | 3 | 2 | 1 | 14 |

**Schluss:** Die Probleme 7 bis 9 sind real, werden aber schon von Handwerkersoftware (Kalkulation, Rechnung, Plantafel) besetzt. Dort konkurrieren wir nicht, sondern binden die Software an. **Unsere Nische ist die Lücke zwischen Postfach und Fachsoftware:** Kommunikation, Nachfassen, Erinnern. Das sind die Probleme 1, 2, 3, 5 und 6.

## 2. Einstiegsbranche: SHK

| Kriterium | SHK | Elektro | Dach |
|---|---|---|---|
| Angebotsvolumen und -wert | hoch (Bad, Heizung) | mittel | hoch, aber wetterabhängig |
| Wiederkehrende Leistungen | **Wartungsverträge für Heizung und Therme** | E-Check (gewerblich) | Dachinspektion (selten) |
| Notfall- und Anfragedruck | hoch | mittel | saisonal |
| Aktuelle Marktdynamik | Heizungswechsel, Förderanträge erzeugen Beratungs- und Angebotsflut [Hypothese, Markt prüfen] | PV/Wallbox | Sanierung |
| Erreichbarkeit | Innungen, Großhandel, Herstellerpartnerprogramme [Hypothese] | ähnlich | kleiner Markt |

**Entscheidung: SHK.** Hier überschneiden sich die drei stärksten Probleme (Angebote, Anfragen, Wartung) am deutlichsten. Branchenprofile werden als Daten modelliert (Leistungen, Wartungsintervalle, Textbausteine) und nicht als eigener Code. Elektro folgt dann über ein zweites Profil.

## 3. Produktarchitektur aus Kundensicht

**Navigation (5 Bereiche):** Heute · Angebote · Kunden · Nachrichten · Einstellungen (darin auch „Was WERKFLOW weiß“ und „Automatik“).

**Kernprodukt Pilot (v1):**
- Postfach verbinden (M365, IMAP) und sichere Testphase: nur beobachten, nichts senden
- Heute-Ansicht: Morgen-Briefing (gebaut als Backend)
- Opportunity Radar: Handlungsbedarf mit Quelle, Konfidenz und Empfehlung (gebaut als Backend)
- Angebote nachfassen mit Freigabe (gebaut)
- „Kunde wartet auf Antwort“ (gebaut)
- Erfolgskonto (gebaut als Backend)
- Autonomiestufen und Pause-Schalter (gebaut)
- Gedächtnis einsehen, korrigieren und löschen (Backend gebaut)

**v2, nach Pilotdaten:**
- Wartungsradar SHK mit Kundenliste aus Import oder Fachsoftware und Einwilligungsprüfung
- Bewertungsanfrage nach erledigtem Auftrag
- Anbindung von Fachsoftware (Lexware Office u. a.)
- Sprache als Eingabe: „Erinnere mich morgen an Müller“ als schmaler Befehlssatz, Ausführung immer über dieselben Rechte und Freigaben
- Anfragen-Assistent: fehlende Infos erkennen, Rückfrage-Entwurf

**Später:**
- Unified Inbox über weitere Kanäle (Website-Formular zuerst, WhatsApp Business nur über die offizielle API mit ihren Vorlagen- und 24-Stunden-Regeln)
- Dokumentenintelligenz (PDF-Extraktion von Angebotssummen), nur lesend
- Profit Intelligence, sobald Fachsoftware-Daten verfügbar sind

**Nicht entwickeln:**
- Freier Workflow-Builder in natürlicher Sprache für v1. Ersatz: Natürliche Sprache stellt die vorhandenen, geprüften Regeln ein (z. B. Wartetage, Automatik je Schritt). Ein freier Baukasten erzeugt Supportaufwand und Fehlversand-Risiko ohne belegten Bedarf.
- Erstellen oder Ändern rechtlich oder steuerlich relevanter Dokumente (Rechnungen, Verträge).
- Content- und Videoproduktion vor dem Nachweis der Kernbindung.
- Telefonie-Agent, bevor Sprache als Befehlseingabe funktioniert.

## 4. Wirtschaftlichkeit (Hypothesen)

- **Kosten pro aktivem Betrieb (Kern):** Datenbank, Mail-Synchronisation und Versand über das Kundenpostfach. Kein Sprachmodell im Kernpfad. Das hält die Kosten niedrig und ist ein bewusster Vorteil.
- **Kostentreiber später:** KI-Zusammenfassungen und -Antwortvorschläge (pro Nachricht), Sprache (pro Minute), Dokumentenextraktion (pro Seite). Diese Funktionen nur in höheren Tarifen oder mit Kontingent.
- **Akquise:** Teuer im Handwerk (wenig Zeit, wenig Online-Kauf). Hebel sind Innungen, Großhändler, Empfehlungen und ein persönliches Einrichtungsgespräch (Einrichtungsgebühr).
- **Kundenbindung:** Das Erfolgskonto und das wachsende Gedächtnis.

## 5. Interviewleitfaden (30 Minuten, SHK-Inhaber)

Ziel: Annahmen prüfen und nicht WERKFLOW verkaufen. Keine Suggestivfragen. Nach echten letzten Fällen fragen, nicht nach Meinungen.

1. **Betrieb:** Wie viele Mitarbeiter? Wer macht das Büro? Welche Software nutzen Sie für Angebote und Rechnungen? Welches Mailprogramm und welcher Anbieter (IONOS, Strato, Microsoft, Google)?
2. **Angebote:** Wie viele Angebote schreiben Sie im Monat? Wie viele davon werden zu Aufträgen? Erzählen Sie vom letzten Angebot, auf das niemand reagiert hat: Was haben Sie getan?
3. **Nachfassen:** Fassen Sie nach? Wer, wann, wie (Telefon, Mail)? Was hält Sie davon ab?
4. **Anfragen:** Wie kommen Anfragen rein? Wann ist zuletzt eine Anfrage liegen geblieben? Was ist passiert?
5. **Wartung:** Haben Sie Wartungskunden? Wie erinnern Sie sich und die Kunden? Liegt die Liste irgendwo?
6. **Zeit:** Wie viele Stunden pro Woche gehen ins Büro? Welche Aufgabe nervt am meisten?
7. **Vertrauen:** Würden Sie eine Software Mails in Ihrem Namen schicken lassen? Unter welchen Bedingungen? Was dürfte auf keinen Fall passieren?
8. **Zahlung:** Was zahlen Sie heute für Software im Monat? Was wäre ein Auftrag mehr pro Quartal wert? (Nicht fragen: „Würden Sie 149 € zahlen?“)
9. **Abschluss:** Darf ich Ihnen in vier Wochen eine erste Version zeigen? Würden Sie Ihr Postfach für eine Testphase verbinden, in der nur beobachtet wird?

**Zu prüfende Annahmen:** (A1) Mehr als 30 % der Angebote bleiben ohne Reaktion. (A2) Nachfassen findet unregelmäßig statt. (A3) Liegengebliebene Kundenrückfragen kommen mindestens wöchentlich vor. (A4) Inhaber verbinden ihr Postfach, wenn anfangs nur beobachtet wird. (A5) Die Mehrheit nutzt IMAP-Anbieter statt Microsoft 365 oder Google. (A6) Zahlungsbereitschaft liegt bei mindestens 100 € pro Monat, wenn ein Auftrag pro Quartal zurückgewonnen wird.

## 6. Connect & Discover (eingeordnet in v1, kein eigener Strang)

Ziel: ein Betrieb verbindet sein Postfach in unter 15 Minuten und sieht danach im Radar, was WERKFLOW gefunden hat, ohne dass irgendetwas gesendet wird.

**Reihenfolge der Anbindungen** (nach Verbreitung bei SHK, Testbarkeit und Hürden):
1. IMAP lesend (Hoster-Postfächer). Echt testbar gegen Dovecot. Zugangsdaten verschlüsselt, nur lesend.
2. CSV/Excel-Import für Kunden und Angebote als Rückfallebene für jede Fachsoftware.
3. Microsoft 365 über Graph (OAuth, Lesen). Erfordert eine App-Registrierung, wird erst als „unterstützt“ geführt, wenn gegen einen echten Tenant getestet.
4. Lexware Office über die öffentliche API (Angebote, Kontakte), Rechte nur lesend.
5. Gmail zuletzt: Lesezugriff ist ein eingeschränkter Scope mit Sicherheitsprüfung durch Google.

**Grundsätze:** standardmäßig nur lesen; Schreibrechte getrennt freigeben; WERKFLOW überschreibt nie Daten in Fremdsystemen; Kunden aus mehreren Quellen werden nur bei eindeutigem Abgleich (gleiche E-Mail oder Kundennummer) zusammengeführt, alles darunter wird dem Inhaber vorgelegt; jeder Fehler landet als verständlicher Punkt im Exception Center mit Lösungsweg.

**Phasen:** Connector-Rahmen und Datenmodell → IMAP → Kundenabgleich → Dokumente (Angebots-PDF: Nummer, Summe, Gültigkeit; fehlende Werte bleiben leer) → inkrementeller Sync mit Konflikten → Exception Center → Anbindung an Radar und Gedächtnis → Onboarding-Test mit den 8 Abnahmetests.

**Stand:** Connector-Rahmen, IMAP lesend, PDF-Angebotsdaten, CSV-Import, Kundenabgleich, Exception Center und Widerruf sind gebaut und mit den 8 Abnahmetests gegen echte PostgreSQL und echten Dovecot getestet. Offen: Scheduler, Oberfläche (damit das 15-Minuten-Ziel messbar wird), OCR, Microsoft 365, Lexware Office, Gmail.
