-- WERKFLOW CORE + REVENUE + MEMORY: Grundschema
--
-- Mandantentrennung: Jede fachliche Tabelle hat tenant_id und eine Row-Level-Security-Policy.
-- Die Anwendung arbeitet als Rolle werkflow_app (ohne BYPASSRLS) und setzt pro Transaktion
-- app.tenant_id. Ohne gesetzten Mandanten sieht sie keine einzige Zeile.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'werkflow_app') THEN
    CREATE ROLE werkflow_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------- Mandanten & Nutzer
CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  plan        text NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'professional', 'autonomous')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email       text NOT NULL,
  display_name text,
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'staff', 'viewer')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

-- ---------------------------------------------------------------- Kunden & Kommunikation
CREATE TABLE customers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text,
  email            text,
  email_normalized text GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  do_not_contact   boolean NOT NULL DEFAULT false,
  opted_out_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email_normalized)
);

CREATE TABLE messages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id   uuid REFERENCES customers(id) ON DELETE SET NULL,
  direction     text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  channel       text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  external_id   text NOT NULL,
  in_reply_to   text,
  "references"  text[] NOT NULL DEFAULT '{}',
  from_address  text NOT NULL,
  to_addresses  text[] NOT NULL DEFAULT '{}',
  subject       text NOT NULL DEFAULT '',
  body_text     text NOT NULL DEFAULT '',
  sent_at       timestamptz NOT NULL,
  attachments   jsonb NOT NULL DEFAULT '[]',
  headers       jsonb NOT NULL DEFAULT '{}',
  analysis      jsonb,
  ingested_at   timestamptz NOT NULL DEFAULT now(),
  -- Idempotenter Import: dieselbe Mail wird nie zweimal gespeichert.
  UNIQUE (tenant_id, external_id)
);
CREATE INDEX messages_customer_idx ON messages (tenant_id, customer_id, sent_at);

-- ---------------------------------------------------------------- Angebote & Nachfassen
CREATE TABLE quotes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id        uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  source_message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  quote_number       text,
  title              text NOT NULL DEFAULT '',
  amount_net_cents   bigint,
  sent_at            timestamptz NOT NULL,
  valid_until        timestamptz,
  status             text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'accepted', 'declined', 'expired', 'withdrawn')),
  -- 'quote' = sicher erkannt; 'needs_review' = Inhaber muss bestätigen, bevor nachgefasst wird.
  detection_verdict  text NOT NULL CHECK (detection_verdict IN ('quote', 'needs_review')),
  detection          jsonb NOT NULL,
  confirmed_by       uuid REFERENCES users(id),
  suggested_status   text CHECK (suggested_status IN ('accepted', 'declined')),
  status_changed_at  timestamptz,
  status_changed_by  uuid REFERENCES users(id),
  last_decision      jsonb,
  last_evaluated_at  timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source_message_id)
);
CREATE INDEX quotes_open_idx ON quotes (tenant_id, status) WHERE status = 'open';

CREATE TABLE follow_ups (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quote_id             uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  step                 int NOT NULL CHECK (step >= 1),
  status               text NOT NULL CHECK (status IN ('draft', 'approved', 'sending', 'sent', 'failed', 'cancelled')),
  subject              text NOT NULL,
  body_text            text NOT NULL,
  original_body_text   text NOT NULL,
  scheduled_for        timestamptz NOT NULL,
  sent_at              timestamptz,
  outbound_message_id  text NOT NULL,
  approved_by          uuid REFERENCES users(id),
  approved_at          timestamptz,
  auto_approved        boolean NOT NULL DEFAULT false,
  cancel_reason        text,
  attempts             int NOT NULL DEFAULT 0,
  claimed_at           timestamptz,
  last_error           text,
  decision             jsonb NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  -- Doppel-Follow-up-Schutz auf Datenbankebene: pro Angebot und Schritt genau eine Mail.
  UNIQUE (tenant_id, quote_id, step),
  UNIQUE (tenant_id, outbound_message_id)
);
-- Höchstens ein aktiver (nicht abgeschlossener) Follow-up je Angebot.
CREATE UNIQUE INDEX follow_ups_one_active_idx ON follow_ups (tenant_id, quote_id)
  WHERE status IN ('draft', 'approved', 'sending');

