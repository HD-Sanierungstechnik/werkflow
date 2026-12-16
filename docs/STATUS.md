# Status – was wirklich da ist

Stand: 16.12.2026. Legende: **Geplant** = nicht gebaut. **Implementiert** = Code vorhanden. **Getestet** = automatisierte Tests decken es ab und sind grün. **Produktionsbereit** = mit echten Betrieben und echter Infrastruktur erprobt.

**Produktionsbereit ist noch nichts.** Es fehlen Betrieb (Hosting mit HTTPS, Backups, Monitoring), ein Zeitplan-Worker für Synchronisation und Versand sowie Erprobung mit echten Betrieben. Anmeldung und eine erste Oberfläche (Heute, Anfragen & Chancen, Auftragskarte, Konto) sind gebaut und getestet.

Tests: 243 grün (138 Unit-Tests, 105 Integrationstests gegen echte PostgreSQL 16; davon 12 zusätzlich gegen einen echten IMAP-Server, Dovecot, und 8 gegen den echten HTTP-Server mit Anmeldung und Oberfläche). Oberfläche zusätzlich in Chromium geprüft (keine CSP-Verstöße, Desktop und Handy).

**Wichtig:** Die Oberfläche zeigt bisher Heute, Anfragen & Chancen, die Auftragskarte und das Konto. Kunden-Zeitachse, Angebote, Gedächtnis und Einstellungen sind getestete Backend-Logik ohne eigene Seite.

## WERKFLOW REVENUE

| Funktion | Status | Wo |
|---|---|---|
| Angebotserkennung in ausgehenden Mails (Anhang, Betreff, Text, Nummer; Abgrenzung zu Rechnung, Mahnung, Auftragsbestätigung, Werbung, Rundmail) | Getestet | `domain/quoteDetection.ts` |
| Unsichere Treffer dem Inhaber vorlegen statt übernehmen | Getestet | `services/ingestion.ts` |
| Idempotente Aufnahme (gleiche Mail nie doppelt) | Getestet | `services/ingestion.ts` |
| Kontextprüfung vor jedem Nachfassen (17 Gründe, u. a. Kunde wartet auf Antwort, Beschwerde, Widerspruch, Unzustellbarkeit, abgelaufen, uralt, max. Schritte) | Getestet | `domain/contextCheck.ts` |
| Versandfenster, Wochenenden, bundesweite Feiertage | Getestet | `domain/calendar.ts` |
| Länderspezifische Feiertage | Geplant | |
| Nachfass-Mails aus geprüften Bausteinen (Sie/Du, Tonalität, 3 Schritte, keine erfundenen Fakten) | Getestet | `domain/composer.ts` |
| KI-gestützte Personalisierung der Texte | Geplant | |
| Schutz vor Doppel-Follow-ups (Logik + Unique-Constraints) | Getestet | DB + `contextCheck.ts` |
| Freigabe, Bearbeitung, Verwerfen durch Inhaber/Mitarbeiter mit Rollenprüfung | Getestet | `services/revenueEngine.ts` |
| Automatischer Versand nur bei Tarif + Einstellung + Schritt | Getestet | `domain/access.ts` |
| Genau-einmal-Versand (Beanspruchen, erneute Kontextprüfung, Gesendet-Ordner-Abgleich, Absturzwiederherstellung, Wiederholungen) | Getestet (mit Test-Attrappe des Postfachs) | `services/outbox.ts` |
| Antwortanalyse (Zusage, Absage, Rückfrage, Preiseinwand, Später, Beschwerde, Widerspruch, Abwesenheit, Unzustellbar) | Getestet (regelbasiert, deutsch) | `domain/replyAnalysis.ts` |
| Zuordnung von Antworten (Header, Angebotsnummer, Absender; mehrdeutig → Inhaber) | Getestet | `domain/replyMatching.ts` |
| Auftragsbestätigung erkannt → Vorschlag „gewonnen“, Nachfassen stoppt | Getestet | `services/ingestion.ts` |
| Handlungsbedarf-Liste für den Inhaber (ohne Duplikate) | Getestet | `attention_items` |
| Monatliches Kontingent je Tarif | Implementiert | `revenueEngine.ts` |
| Gmail-Anbindung (OAuth, Sync, Versand) | Geplant | Schnittstelle: `integrations/mail.ts` |
| Microsoft-365-Anbindung | Geplant | |
| IMAP lesend (IONOS, Telekom, GMX, WEB.DE, eigene Server) | Getestet gegen echten Dovecot; noch nicht gegen die Server der Hoster selbst | `integrations/imap.ts` |
| SMTP-Versand über das eigene Postfach | Geplant | |
| Anbindung Handwerker-/Buchhaltungssoftware (z. B. lexoffice, sevDesk) | Geplant, Machbarkeit zu prüfen | |
| Wartung fällig im Radar (aus vom Inhaber hinterlegtem Wissen, mit Hinweis auf Einwilligung) | Getestet | `services/radar.ts` |
| Reaktivierung alter Kunden, automatische Wartungsanschreiben | Geplant (rechtliche Prüfung nötig, siehe Strategie) | |
| Auswertung „zurückgewonnene Aufträge“ | Getestet als Erfolgskonto (Backend), siehe unten | `services/successLedger.ts` |

