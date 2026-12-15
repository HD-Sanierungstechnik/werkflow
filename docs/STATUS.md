# Status – was wirklich da ist

Stand: 15.12.2026. Legende: **Geplant** = nicht gebaut. **Implementiert** = Code vorhanden. **Getestet** = automatisierte Tests decken es ab und sind grün. **Produktionsbereit** = mit echten Betrieben und echter Infrastruktur erprobt.

**Produktionsbereit ist noch nichts.** Es fehlen echte Postfach-Anbindung, Oberfläche, Anmeldung und Betrieb (Hosting, Backups, Monitoring). Die Geschäftslogik darunter ist gebaut und getestet.

Tests: 135 grün (90 Unit-Tests, 45 Integrationstests gegen echte PostgreSQL 16).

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
| Reaktivierung alter Kunden, Wartungserinnerungen | Geplant (rechtliche Prüfung nötig, siehe Strategie) | |
| Auswertung „zurückgewonnene Aufträge“ im Dashboard | Geplant (Datengrundlage vorhanden: Follow-ups, Antworten, Statuswechsel) | |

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
| Dashboard (Overview, Revenue Opportunities, Customers, Communications, Automations, AI Agents, Analytics, Memory, Settings) | Geplant |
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