CREATE TABLE revenue_settings (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  settings   jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Handlungsbedarf für den Inhaber (Eskalationen). dedupe_key verhindert Mehrfacheinträge.
CREATE TABLE attention_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quote_id    uuid REFERENCES quotes(id) ON DELETE CASCADE,
  customer_id uuid REFERENCES customers(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  priority    text NOT NULL CHECK (priority IN ('urgent', 'normal')),
  explanation text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  dedupe_key  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE (tenant_id, dedupe_key)
);

-- ---------------------------------------------------------------- Aktivitätsprotokoll
-- Append-only: Die App-Rolle darf nur einfügen und lesen.
CREATE TABLE audit_events (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  at           timestamptz NOT NULL DEFAULT now(),
  actor_type   text NOT NULL CHECK (actor_type IN ('system', 'agent', 'user')),
  actor_id     text,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    text,
  reason_codes text[] NOT NULL DEFAULT '{}',
  explanation  text,
  details      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_events_entity_idx ON audit_events (tenant_id, entity_type, entity_id, at);

-- ---------------------------------------------------------------- Persistent Business Memory
CREATE TABLE memory_records (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer                  text NOT NULL CHECK (layer IN ('business', 'customer', 'operational', 'preference', 'learning')),
  subject_type           text NOT NULL CHECK (subject_type IN ('tenant', 'customer', 'quote')),
  subject_id             uuid NOT NULL,
  key                    text NOT NULL,
  value                  jsonb,
  summary                text NOT NULL,
  status                 text NOT NULL CHECK (status IN ('active', 'proposed', 'conflicted', 'superseded', 'expired', 'deleted')),
  epistemic              text NOT NULL DEFAULT 'fact' CHECK (epistemic IN ('fact', 'observation', 'correlation', 'hypothesis', 'rule')),
  confirmed              boolean NOT NULL DEFAULT false,
  confidence             numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence_count         int NOT NULL DEFAULT 1,
  sources                jsonb NOT NULL DEFAULT '[]',
  contains_personal_data boolean NOT NULL DEFAULT false,
  valid_until            timestamptz,
  retention_until        timestamptz,
  supersedes_id          uuid REFERENCES memory_records(id) ON DELETE SET NULL,
  conflict_with_id       uuid REFERENCES memory_records(id) ON DELETE SET NULL,
  search                 tsvector GENERATED ALWAYS AS (to_tsvector('german', coalesce(summary, ''))) STORED,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_subject_idx ON memory_records (tenant_id, subject_type, subject_id, key) WHERE status IN ('active', 'proposed', 'conflicted');
CREATE INDEX memory_search_idx ON memory_records USING gin (search);

-- Korrekturen des Inhabers an Entwürfen: Rohmaterial für das Präferenzlernen.
CREATE TABLE memory_feedback_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tag         text NOT NULL,
  subject_id  uuid NOT NULL,
  user_id     uuid REFERENCES users(id),
  at          timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- Integrationen
-- OAuth-Tokens werden anwendungsseitig mit AES-256-GCM verschlüsselt gespeichert.
CREATE TABLE integration_credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider IN ('gmail', 'microsoft365')),
  account     text NOT NULL,
  ciphertext  text NOT NULL,
  key_version int NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, account)
);

-- ---------------------------------------------------------------- Row-Level-Security
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'customers', 'messages', 'quotes', 'follow_ups', 'revenue_settings',
                           'attention_items', 'audit_events', 'memory_records', 'memory_feedback_events',
                           'integration_credentials']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t);
  END LOOP;
END $$;

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = app_current_tenant());

GRANT USAGE ON SCHEMA public TO werkflow_app;
GRANT SELECT ON tenants TO werkflow_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, customers, messages, quotes, follow_ups, revenue_settings,
  attention_items, memory_records, memory_feedback_events, integration_credentials TO werkflow_app;
GRANT SELECT, INSERT ON audit_events TO werkflow_app;
GRANT USAGE ON SEQUENCE audit_events_id_seq TO werkflow_app;

-- Der Hintergrund-Worker braucht die Liste der Mandanten, ohne RLS umgehen zu dürfen.
CREATE OR REPLACE FUNCTION app_list_tenant_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM tenants ORDER BY created_at
$$;
REVOKE ALL ON FUNCTION app_list_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_list_tenant_ids() TO werkflow_app;
