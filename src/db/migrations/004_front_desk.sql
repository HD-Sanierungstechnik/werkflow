-- WERKFLOW FRONT DESK: Anfrageaufnahme über alle tatsächlich angebundenen Kanäle.
-- Grundsätze: Nichts geht verloren (Eingangsspeicher vor jeder Verarbeitung), nichts doppelt
-- (Idempotenz je Kanal-ID, Zusammenführung offener Vorgänge), jede Angabe mit Quelle.

-- Weitere Eingangskanäle als Verbindungen (Status, Fehler, Exception Center wie bei IMAP).
ALTER TABLE connections DROP CONSTRAINT connections_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_kind_check CHECK (kind IN ('imap', 'csv', 'web_form', 'whatsapp'));
-- Öffentlicher Schlüssel eines Website-Formulars bzw. WhatsApp-Phone-Number-ID: nur als Hash / Routing-Schlüssel.
ALTER TABLE connections ADD COLUMN routing_key text;
CREATE UNIQUE INDEX connections_routing_idx ON connections (kind, routing_key) WHERE routing_key IS NOT NULL AND status <> 'revoked';

ALTER TABLE messages DROP CONSTRAINT messages_channel_check;
ALTER TABLE messages ADD CONSTRAINT messages_channel_check CHECK (channel IN ('email', 'web_form', 'whatsapp', 'phone_note'));

-- Telefonnummer normalisiert (E.164) für Wiedererkennung über Kanäle.
ALTER TABLE customers ADD COLUMN phone_e164 text;
CREATE INDEX customers_phone_idx ON customers (tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL;

ALTER TABLE autonomy_settings ADD COLUMN intake_level text NOT NULL DEFAULT 'observe'
  CHECK (intake_level IN ('observe', 'analyze', 'suggest', 'prepare', 'execute_after_approval', 'autonomous'));

-- Eingangsspeicher: Jede Anfrage wird zuerst roh gesichert, dann verarbeitet.
-- Scheitert die Verarbeitung, bleibt der Eintrag „failed“ sichtbar und kann erneut verarbeitet werden.
CREATE TABLE intake_inbox (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id  uuid REFERENCES connections(id) ON DELETE SET NULL,
  channel        text NOT NULL CHECK (channel IN ('email', 'web_form', 'whatsapp', 'phone_note')),
  external_id    text NOT NULL,
  payload        jsonb NOT NULL,
  received_at    timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'failed', 'rejected')),
  attempts       int NOT NULL DEFAULT 0,
  error          text,
  case_id        uuid,
  processed_at   timestamptz,
  UNIQUE (tenant_id, channel, external_id)
);

CREATE TABLE intake_counters (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  year       int NOT NULL,
  last       int NOT NULL
);

-- Auftragskarte: ein Vorgang je Kundenanliegen.
CREATE TABLE intake_cases (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reference           text NOT NULL,
  customer_id         uuid REFERENCES customers(id) ON DELETE SET NULL,
  channel             text NOT NULL,
  status              text NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'waiting_for_customer', 'ready', 'in_progress', 'converted', 'closed', 'spam')),
  intake_type         text NOT NULL CHECK (intake_type IN ('emergency', 'urgent', 'normal', 'non_binding', 'existing_customer')),
  priority            text NOT NULL CHECK (priority IN ('emergency', 'urgent', 'normal', 'non_binding')),
  priority_reasons    text[] NOT NULL DEFAULT '{}',
  existing_customer   boolean NOT NULL DEFAULT false,
  category            text NOT NULL,
  title               text NOT NULL,
  -- Jedes Feld: { value, source: { kind, ref, channel }, confidence, evidence }
  fields              jsonb NOT NULL DEFAULT '{}',
  missing             text[] NOT NULL DEFAULT '{}',
  -- Verknüpfte Betriebsinformationen (offene Angebote, frühere Vorgänge, Gedächtnis) mit Herkunft.
  context             jsonb NOT NULL DEFAULT '{}',
  assigned_to         uuid REFERENCES users(id),
  assignment_reason   text,
  content_fingerprint text NOT NULL,
  first_received_at   timestamptz NOT NULL,
  last_activity_at    timestamptz NOT NULL,
  closed_at           timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, reference)
);
CREATE INDEX intake_cases_open_idx ON intake_cases (tenant_id, status, priority) WHERE status NOT IN ('converted', 'closed', 'spam');
CREATE INDEX intake_cases_customer_idx ON intake_cases (tenant_id, customer_id);

CREATE TABLE intake_case_messages (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id     uuid NOT NULL REFERENCES intake_cases(id) ON DELETE CASCADE,
  message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  PRIMARY KEY (case_id, message_id)
);