## WERKFLOW CORE

| Funktion | Status |
|---|---|
| Mandantentrennung per PostgreSQL Row-Level-Security (lesen, schreiben, fremde IDs, ohne Mandant) | Getestet |
| Rollen owner/admin/staff/viewer mit Rechteprüfung | Getestet |
| Aktivitätsprotokoll, append-only auf DB-Ebene | Getestet |
| Verschlüsselung von Zugangsdaten (AES-256-GCM, Schlüsselrotation, an Mandant gebunden) | Getestet (Tabelle vorhanden, noch von keiner Integration genutzt) |
| Tarife/Entitlements getrennt von Preisen | Implementiert |
| Anmeldung: eigene Konten (scrypt), Sitzungen in PostgreSQL (Token nur als Hash, 14 Tage), CSRF-Token, Versuchslimit je IP und Konto, Einladungslink (72 h, einmalig), Passwort ändern, Konto sperren | Getestet (`services/auth.ts`, `tests/db/auth.test.ts`) |
| Anmeldung ohne RLS-Umgehung: Mandant aus Sitzung/Einladung nur über eng begrenzte SECURITY-DEFINER-Funktionen | Getestet (Migration 005) |
| Betrieb anlegen und Inhaber einladen (Betreiber-Befehl `npm run account`) | Implementiert |
| Passwort vergessen (Reset per Mail), Zwei-Faktor-Anmeldung | Geplant (bis dahin: neuer Einladungslink durch Inhaber oder Betreiber) |
| Onboarding-Assistent | Geplant |
| Web-Oberfläche: Heute, Anfragen & Chancen, Auftragskarte (Bewertung mit Quellen, Freigabe mit Zusage-Bestätigung, Annehmen/Ablehnen, Status, Verlauf), Konto (Passwort, Einladen). Server-gerendert, ohne JavaScript, strenge CSP | Getestet (echter HTTP-Server; im Browser mit Chromium geprüft) |
| Weitere Bereiche der Oberfläche (Angebote, Kunden, Nachrichten, Gedächtnis, Einstellungen, Onboarding) | Geplant (Backend vorhanden) |
| Abrechnung (z. B. Stripe) | Geplant |
| Hosting in der EU, Backups, Monitoring | Geplant |

## Persistent Business Memory

