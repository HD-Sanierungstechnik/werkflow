# Status – was wirklich da ist

Stand: 15.12.2026. Legende: **Geplant** = nicht gebaut. **Implementiert** = Code vorhanden. **Getestet** = automatisierte Tests decken es ab und sind grün. **Produktionsbereit** = mit echten Betrieben und echter Infrastruktur erprobt.

**Produktionsbereit ist noch nichts.** Es fehlen echte Postfach-Anbindung, Oberfläche, Anmeldung und Betrieb (Hosting, Backups, Monitoring). Die Geschäftslogik darunter ist gebaut und getestet.

Tests: 151 grün (90 Unit-Tests, 61 Integrationstests gegen echte PostgreSQL 16).

**Wichtig:** Alles in „Customer-First“ ist Backend-Logik mit Tests. Es gibt noch keine Oberfläche, die ein Inhaber öffnen kann.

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
| IMAP/SMTP (IONOS, Strato, T-Online …) | Geplant | |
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
| Anmeldung (Login, Passwort-Reset, 2FA) | Geplant (externer Anbieter empfohlen) |
| Onboarding-Assistent | Geplant |
| Web-Oberfläche mit 5 Bereichen (Heute · Angebote · Kunden · Nachrichten · Einstellungen), siehe `docs/ROADMAP.md` | Geplant (Backend für Heute, Radar, Kunden-Zeitachse, Erfolgskonto vorhanden) |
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

| Funktion | Status |
|---|---|
| Einheitliche Connector-Schnittstelle (Verbinden, Test, Rechteprüfung, Erstimport, inkrementeller Sync, Fehler, Wiederholung, Sync-Protokoll, Widerruf) | Geplant, nächster PR |
| IMAP-Postfach lesend (IONOS, Strato, T-Online …), getestet gegen echten Dovecot-Server | Geplant, nächster PR |
| CSV-Import Kunden und Angebote als Rückfallebene | Geplant, nächster PR |
| Kundenabgleich über Quellen mit Konfidenz, unsichere Treffer nie automatisch zusammenführen | Geplant, nächster PR |
| Exception Center | Geplant |
| Microsoft 365, Gmail, Lexware Office | Geplant (Gmail braucht Google-Sicherheitsprüfung für eingeschränkte Scopes) |