-- Fotos und Dokumente der Anfrage (Inhalt mit Aufbewahrungsfrist).
CREATE TABLE intake_files (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id          uuid NOT NULL REFERENCES intake_cases(id) ON DELETE CASCADE,
  message_id       uuid REFERENCES messages(id) ON DELETE SET NULL,
  filename         text NOT NULL,
  mime_type        text NOT NULL,
  size_bytes       int NOT NULL,
  content          bytea,
  retention_until  timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Antworten an den Kunden (Rückfragen, Eingangsbestätigung, Sicherheitshinweis). Versand nur je Autonomiestufe.
CREATE TABLE intake_replies (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id              uuid NOT NULL REFERENCES intake_cases(id) ON DELETE CASCADE,
  kind                 text NOT NULL CHECK (kind IN ('clarification', 'acknowledgement', 'safety', 'decline')),
  channel              text NOT NULL CHECK (channel IN ('email', 'whatsapp', 'manual')),
  to_address           text,
  subject              text NOT NULL,
  body_text            text NOT NULL,
  original_body_text   text NOT NULL,
  questions            text[] NOT NULL DEFAULT '{}',
  status               text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sending', 'sent', 'cancelled', 'failed')),
  auto_approved        boolean NOT NULL DEFAULT false,
  approved_by          uuid REFERENCES users(id),
  approved_at          timestamptz,
  outbound_message_id  text NOT NULL,
  sent_at              timestamptz,
  cancel_reason        text,
  attempts             int NOT NULL DEFAULT 0,
  last_error           text,
  created_at           timestamptz NOT NULL,
  UNIQUE (tenant_id, outbound_message_id)
);
-- Höchstens ein offener Entwurf je Vorgang und Art.
CREATE UNIQUE INDEX intake_replies_one_open_idx ON intake_replies (case_id, kind) WHERE status IN ('draft', 'approved', 'sending');

-- Zuständigkeit je Leistungsbereich.
CREATE TABLE intake_routing (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  category             text NOT NULL, -- Kategorie oder '*'
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notify_min_priority  text NOT NULL DEFAULT 'urgent' CHECK (notify_min_priority IN ('emergency', 'urgent', 'normal', 'non_binding')),
  UNIQUE (tenant_id, category)
);

-- Benachrichtigungen an Mitarbeitende (in WERKFLOW; Zustellung per Mail/SMS über `Notifier`, siehe Doku).
CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_id     uuid REFERENCES intake_cases(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  priority    text NOT NULL CHECK (priority IN ('emergency', 'urgent', 'normal', 'non_binding')),
  text        text NOT NULL,
  dedupe_key  text NOT NULL,
  created_at  timestamptz NOT NULL,
  read_at     timestamptz,
  delivered_via text[] NOT NULL DEFAULT '{}',
  UNIQUE (tenant_id, dedupe_key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['intake_inbox', 'intake_counters', 'intake_cases', 'intake_case_messages', 'intake_files',
                           'intake_replies', 'intake_routing', 'notifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON intake_inbox, intake_counters, intake_cases, intake_case_messages, intake_files,
  intake_replies, intake_routing, notifications TO werkflow_app;

-- Öffentliche Eingänge (Formular, WhatsApp) kennen den Mandanten nicht. Diese eng begrenzte Funktion
-- löst NUR einen Routing-Schlüssel einer aktiven Verbindung auf und gibt Mandant + Verbindung zurück.
CREATE FUNCTION app_resolve_intake_route(p_kind text, p_routing_key text)
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.tenant_id, c.id FROM connections c
   WHERE c.kind = p_kind AND c.routing_key = p_routing_key AND c.status <> 'revoked'
     AND p_kind IN ('web_form', 'whatsapp')
$$;
REVOKE ALL ON FUNCTION app_resolve_intake_route(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_intake_route(text, text) TO werkflow_app;

-- ---------------------------------------------------------------- OPPORTUNITY INTELLIGENCE
-- Profil des Betriebs für die Qualifizierung. NULL = nicht hinterlegt (dann wird nicht bewertet, nicht geraten).
CREATE TABLE opportunity_profile (
  tenant_id                uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  offered_categories       text[],
  service_postal_prefixes  text[],
  decline_drafts_allowed   boolean NOT NULL DEFAULT false,
  updated_by               uuid REFERENCES users(id),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE intake_cases ADD COLUMN qualification jsonb;
ALTER TABLE intake_cases ADD COLUMN score int;
ALTER TABLE intake_cases ADD COLUMN next_step text;
ALTER TABLE intake_cases ADD COLUMN rank_key int NOT NULL DEFAULT 0;
ALTER TABLE intake_cases ADD COLUMN related_case_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE intake_cases ADD COLUMN possible_duplicate_of uuid REFERENCES intake_cases(id) ON DELETE SET NULL;
ALTER TABLE intake_cases ADD COLUMN quote_id uuid REFERENCES quotes(id) ON DELETE SET NULL;
ALTER TABLE intake_cases ADD COLUMN decision text CHECK (decision IN ('accepted', 'rejected'));

-- Tatsächliche Ergebnisse je Vorgang. Ein Ergebnis je Art und Vorgang (idempotent).
CREATE TABLE opportunity_outcomes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id     uuid NOT NULL REFERENCES intake_cases(id) ON DELETE CASCADE,
  outcome     text NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'quote_sent', 'won', 'lost')),
  source      text NOT NULL CHECK (source IN ('user', 'quote_record')),
  recorded_by uuid REFERENCES users(id),
  -- Kriterien zum Zeitpunkt des Ergebnisses (für spätere Auswertung, unabhängig von späteren Profiländerungen).
  criteria    jsonb NOT NULL DEFAULT '{}',
  note        text,
  at          timestamptz NOT NULL,
  UNIQUE (case_id, outcome)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['opportunity_profile', 'opportunity_outcomes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON opportunity_profile, opportunity_outcomes TO werkflow_app;

ALTER TABLE integration_credentials DROP CONSTRAINT integration_credentials_provider_check;
ALTER TABLE integration_credentials ADD CONSTRAINT integration_credentials_provider_check
  CHECK (provider IN ('gmail', 'microsoft365', 'imap', 'whatsapp'));