| Funktion | Status |
|---|---|
| Fünf Ebenen (Business, Customer, Operational, Preference, Learning) mit Schlüssel-Richtlinien | Getestet |
| Speicherlogik: ablehnen, neu, verstärken (Duplikate), ersetzen, behalten, Widerspruch → Klärung | Getestet |
| Quellen, Konfidenz, Bestätigt/Abgeleitet, Erkenntnisstufe (Fakt … Zusammenhang) | Getestet |
| Agentenrechte (Need-to-know) vor jedem Abruf | Getestet |
| Gezielter Abruf je Aufgabe (Revenue), Kundenerkennung mit Historie | Getestet |
| Volltextsuche (deutsch) für unstrukturierte Notizen | Getestet |
| Vektorsuche (pgvector) | Geplant, erst wenn unstrukturierte Inhalte das rechtfertigen |
| Korrigieren, Bestätigen, Löschen (Inhalt wirklich entfernt), Export, Kundendaten löschen | Getestet |
| Konsolidierung: Ablauf, Aufbewahrungsfristen, Duplikate zusammenführen, Präferenzmuster | Getestet |
| Präferenzlernen aus wiederholten Korrekturen (Vorschlag → Bestätigung) | Getestet |
| Lernen aus Ergebnissen (Antwortquote je Schritt mit Konfidenzintervall) | Getestet |
| Customer Agent / Content / Reputation / Intelligence als laufende Agenten | Geplant (Rechte und Speicher stehen bereit) |
| Memory-Oberfläche im Dashboard | Geplant (Service-Funktionen dafür vorhanden: `listMemory`, `correctMemory`, `confirmMemory`, `deleteMemory`, `exportMemory`) |
| Zeitgesteuerte Ausführung (Zyklus, Versand, Konsolidierung) | Geplant (Funktionen vorhanden, Scheduler fehlt) |

## Customer-First (Abschnitt 2, siehe `docs/CUSTOMER_REALITY_AUDIT.md` und `docs/ROADMAP.md`)

| Funktion | Status | Wo |
|---|---|---|
| Autonomiestufen (Beobachten, Analysieren, Vorschlagen, Vorbereiten, Senden nach Freigabe, Selbstständig) | Getestet | `domain/autonomy.ts`, `services/autonomy.ts` |
| Neue Betriebe starten in „Nur beobachten“: nichts wird still aktiviert | Getestet | Migration 002 |
| Pause-Schalter: stoppt sofort jeden Versand, auch bereits freigegebene Mails; Mitarbeiter dürfen pausieren, nur Inhaber/Admin fortsetzen | Getestet | `services/outbox.ts` |
| Entscheidungs-Gedächtnis (wer hat wann welche Automatik-Stufe gewählt und warum) | Getestet | `memory_records`, Ebene `decision` |
| Opportunity Radar: Kunde wartet, Ergebnis bestätigen, Entwurf bereit, Nachfassen fällig, Angebot läuft ab, Rückruf vereinbart, Wartung fällig, Aufgabe überfällig; je Punkt Quelle, Zeit, Relevanz, Konfidenz mit Begründung, Empfehlung; Betrag nur als Angebotssumme laut Angebot | Getestet | `services/radar.ts` |
| Morgen-Briefing: Heute entscheiden, diese Woche, Stand, seit gestern erledigt, Lernhinweise, fehlende Datenquellen statt Nullen | Getestet | `services/briefing.ts` |
| Erfolgskonto: gezählt / zugeordnet (zeitlicher Zusammenhang, kein Kausalbeweis, Umsatz nicht Gewinn) / geschätzt (offengelegte, anpassbare Annahmen) | Getestet | `services/successLedger.ts` |
| Kunden-Zeitachse und Beziehungen (Angebote, Nachfassen mit Grund, Antworten, Vereinbarungen, Gedächtnis, Aufgaben) | Getestet | `services/timeline.ts` |
| Aufgaben und Erinnerungen (idempotent je Quelle) | Getestet | `services/tasks.ts` |
| Voice-to-Business, Unified Inbox, Workflow-Builder, Profit Intelligence | Geplant bzw. bewusst zurückgestellt, Begründung in `docs/ROADMAP.md` | |

## Connect & Discover (Abschnitt 3)

