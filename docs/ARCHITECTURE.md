# Architektur

## Überblick

```
Postfach / Fachsoftware ──► Aufnahme (idempotent) ──► messages, customers, quotes
                                   │
                                   ├─ ausgehend: Angebotserkennung ──► quotes (sicher | zur Prüfung)
                                   └─ eingehend: Antwortanalyse + Zuordnung ──► Stopp, Vorschlag, Handlungsbedarf

Revenue-Zyklus (je Mandant, regelmäßig)
  für jedes offene Angebot:
    Verlauf + Follow-ups + Gedächtnis ──► Kontextprüfung ──► Entwurf | warten | Inhaber fragen | beenden
                                                               │
Freigabe (Inhaber, oder automatisch wenn Tarif+Einstellung) ◄──┘
                                   │
Versand (Outbox): beanspruchen ► Kontext erneut prüfen ► senden ► Ergebnis festhalten
                                   │
Aktivitätsprotokoll (append-only) ◄── jede Entscheidung mit Gründen
```

## Schichten

| Schicht | Aufgabe | Regel |
|---|---|---|
| `src/domain` | Geschäftslogik | Kein I/O, deterministisch, vollständig unit-getestet |
| `src/services` | Abläufe | Läuft immer in `withTenant`-Transaktionen |
| `src/db` | Datenbank | RLS erzwingt Mandantentrennung, Constraints erzwingen Idempotenz |
| `src/integrations` | Außenwelt | Nur Schnittstellen. Implementierungen erst mit echtem Test gegen den Anbieter |

## Datenmodell (PostgreSQL)

- `tenants`, `users` (Rollen owner/admin/staff/viewer)
- `customers` (eindeutig je normalisierter Adresse, `do_not_contact`)
- `messages` (eindeutig je Message-ID, Analyse der Antwort als JSON)
- `quotes` (Erkennung inkl. Begründung, Status, vorgeschlagener Status, letzte Entscheidung)
- `follow_ups` (eindeutig je Angebot+Schritt und je Message-ID; höchstens ein aktiver je Angebot)
- `revenue_settings` (Wartezeiten, Versandfenster, Automatik, Anrede, Absender)
- `attention_items` („Handlungsbedarf“, dedupliziert)
- `audit_events` (append-only, App-Rolle hat nur INSERT/SELECT)
- `memory_records`, `memory_feedback_events` (Gedächtnis)
- `integration_credentials` (verschlüsselt)
- `autonomy_settings` (Stufe je Bereich, Pause mit Grund und Person), `tasks` (Aufgaben, idempotent über `source_key`)

## Customer-First-Schicht

- **Autonomie vor Tarif.** `followUpPermission(state)` leitet aus Stufe und Pause ab, was erlaubt ist (nichts, Hinweis, Entwurf, Senden nach Freigabe, selbstständig). Der Tarif begrenzt zusätzlich. Die alte Einstellung `autoSendEnabled` wird ignoriert. Pause wird im Versand (`outbox.ts`) geprüft, nicht nur in der Oberfläche.
- **Radar, Briefing, Zeitachse, Erfolgskonto sind reine Lesesichten** über die Vorgangstabellen und das Gedächtnis. Sie speichern keine eigenen Zahlen. So kann keine Anzeige von der Wirklichkeit abweichen.
- **Erfolgskonto auf fachlichen Zeitpunkten** (Versand des Angebots, Entwurf, Storno `cancelled_at`, Eingang der Antwort), nicht auf Importzeit. Sonst würde das erste Verbinden eines Postfachs alle Altangebote als „diesen Monat erkannt“ zählen.

## Persistent Business Memory

**Grundsatz:** Das Gedächtnis speichert Wissen, das sonst keine Heimat hat. Geschäftsvorgänge bleiben in ihren Tabellen und werden beim Abruf eingebunden (operatives Gedächtnis = Vorgangstabellen + Protokoll + wenige eigene Schlüssel wie Sperrfristen). So entstehen keine doppelten Wahrheiten.

