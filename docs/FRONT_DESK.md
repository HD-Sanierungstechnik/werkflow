# WERKFLOW Front Desk und Opportunity Intelligence

Der Front Desk nimmt jede Kundenanfrage auf, versteht sie, legt eine Auftragskarte an, übergibt sie an die richtige Person und bereitet die nächste sinnvolle Antwort vor. Opportunity Intelligence bewertet jede Anfrage nach festen, einsehbaren Kriterien und schlägt den nächsten Schritt vor.

Status je Funktion: `docs/STATUS.md`.

## Ablauf einer Anfrage

1. **Sichern.** Jede Einsendung landet zuerst roh im Eingangsspeicher (`intake_inbox`), eindeutig je Kanal-ID. Dieselbe Mail, dieselbe WhatsApp-Nachricht oder dasselbe Formular kann beliebig oft ankommen und zählt einmal.
2. **Kunde erkennen.** Über E-Mail-Adresse (inkl. weiterer Adressen eines Kunden) oder Telefonnummer, nur bei eindeutigem Treffer. Neue Kunden werden nur mit den Angaben angelegt, die sie selbst gemacht haben.
3. **Verstehen.** Leistung, Problem, Dringlichkeit, Adresse, Zeitraum, Gerät, Größe, Fotos. Jede Angabe mit Quelle, Konfidenz und Fundstelle.
4. **Einbinden.** Kundenakte, offene Angebote, frühere Vorgänge und das Gedächtnis (Agent „customer“, Need-to-know) werden mit Herkunft an die Karte gehängt.
5. **Dubletten.** Gleicher Inhalt in 24 h → nur verknüpfen. Gleicher Kunde, gleiches Anliegen, Vorgang offen → anhängen. Gleiche Adresse und Leistung von anderem Absender → als „mögliche Doppelanfrage“ markieren, nicht zusammenführen.
6. **Bewerten.** Opportunity-Score, Erkennungsmerkmale, nächster Schritt (siehe unten).
7. **Übergeben.** Zuständigkeit je Leistung (`setRouting`), sonst Inhaber. Benachrichtigung ab der hinterlegten Schwelle (Standard: dringend), Notfälle zusätzlich an alle Inhaber.
8. **Antwort vorbereiten** je Autonomiestufe „Anfragen“ (Standard: Nur beobachten = keine Texte an Kunden): Sicherheitshinweis bei Gas/Wasser, sonst Rückfrage zu fehlenden Angaben, sonst Eingangsbestätigung.
9. **Protokollieren.** Jede automatische Entscheidung mit Begründungscodes und deutscher Erklärung im Aktivitätsprotokoll.

Scheitert ein Schritt, bleibt der Eingang gesichert und erscheint im Exception Center („Anfrage nicht verarbeitet (gesichert)“). `retryFailedIntake` verarbeitet erneut.

## Kanäle

### E-Mail
Läuft über die bestehende Postfach-Synchronisation (IMAP). Zum Vorgang wird nur, was eine frische (≤ 14 Tage), persönliche Mail von außen ist und nach einer Anfrage aussieht. Rundmails, Altmails aus dem Erstimport und Antworten in laufender Korrespondenz bleiben normale Nachrichten. Fotos (≤ 10 MB) werden mit Aufbewahrungsfrist übernommen. Antworten des Kunden auf eine Rückfrage werden über die Message-ID dem Vorgang zugeordnet.

### Website-Formular
Einrichten: `createWebForm(db, tenantId, userId, 'Website', { allowedOrigins: ['https://www.ihr-betrieb.de'], requireConsent: true })` liefert einen öffentlichen Schlüssel. Endpunkt: `POST /v1/intake/forms/<schlüssel>` (`npm start`).

Felder: `name`, `email`, `phone` (mindestens eines von beiden), `street`, `postal_code`, `city`, `service` (eine der Kategorien, z. B. `bathroom_renovation`), `timeframe`, `message` (Pflicht), `consent` (Pflicht, wenn eingestellt), `submission_id` (empfohlen, verhindert Doppelungen bei Doppelklick), `files` (JSON: `[{ filename, mimeType, dataBase64 }]`, max. 5 Dateien, je 8 MB, JPEG/PNG/HEIC/WebP/PDF). Das versteckte Feld `website` muss leer bleiben (Schutz gegen Bots).