| Funktion | Status | Wo |
|---|---|---|
| Einheitlicher Connector-Rahmen: Verbinden mit Test (ohne Erfolg wird nichts gespeichert), Rechteprüfung der Ordner, Erstimport (12 Monate), inkrementeller Abruf, Sync-Protokoll, Fehlerklassen, Wiederholung mit wachsendem Abstand, Reparatur, Widerruf | Getestet | `services/connections.ts`, `integrations/connector.ts` |
| IMAP lesend: Posteingang und Gesendet nur mit `readOnly`, UIDVALIDITY-Wechsel erkannt, Zugangsdaten AES-256-GCM | Getestet gegen echten Dovecot | `integrations/imap.ts` |
| Angebotsdaten aus PDF-Anhängen mit Textebene (Nummer, Netto, Gültigkeit); nur eindeutig beschriftete Werte, kein Brutto→Netto, Fundstelle gespeichert, PDF-Inhalt nicht gespeichert | Getestet | `domain/documentFields.ts`, `integrations/pdfText.ts` |
| Texterkennung (OCR) für gescannte PDFs | Geplant. Heute: als „Dokument ohne Text“ markiert, Felder bleiben leer | |
| CSV/Excel-Export (Kunden, Angebote) als Quelle: Erkennung neu / geändert / fehlt im Export, Konflikt statt Überschreiben lokaler Änderungen | Getestet | `services/fileImport.ts`, `domain/csv.ts` |
| Kundenabgleich über Quellen: automatisch nur bei gleicher E-Mail oder Kundennummer; sonst Vorschlag mit Begründung; Zusammenführen nur durch Inhaber/Admin | Getestet | `domain/entityResolution.ts`, `services/customerMatching.ts` |
| Exception Center (Verbindung, Dubletten, unvollständige Dokumente, Importfehler, Konflikte) mit Handlungsempfehlung | Getestet (Backend) | `services/discovery.ts` |
| Entdeckungsbericht nach dem Verbinden (importiert / abgeleitet / Hypothese / bestätigt), vermutete Leistungen als Gedächtnis-Vorschlag | Getestet | `services/discovery.ts` |
| Empfehlung des Anbindungswegs je Mailadresse, Hoster-Voreinstellungen | Getestet (Servernamen aus Sekundärquelle, Strato bewusst ohne Voreinstellung) | `domain/integrationAdvice.ts` |
| Zeitgesteuerte Synchronisation | Geplant (Funktion vorhanden, Scheduler fehlt) | |
| Onboarding in 15 Minuten | Nicht messbar, solange es keine Oberfläche gibt | |
| Microsoft 365, Lexware Office, Gmail | Geplant | |

**Bekannte Grenze:** Der Abruf läuft innerhalb einer Datenbanktransaktion. Für die ersten Betriebe unkritisch, für große Postfächer wird der Abruf in Stapel-Transaktionen aufgeteilt.

## Front Desk (Abschnitt 4, siehe `docs/FRONT_DESK.md`)

