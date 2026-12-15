# WERKFLOW

Der digitale Mitarbeiter für Handwerksbetriebe. Erstes Modul: **WERKFLOW REVENUE**, das offene Angebote erkennt, im richtigen Moment mit vollem Kontext nachfasst und Antworten versteht. Darunter liegt **WERKFLOW CORE** mit Mandantentrennung, Rechten, Aktivitätsprotokoll und dem **Persistent Business Memory**.

- Was gebaut, getestet und geplant ist: [docs/STATUS.md](docs/STATUS.md)
- Architektur und Entscheidungen: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Produktstrategie und Risiken: [docs/PRODUCT_STRATEGY.md](docs/PRODUCT_STRATEGY.md)
- Regeln für die Entwicklung: [CLAUDE.md](CLAUDE.md)

## Entwickeln

```bash
npm install
npm run typecheck
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/werkflow_test npm test
```

Die Datenbank-Tests brauchen PostgreSQL 16 und einen Nutzer, der Rollen anlegen darf (die Migration erzeugt die Rolle `werkflow_app`).