- **Ebenen:** business, customer, operational, preference, learning.
- **Schlüssel-Richtlinien** (`KEY_POLICIES`): Nur bekannte Schlüssel werden gespeichert. Jeder Schlüssel legt fest: Ebene, personenbezogen ja/nein, Aufbewahrungsfrist, ein- oder mehrwertig, ob Ableitungen bestätigt werden müssen.
- **Verlässlichkeit der Quelle:** Inhaber ausdrücklich 1.0 > Geschäftsdaten 0.9 > Kunde selbst 0.85 > Beobachtung 0.6 > Ableitung 0.4.
- **Speicherlogik** (`reconcile`): ablehnen, neu, verstärken (Duplikat), ersetzen, behalten oder Widerspruch. Widersprüche zu bestätigtem Wissen werden nie still aufgelöst, sondern dem Inhaber vorgelegt; bis dahin liefert der Abruf den Wert nicht als Fakt.
- **Erkenntnisstufen:** fact, observation, correlation, hypothesis, rule. Das System erzeugt selbst nie „rule“; Zusammenhänge nur mit ausreichender Stichprobe und nicht überlappenden 95-%-Intervallen.
- **Agentenrechte** (`AGENT_SCOPES`): Ebenen, Schlüsselpräfixe, personenbezogene Daten ja/nein, Schreibrecht. Geprüft vor jeder Rückgabe; der Abruf meldet, wie viel zurückgehalten wurde.
- **Abruf:** strukturiert nach Subjekt und Schlüssel, Metadatenfilter, zeitliche Gültigkeit, Ranking nach Konfidenz × Bestätigung × Aktualität; deutsche Volltextsuche für Notizen. Aufgabenspezifische Abrufe (z. B. `retrieveForFollowUp`) laden nur, was die Aufgabe braucht.
- **Konsolidierung** (`consolidate`): Ablauf, Löschung nach Aufbewahrungsfrist, Zusammenführen von Duplikaten, Präferenzmuster aus Korrekturen.
- **Kontrolle durch den Inhaber:** auflisten, korrigieren (mit Verlauf), bestätigen, löschen (Inhalt inkl. früherer Fassungen wird entfernt), exportieren, Kunde vollständig löschen.

## Connect & Discover

- **Eine Verbindung = eine Zeile in `connections`** (Art, Konto, nicht geheime Einstellungen, Zugriff `read`, Status). Passwörter nur in `integration_credentials`, verschlüsselt und an Betrieb + Konto gebunden. Widerruf löscht die Zugangsdaten, die Verbindung bleibt als Herkunftsnachweis.
- **Herkunft:** `messages.source_connection_id`, `quotes.source_connection_id`, `customer_identities.connection_id`, `external_records` (externe ID, Inhalts-Hash, zuletzt importierte Werte). Darauf beruhen Änderungserkennung, Konflikte und „importierte Daten löschen“.
- **Sync-Ablauf:** erst Gesendet (Angebote), dann Posteingang (Antworten), stapelweise; Fortschritt je Ordner in `sync_cursors`; jeder Lauf in `sync_runs`. Doppelte Nachrichten verhindert weiterhin die Aufnahme über die Message-ID.
- **Fehler:** `auth` → „Anmeldung erneuern“ sofort; `unreachable` → stilles Wiederholen, Hinweis ab dem 3. Fehlschlag; `permission`/`protocol` → Hinweis. Alle Hinweise landen über `attention_items` im Exception Center und werden nach erfolgreichem Abruf automatisch erledigt.
- **Konflikte beim Import:** Ein Feld wird aus der Quelle nur übernommen, wenn WERKFLOW noch den zuletzt importierten Wert hat. Sonst Konflikt zur Entscheidung.

## Front Desk und Opportunity Intelligence