Antwort: `202 { status: "received", reference: "FD-2026-0001", message }`, bei fehlerhaften Angaben `400` mit deutscher Liste der Fehler.

Einbettung (einfachste Form, ohne Fotos):

```html
<form id="wf-anfrage">
  <input name="name" placeholder="Name">
  <input name="email" type="email" placeholder="E-Mail">
  <input name="phone" placeholder="Telefon">
  <input name="street" placeholder="Straße, Hausnummer">
  <input name="postal_code" placeholder="PLZ"> <input name="city" placeholder="Ort">
  <textarea name="message" required placeholder="Worum geht es?"></textarea>
  <input name="website" style="display:none" tabindex="-1" autocomplete="off">
  <label><input type="checkbox" name="consent" required> Ich stimme der Verarbeitung meiner Angaben zur Bearbeitung meiner Anfrage zu.</label>
  <button>Anfrage senden</button>
  <p id="wf-antwort" role="status"></p>
</form>
<script>
  const f = document.getElementById('wf-anfrage');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(f));
    data.consent = f.consent.checked; data.submission_id = crypto.randomUUID();
    const r = await fetch('https://<werkflow-host>/v1/intake/forms/<schlüssel>', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const j = await r.json();
    document.getElementById('wf-antwort').textContent = r.ok ? j.message : (j.details || [j.error]).join(' ');
  });
</script>
```

### WhatsApp (Meta WhatsApp Business Platform, Cloud API)
Technische Voraussetzungen:
- Meta-Business-Konto, WhatsApp-Business-Nummer, Meta-App mit Produkt „WhatsApp“.
- Dauerhaftes Zugangstoken (System User) mit `whatsapp_business_messaging`.
- Webhook-URL `https://<werkflow-host>/v1/webhooks/whatsapp`, Feld `messages` abonniert.
- Umgebungsvariablen: `WHATSAPP_APP_SECRET` (Signaturprüfung, ohne ihn wird jeder Webhook abgewiesen), `WHATSAPP_VERIFY_TOKEN`, optional `WHATSAPP_GRAPH_VERSION`.
- Verbinden: `connectWhatsApp(...)` prüft Nummer und Token bei Meta; ohne Erfolg wird nichts gespeichert. Token AES-256-GCM-verschlüsselt (`WERKFLOW_ENCRYPTION_KEYS`).
- Freie Antworten nur innerhalb von 24 h nach der letzten Kundennachricht. Danach braucht es genehmigte Vorlagen (noch nicht gebaut); WERKFLOW antwortet dann per E-Mail oder legt „bitte anrufen“ vor.
- Bilder, Sprachnachrichten und Dokumente aus WhatsApp werden als Hinweis übernommen („bitte in WhatsApp ansehen“); das Herunterladen der Medien ist geplant.

### Telefon
Heute: **Telefonnotiz** (`recordPhoneNote`). Wer den Anruf annimmt, notiert Name, Nummer, Adresse und Anliegen; daraus entsteht derselbe Vorgang mit Quelle „Mitarbeiter“.

Für echte Telefonie (Anrufe, Mailbox, verpasste Anrufe) fehlt bewusst ein Adapter. Voraussetzungen:
- Telefonanbieter mit Webhooks für Anruf-/Mailbox-Ereignisse (z. B. sipgate, Placetel, Twilio, Vonage) und Signaturprüfung.
- Zuordnung angerufene Nummer → Betrieb (Verbindung mit `routing_key`).
- Transkription mit Auftragsverarbeitungsvertrag und Verarbeitung in der EU.
- Hinweis an Anrufende bei Aufzeichnung/Transkription.
- Ein Adapter implementiert `PhoneIntakeProvider` (`src/integrations/telephony.ts`) und liefert `PhoneIntakeEvent`s an `receiveInquiryDurable`.

### Benachrichtigungen
In WERKFLOW immer (`notifications`). Nach außen (SMS, Push, Mail) über die Schnittstelle `Notifier`; ein Anbieter ist noch nicht angebunden. Fehlschläge erscheinen im Exception Center.

## Rückfragen

