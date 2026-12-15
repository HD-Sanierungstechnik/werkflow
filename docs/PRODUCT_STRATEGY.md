# Produktstrategie – offene Worte

Dieses Dokument hält fest, wo das Briefing stark ist, wo es Risiken hat und was daraus folgt. Annahmen sind als solche gekennzeichnet.

## 1. Warum Revenue zuerst richtig ist

Ein Angebot, auf das niemand mehr reagiert, ist der teuerste stille Verlust im Handwerksbüro: Die Arbeit (Aufmaß, Kalkulation) ist schon bezahlt, nur das Nachfassen fehlt. Ein einziger zurückgewonnener Auftrag (im Handwerk typischerweise vierstellig) deckt die Jahresgebühr. Das ist ein Nutzen, den man messen kann, ohne Zahlen zu erfinden: *Antwort nach WERKFLOW-Nachfassung, danach Status „gewonnen“.*

## 2. Wo ich widerspreche

**Fünf Agenten sind zu viel auf einmal.** Breite verwässert die Qualität. Die Reihenfolge sollte nach Nutzen pro Aufwand gehen:

1. **Revenue** (jetzt): höchster messbarer Nutzen.
2. **Reputation** als Nächstes: nutzt dieselbe Mail-Infrastruktur und denselben Auslöser („Auftrag erledigt“), billig im Betrieb, hoher Wert für lokale Sichtbarkeit.
3. **Customer** (Anfragen erfassen, fehlende Infos erfragen): großer Hebel, aber deutlich höhere Anforderungen an Sprachverständnis und Haftung.
4. **Intelligence**: entsteht fast nebenbei aus den Daten der ersten drei.
5. **Content (Videoschnitt) zuletzt.** Hohe Rechenkosten pro Kunde, starker Wettbewerb durch Standardwerkzeuge, schwer messbarer Umsatzeffekt. Ich würde ihn erst bauen, wenn die anderen Agenten Kunden binden.

**Angebotserkennung aus Mails ist der schwächste Punkt der Pipeline.** Sie ist heuristisch (bei uns transparent und mit Prüfschleife), und Beträge stehen meist nur im PDF. Verlässlicher ist die direkte Anbindung an die Software, in der Angebote entstehen. Lexware Office (früher lexoffice) hat eine öffentliche API mit Angeboten; ähnliche Schnittstellen gibt es bei anderen Handwerker- und Buchhaltungsprogrammen. Empfehlung: E-Mail für die Kommunikation, Fachsoftware für die Angebotsdaten. Welche Programme die Zielkunden tatsächlich nutzen, sollte vor dem Bau der Integration in Kundengesprächen geklärt werden.

**OAuth allein reicht nicht.** Viele kleine Betriebe haben Postfächer bei IONOS, Strato oder T-Online, die nur IMAP/SMTP anbieten. Wir brauchen deshalb auch IMAP mit verschlüsselt gespeicherten Zugangsdaten (die Verschlüsselung ist schon gebaut). Für Gmail gilt zusätzlich: Lesender Zugriff auf Mails ist bei Google ein „restricted scope“ und verlangt eine Verifizierung samt externer Sicherheitsprüfung. Das kostet Zeit und Geld und sollte früh eingeplant werden. Microsoft 365 ist für den Start wahrscheinlich der einfachere OAuth-Weg (Annahme, zu prüfen).

## 3. Recht und Vertrauen (Prüfung durch Fachanwalt nötig)

- Nachfassen zu einem Angebot, das der Kunde selbst angefragt hat, ist Teil eines laufenden Geschäftskontakts. Wir halten es trotzdem zurückhaltend: höchstens drei Schritte, Versandzeiten, sofortiger Stopp bei Antwort oder Widerspruch.
- **Reaktivierung alter Kunden und Wartungserinnerungen sind Werbung** (UWG § 7). Dafür braucht es eine Einwilligung oder die engen Voraussetzungen der Bestandskundenausnahme, inklusive Widerspruchshinweis in jeder Mail. Deshalb ist diese Funktion bewusst noch nicht gebaut.
- DSGVO: Auftragsverarbeitungsvertrag mit jedem Betrieb, Hosting in der EU, und wenn später ein Sprachmodell Mails liest, ein Vertrag mit dessen Anbieter samt EU-Datenverarbeitung.

## 4. Preise (Hypothesen)

Die Preise aus dem Briefing (79 / 149 / 299 €) sind plausibel, aber ungeprüft. Meine Einschätzung:

- **149 € (Professional) sollte das Hauptprodukt sein.** Erst mit automatischem erstem Nachfassen spart der Inhaber wirklich Zeit.
- **Starter** dient als Einstieg mit Freigabe jeder Mail, also eher als Testphase denn als Dauerprodukt.
- **Einrichtungsgebühr ja**, verbunden mit einem echten Einrichtungstermin. Sie senkt die Abwanderung, und die ersten Wochen entscheiden über den Erfolg.
- Laufende Kosten pro Betrieb sind im Revenue-Modul gering (kein Sprachmodell im Kernpfad, Mailversand über das eigene Postfach des Kunden). Das ist ein bewusster Vorteil der regelbasierten Kernlogik.
- Validierung: 5 bis 10 Pilotbetriebe, gemessen wird die Zahl der Angebote mit Antwort nach Nachfassen gegenüber vorher.

## 5. Was WERKFLOW schwer ersetzbar macht

Nicht die Funktionen, sondern das **Gedächtnis**: bestätigte Präferenzen des Inhabers, Kundenvereinbarungen und eigene Erfahrungswerte (welcher Zeitpunkt bei *diesem* Betrieb funktioniert). Das wächst mit jeder Woche Nutzung und lässt sich nicht einfach mitnehmen. Deshalb ist es von Anfang an sauber, nachvollziehbar und löschbar gebaut.