- **Eingangsspeicher vor Verarbeitung** (`intake_inbox`, eindeutig je Kanal-ID): Erst sichern, dann verstehen. Öffentliche Kanäle schreiben den Eingang in einer eigenen Transaktion fest; die Verarbeitung läuft in einem SAVEPOINT. Scheitert sie, bleibt der Eingang „failed“, erscheint im Exception Center und lässt sich erneut verarbeiten.
- **Auftragskarte** (`intake_cases`): Jede Angabe als `{ value, source, confidence, evidence }`; Quellen: Formularfeld, Kundenaussage, Absender, Kundenakte, Mitarbeiter, Gedächtnis. Mitarbeiter-Korrekturen werden von automatischer Erkennung nie überschrieben.
- **Dubletten:** gleicher Inhalt in 24 h → verknüpfen; gleicher Kunde + gleiches Anliegen + offen in 7 Tagen → anhängen; gleiche Adresse + Leistung bei anderem Absender → nur markieren (Mensch entscheidet).
- **Kanäle:** E-Mail über die bestehende Postfach-Synchronisation (`ingestion.ts` → `maybeIntake`, nur frische, persönliche Mails); Website-Formular und WhatsApp über `src/http/server.ts`; Telefon als Telefonnotiz, echte Telefonie nur als Schnittstelle (`integrations/telephony.ts`).
- **Öffentliche Eingänge ohne Mandant:** `app_resolve_intake_route` (SECURITY DEFINER) löst nur Routing-Schlüssel aktiver Formular-/WhatsApp-Verbindungen auf. Formularschlüssel liegen nur als SHA-256-Hash vor.
- **Antworten** (`intake_replies`) mit eigener Autonomiestufe `intake_level` (Standard „Nur beobachten“), Zusagen-Schutz `findCommitments` und Versand genau einmal wie im Outbox-Muster.
- **Opportunity-Score** (`domain/opportunity/qualify.ts`): 7 feste Faktoren mit Punkten und Begründung; unbekannt = 0 Punkte und „nicht bewertbar“. Keine Erfolgswahrscheinlichkeit. Lernen zählt nur echte Ergebnisse und erzeugt Vorschläge, die erst nach Bestätigung das Profil ändern.

## Entscheidungen

1. **TypeScript + PostgreSQL, kein ORM.** Ein Stack für Backend und späteres Web-Frontend. Row-Level-Security und Constraints sind die zentralen Sicherheitsgarantien und sollen im SQL sichtbar bleiben.
2. **Mandantentrennung per RLS statt nur per Code.** Ein vergessener Filter im Code kann keine fremden Daten liefern. Die App läuft als Rolle ohne `BYPASSRLS`; der Worker holt die Mandantenliste über eine eng begrenzte `SECURITY DEFINER`-Funktion.
3. **Regelbasierte Kernlogik statt Sprachmodell.** Erkennung, Kontextprüfung und Antwortanalyse sind erklärbar, testbar, kostenlos im Betrieb und auf Deutsch zugeschnitten. Ein Sprachmodell kann später als zusätzliche Stufe für unklare Fälle dienen, nie als alleinige Entscheidung über einen Versand.
4. **Outbox-Muster mit deterministischer Message-ID.** Genau-einmal-Versand trotz Abstürzen und paralleler Worker, Abgleich mit dem Gesendet-Ordner.
5. **Doppelte Kontextprüfung** (beim Entwurf und direkt vor dem Versand), weil zwischen Freigabe und Versand Zeit vergeht.
6. **Statusänderungen nur als Vorschlag.** Fehlklassifikationen kosten so nur einen Klick, keinen falsch abgeschlossenen Auftrag.
7. **Uralte Angebote (> 90 Tage) nie automatisch.** Verhindert, dass beim ersten Verbinden des Postfachs Dutzende Altkunden angeschrieben werden.
8. **Vektorsuche bewusst noch nicht.** Geschäftswissen ist strukturiert; Volltextsuche reicht für Notizen. pgvector wird ergänzt, sobald unstrukturierte Inhalte (z. B. Gesprächsnotizen des Customer Agent) das rechtfertigen.