| Funktion | Status | Wo |
|---|---|---|
| Eingangsspeicher: jede Anfrage zuerst roh gesichert, idempotent je Kanal-ID; Fehler sichtbar im Exception Center, erneute Verarbeitung | Getestet | `services/frontDesk.ts`, `intake_inbox` |
| E-Mail-Anfragen aus dem verbundenen Postfach (nur frisch, persönlich; keine Rundmails, keine Altmails aus dem Erstimport, keine laufende Korrespondenz) | Getestet | `services/ingestion.ts` |
| Website-Formular: HTTP-Endpunkt mit Prüfung, Einwilligung, Honeypot, erlaubten Websites, Begrenzung je IP, Fotos (≤ 5, ≤ 8 MB) | Getestet gegen echten HTTP-Server | `http/server.ts`, `services/channels.ts` |
| Einbettungscode für die Website des Betriebs | Beispiel in `docs/FRONT_DESK.md`; fertiges Widget geplant | |
| WhatsApp: Webhook mit Signaturprüfung, Nachricht wird Vorgang, erneute Zustellung ohne Dublette | Getestet (Nutzlasten im Meta-Format); nicht gegen Metas Live-System | `integrations/whatsapp.ts` |
| WhatsApp-Antworten im 24-h-Fenster | Implementiert, gegen Test-Attrappe der Graph-API getestet; Vorlagen außerhalb des Fensters geplant | |
| Telefon: Telefonnotiz durch Mitarbeiter | Getestet | `recordPhoneNote` |
| Telefonie (Anrufe, Mailbox, Transkription) | Geplant. Nur Schnittstelle, Voraussetzungen in `docs/FRONT_DESK.md` | `integrations/telephony.ts` |
| Anfrageverständnis: Name, Kontakt, Adresse, Leistung (11 SHK-Kategorien), Problem, Dringlichkeit, Zeitraum, Heizung/Gerät, Größe, Ort im Gebäude, Fotos/Dokumente – je Angabe Quelle, Konfidenz, Fundstelle | Getestet (regelbasiert, deutsch) | `domain/intake/understand.ts` |
| Fehlende Angaben je Leistung, Rückfragen (max. 3, Sie/Du, Bekanntes nur als Zusammenfassung, max. 2 Runden, dann Mensch) | Getestet | `domain/intake/questions.ts` |
| Sicherheitshinweis bei Gasgeruch/Wasseraustritt | Getestet (Text fachlich vor Einsatz durch einen SHK-Meister prüfen lassen) | |
| Keine Preis-/Terminzusage ohne Freigabe (Erkennung von Beträgen, Daten, Uhrzeiten, Zusagen; bewusste Zusage wird protokolliert) | Getestet | `findCommitments` |
| Auftragskarte mit Kunde, Kundenakte, offenen Angeboten, früheren Vorgängen, Gedächtnis (jeweils mit Herkunft) | Getestet | `intake_cases` |
| Priorisierung: Notfall, dringend, normal, unverbindlich, bestehender Kunde – mit Begründung | Getestet | |
| Keine doppelten Vorgänge (gleicher Inhalt, Nachtrag, erneute Zustellung); mögliche Doppelanfrage nur markiert | Getestet | `domain/intake/case.ts` |
| Übergabe an Zuständige je Leistung, Benachrichtigung ab Schwelle, Notfälle an alle Inhaber | Getestet | `setRouting`, `notifications` |
| Benachrichtigung außerhalb von WERKFLOW (SMS, Push, Mail) | Schnittstelle `Notifier` getestet; kein Anbieter angebunden | |
| Antworten an Kunden je eigener Autonomiestufe (Standard „Nur beobachten“), Pause wirkt, Versand genau einmal | Getestet | `dispatchIntakeReplies` |
| Fotos mit Aufbewahrungsfrist (365 Tage), Löschen entfernt Inhalt | Getestet (Frist), Löschlauf implementiert | `purgeExpiredIntakeFiles` |
| Mitarbeiter-Oberfläche über HTTP (mit Anmeldung) | Getestet | `src/http/staff.ts` |
| Telefonnotiz, Zuweisung, Angaben korrigieren in der Oberfläche | Geplant (Service-Funktionen getestet) | |
| Versand freigegebener Antworten nach Zeitplan | Geplant (Versandlauf `dispatchIntakeReplies` getestet, Worker fehlt) | |

## Opportunity Intelligence

| Funktion | Status | Wo |
|---|---|---|
| Kriterien: Leistung passt, Einsatzort im Gebiet, Beschreibung ausreichend, Zeitrahmen, Besichtigung nötig, fehlende Angaben | Getestet | `domain/opportunity/qualify.ts` |
| Transparenter Score (7 Faktoren, jeder Punkt begründet, „nicht bewertbar“ statt geschätzt, keine persönlichen Merkmale) | Getestet | |
| Erkennung: interessant, fehlende Angaben, unklar, mögliche Dublette, außerhalb des Spektrums, zuerst Rückfrage | Getestet | |
| Nächster Schritt: Rückfrage, Besichtigung, Prüfung, Angebot, Absage (nur wenn freigegeben, Versand nur nach Freigabe) | Getestet | |
| Ergebnisse: angenommen/abgelehnt (Inhaber), Angebot versendet/gewonnen/verloren aus den Angebotsdaten, eindeutige Zuordnung, sonst Hinweis | Getestet | `services/opportunity.ts` |
| Lernen: Zahlen je Leistung als Beobachtung, Vorschläge ab 5 Fällen, wirksam erst nach Bestätigung | Getestet | |
| Erfolgswahrscheinlichkeiten | Bewusst nicht gebaut | |
| Dashboard-Daten: Notfälle, Entscheidungen, Top-Chancen mit Begründung, wartet auf Kunden, Freigaben, Vorschläge, fehlerhafte Eingänge, Profil-Lücken; Radar/Briefing zeigen Anfragen | Getestet (Backend) | `getOpportunityDashboard`, `radar.ts` |
| Dashboard als Web-Oberfläche (`/chancen`, `/heute`) | Getestet | `src/http/staff.ts` |
