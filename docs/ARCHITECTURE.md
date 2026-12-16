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

## Nächste Schritte (Vorschlag)

1. Scheduler/Worker für Synchronisation, Revenue-Zyklus, Versand, Konsolidierung.
2. Web-App mit den 5 Bereichen; Onboarding-Fluss auf Basis von `recommendMailConnection`, `connectImap`, `discover`.
3. Microsoft 365 (Graph, lesend) gegen einen echten Test-Tenant.
2. Scheduler/Worker (Revenue-Zyklus, Versand, Wiederherstellung, Konsolidierung).
3. Web-App: Anmeldung, Onboarding, Overview, Revenue Opportunities, Handlungsbedarf, Memory.
4. Pilotbetriebe und Messung.