9. **Autonomiestufe „Nur beobachten“ als Standard.** Ein neuer Betrieb sieht zuerst, was WERKFLOW finden würde, bevor irgendetwas entsteht oder gesendet wird.
10. **Erste echte Integration: IMAP lesend**, nicht Gmail. Viele SHK-Betriebe nutzen Hoster-Postfächer (IONOS, Strato, T-Online). IMAP lässt sich lokal gegen einen echten Dovecot testen. Gmail-Lesezugriff braucht eine kostenpflichtige Sicherheitsprüfung durch Google; Microsoft 365 folgt danach über Graph.

11. **Zusammenführen nur durch Menschen.** Harte Kennungen (E-Mail, Kundennummer derselben Quelle) verknüpfen automatisch, alles andere wird vorgeschlagen. Gleicher Name allein erzeugt nicht einmal einen Vorschlag.
12. **PDF lesen ja, OCR noch nicht.** Angebote aus Fachsoftware haben eine Textebene. OCR lohnt erst, wenn Pilotbetriebe nennenswert gescannte Angebote verschicken.

13. **Front Desk regelbasiert, ohne Sprachmodell.** Rückfragen sind feste, geprüfte Bausteine je Leistung; so kann kein Text eine Preis- oder Terminzusage erfinden. Die KI-Gesprächsführung aus AI Front Desk wurde bewusst nicht übernommen, wohl aber WhatsApp-Webhook, Signaturprüfung, Telefonnummern-Normalisierung und die Telefon-Schnittstelle.
14. **Score = Passung und Bearbeitungsreife, nicht Erfolgsaussicht.** Persönliche Merkmale, Wohngegend oder vermutete Zahlungsfähigkeit werden nicht erhoben. Historische Quoten erscheinen nur als Vergangenheit ab 5 entschiedenen Fällen.
15. **Mitarbeiter-HTTP erst mit Anmeldung.** Vorgänge und Dashboard sind Service-Funktionen; über HTTP gibt es sie nur nach Login (siehe 16).
16. **Eigene Anmeldung wie in AI Front Desk, aber ohne RLS-Umgehung.** Übernommen: scrypt-Hashing, Sitzungen in PostgreSQL mit gehashtem Token, CSRF-Token je Sitzung, Versuchslimit in der Datenbank. Anders: AI Front Desk nutzt für Anmeldung eine Verbindung, die RLS umgeht (`withSystem`). WERKFLOW löst den Mandanten aus E-Mail, Sitzung oder Einladung nur über drei SECURITY-DEFINER-Funktionen auf, die genau eine Zeile liefern; alles danach läuft über `withTenant`. Keine offene Registrierung: Betriebe legt der Betreiber an, Personen werden eingeladen. Kein externer Anbieter, damit keine Kundendaten an Dritte gehen und kein weiterer Auftragsverarbeiter nötig ist.
17. **Oberfläche server-gerendert, ohne Framework und ohne JavaScript im Browser.** Jede Ausgabe wird escaped, die Content-Security-Policy verbietet Skripte und Inline-Styles. Formulare funktionieren auf jedem Gerät. Ein Frontend-Framework lohnt erst, wenn Interaktionen es verlangen (z. B. Live-Aktualisierung).

## Nächste Schritte (Vorschlag)

1. Scheduler/Worker für Synchronisation, Revenue-Zyklus, Versand (auch freigegebene Front-Desk-Antworten), Konsolidierung.
2. Hosting in der EU mit HTTPS, Backups, Monitoring.
3. Weitere Seiten: Onboarding (Postfach verbinden, Profil), Angebote, Kunden, Einstellungen.
4. Microsoft 365 (Graph, lesend) gegen einen echten Test-Tenant.
5. Pilotbetriebe und Messung.
