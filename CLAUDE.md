# CLAUDE.md – WERKFLOW

Diese Datei hält Produktvision und technische Regeln fest. Sie gilt für jede Sitzung, die an diesem Repository arbeitet. Bei Konflikten mit spontanen Ideen gewinnt diese Datei, bis sie bewusst geändert wird.

## Produktvision in einem Satz

WERKFLOW ist der digitale Mitarbeiter eines Handwerksbetriebs: Er übernimmt wiederkehrende Büroarbeit, damit der Inhaber sich aufs Handwerk konzentrieren kann. Wir verkaufen zurückgewonnene Zeit und gewonnene Aufträge, keine KI-Funktionen.

## Aktueller Fokus

**WERKFLOW REVENUE – The Autonomous Order Recovery System.** Offene Angebote erkennen, im richtigen Moment und mit vollem Kontext nachfassen, Antworten verstehen, nichts doppelt und nichts Unangemessenes senden.

Dazu **WERKFLOW FRONT DESK** (Anfrageaufnahme über E-Mail, Website-Formular, WhatsApp, Telefonnotiz) und **OPPORTUNITY INTELLIGENCE** (erklärbare Qualifizierung, siehe `docs/FRONT_DESK.md`). Keine Preis- oder Terminzusage an Kunden ohne menschliche Freigabe (`findCommitments`). Der Opportunity-Score enthält nie persönliche Merkmale oder Erfolgswahrscheinlichkeiten.

Darunter liegt **WERKFLOW CORE** mit Mandanten, Rechten, Aktivitätsprotokoll und dem **Persistent Business Memory**, auf dem später alle fünf Agenten aufbauen (Customer, Revenue, Content, Reputation, Intelligence).

Weitere Agenten erst, wenn Revenue bei echten Betrieben nachweislich funktioniert.

## Nicht verhandelbare Regeln

1. **Keine erfundenen Daten.** Keine Fake-Umsätze, Fake-Erfolge, Fake-Referenzen. Unbekannt ist `null`, nicht geschätzt.
2. **Keine vorgetäuschten Integrationen.** Was nicht gebaut ist, steht in `docs/STATUS.md` als „geplant“. Test-Attrappen heißen so und leben nur in `tests/`.
3. **Status ehrlich führen:** geplant → implementiert → getestet → produktionsbereit. Nichts wird „fertig“ genannt, was nicht getestet ist. `docs/STATUS.md` nach jeder Änderung aktualisieren.
4. **Keine Nachricht ohne Kontextprüfung.** Jede ausgehende Mail läuft durch `evaluateFollowUp` – beim Entwurf UND unmittelbar vor dem Versand.
5. **Im Zweifel nicht senden.** Unklar → warten oder dem Inhaber vorlegen. Eine verpasste Nachfrage kostet wenig, eine unangemessene kostet den Kunden.
6. **Jede echte Kundenantwort stoppt die Automatik.** Statusänderungen (gewonnen/verloren) werden vorgeschlagen, nicht eigenmächtig gesetzt. Ausnahme: Widerspruch gegen Kontakt wirkt sofort.
7. **Idempotenz.** Jede externe Aktion hat einen deterministischen Schlüssel (Message-ID, Unique-Constraints). Zweimal ausführen darf nie zweimal wirken.
8. **Nachvollziehbarkeit.** Jede automatische Entscheidung schreibt Gründe (`reason_codes`) und eine deutsche Erklärung ins Aktivitätsprotokoll (`audit_events`, append-only).
9. **Mandantentrennung in der Datenbank**, nicht nur im Code: Row-Level-Security, Zugriff nur über `withTenant`.
10. **Kein Geschlecht raten**, keine Anrede „Herr/Frau“ aus Namen ableiten.
11. **Gedächtnis:** Eine einzelne Korrektur ist keine Regel. Abgeleitetes Wissen ist ein Vorschlag, bis der Inhaber bestätigt. Korrelation wird nie als Ursache dargestellt.
12. **Datenminimierung:** Personenbezogene Erinnerungen haben ein Ablaufdatum (`retention_until`). Löschen entfernt Inhalte wirklich.
13. **Geheimnisse** nur über Umgebungsvariablen, OAuth-Tokens AES-256-GCM-verschlüsselt (`src/security/secrets.ts`). Keine Passwörter im Klartext.
14. **Autonomie:** Neue Betriebe starten in „Nur beobachten“. Keine Automatik wird still aktiviert; Pause wirkt im Versand selbst.
15. **Fremdsysteme:** Standardmäßig nur lesen. Nie ungefragt Daten in externen Systemen ändern. Unsichere Kundenabgleiche nie automatisch zusammenführen.

## Technik

- **Stack:** TypeScript (Node 22, ESM, strict), PostgreSQL 16, `pg`, Vitest. Bewusst ohne ORM: SQL bleibt sichtbar, RLS bleibt kontrollierbar.
- **Struktur:**
  - `src/domain/` reine Geschäftslogik ohne I/O (vollständig unit-getestet)
  - `src/domain/memory/` Gedächtnismodell, Speicherregeln, Agentenrechte, Lernen
  - `src/db/` Pool, `withTenant`, Migrationen (`migrations/*.sql`)
  - `src/services/` Abläufe mit Datenbank: Aufnahme, Revenue-Zyklus, Versand, Gedächtnis
  - `src/integrations/` Schnittstellen zu externen Diensten
  - `src/http/` HTTP: öffentliche Eingänge (`server.ts`) und Mitarbeiter-Oberfläche mit Anmeldung (`staff.ts`, `ui.ts`)
  - `src/cli/` Betreiber-Befehle (Betrieb anlegen, einladen)
  - `tests/unit/` ohne Datenbank, `tests/db/` gegen echte PostgreSQL
- **Befehle:**
  - `npm run typecheck`
  - `npm test` (alle Tests; DB-Tests brauchen `TEST_DATABASE_URL`, Standard: lokaler Socket, Datenbank `werkflow_test`)
  - `npm run db:migrate` (mit `DATABASE_URL`)
  - `npm start` startet den HTTP-Server: Front-Desk-Eingänge (Formular, WhatsApp-Webhook) und die Mitarbeiter-Oberfläche (`/anmelden`, `/heute`, `/chancen`). `PUBLIC_BASE_URL` mit https setzt Secure-Cookies.
  - `npm run account -- create-tenant --name "…" --owner mail@…` legt einen Betrieb an und gibt den Einladungslink des Inhabers aus; `npm run account -- invite --tenant <id> --email … --role staff`
  - `sudo scripts/test-imap-server.sh` startet einen echten Dovecot-IMAP-Server für `tests/db/connect.test.ts` (Port 1143). Ohne ihn schlagen diese Tests fehl, statt still übersprungen zu werden.
- **Datenbank-Tests** bauen das Schema pro Datei neu auf. Sie laufen nicht parallel.

## Arbeitsweise

- Kleine Abschnitte, nach jedem Abschnitt Tests. Neue Geschäftslogik zuerst in `src/domain` mit Unit-Tests, dann Service + DB-Test.
- Architekturentscheidungen in `docs/ARCHITECTURE.md` (Abschnitt „Entscheidungen“) dokumentieren.
- Schwache Ideen offen ansprechen (`docs/PRODUCT_STRATEGY.md`). Funktionen ohne messbaren Kundennutzen nicht bauen.
- Kommunikation mit dem Gründer auf Deutsch.