- Nur was für die erkannte Leistung wirklich gebraucht wird (z. B. Badsanierung: Größe, Fotos, Zeitraum; Gasgeruch: nur Telefon und Adresse).
- Höchstens drei Fragen, das Bekannte steht als kurze Zusammenfassung davor, damit nichts doppelt gefragt wird.
- Sie/Du aus dem Gedächtnis (Kunde) bzw. den Einstellungen. Anrede nur mit dem Namen, wie angegeben; kein „Herr/Frau“.
- Höchstens zwei Rückfragen je Vorgang, danach Hinweis „bitte persönlich klären“.
- Keine Preise, keine Termine. Jeder Text läuft durch `findCommitments`. Enthält ein von Mitarbeitern bearbeiteter Text eine Zusage, muss sie ausdrücklich bestätigt werden und wird protokolliert.

## Opportunity-Score

Der Score misst **Passung zum Betrieb und Bearbeitungsreife**, nicht die Erfolgsaussicht.

| Faktor | Punkte | Grundlage |
|---|---|---|
| Leistung passt zum Betrieb | 30 | Hinterlegtes Leistungsspektrum |
| Einsatzort im Tätigkeitsgebiet | 20 | Hinterlegte PLZ-Bereiche |
| Anliegen ausreichend beschrieben | 15 / 7 / 0 | Umfang, Fotos, erkannte Leistung |
| Kontakt und Adresse vollständig | 5 + 5 | Angaben der Anfrage |
| Realistischer Zeitrahmen erkennbar | 10 / 3 / 0 | Genannter Zeitraum oder akuter Bedarf |
| Fotos oder Unterlagen | 5 | Anhänge |
| Bestehende Kundenbeziehung (belegt) | 10 | Angenommene Angebote in Ihren Daten |

Nicht hinterlegt = „nicht bewertbar“ (0 Punkte, ausgewiesen). Nie im Score: Name, Herkunft, Wohngegend, vermutete Zahlungsfähigkeit oder andere persönliche Merkmale.

Nächster Schritt: Notfall/Dublette/außerhalb → **Zur Prüfung vorlegen**; fehlende Kernangaben → **Rückfrage**; Badsanierung, Heizungstausch, Wärmepumpe → **Besichtigung vorbereiten**; Störungen → Einsatz planen (Prüfung); sonst **Angebot vorbereiten**. **Freundlich absagen** nur, wenn im Profil erlaubt, und immer nur nach Freigabe.

Lernen: Ergebnisse (angenommen, abgelehnt, Angebot versendet, gewonnen, verloren) werden gezählt. Ab 5 gleichgerichteten Fällen entsteht ein Vorschlag (z. B. „Wärmepumpen künftig als nicht angeboten führen?“). Das Profil – und damit die Bewertung – ändert sich erst nach Bestätigung durch den Inhaber.

## Einrichtung in Kürze

```ts
await setBusinessProfile(db, tenantId, ownerId, { offeredCategories: ['heating_failure', 'heating_maintenance', 'bathroom_renovation'], servicePostalPrefixes: ['80', '81', '85521'], declineDraftsAllowed: false });
await setRouting(db, tenantId, ownerId, '*', ownerId, 'urgent');
await setRouting(db, tenantId, ownerId, 'bathroom_renovation', planerId, 'normal');
await setIntakeLevel(db, tenantId, ownerId, 'prepare', 'Rückfragen als Entwürfe');
```

Regelmäßig (Scheduler noch geplant): `dispatchIntakeReplies`, `syncQuoteOutcomes`, `learnFromOutcomes`, `purgeExpiredIntakeFiles`, `retryFailedIntake`.

## Oberfläche für Mitarbeiter

Nach der Anmeldung (`/anmelden`) zeigt **Heute** Notfälle, offene Entscheidungen und wartende Entwürfe. **Anfragen & Chancen** (`/chancen`) ordnet alle offenen Vorgänge: Sofort, Ihre Entscheidung, Antworten zur Freigabe, Beste Chancen, Wartet auf den Kunden. Die **Auftragskarte** (`/anfragen/<id>`) zeigt Anliegen, Angaben mit Quelle, jeden Bewertungspunkt mit Begründung, den nächsten Schritt und den Verlauf. Dort werden Entwürfe bearbeitet und freigegeben (eine Preis- oder Terminangabe braucht ein ausdrückliches Häkchen) und Anfragen angenommen oder abgelehnt (nur Inhaber und Verwaltung). Freigegebene Antworten gehen beim nächsten Versandlauf raus und werden davor noch einmal geprüft.
