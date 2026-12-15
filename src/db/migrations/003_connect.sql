-- Connect & Discover: Verbindungen zu externen Quellen, Synchronisation, Kundenabgleich.
-- Grundsatz: standardmäßig nur lesen. WERKFLOW ändert keine Daten in Fremdsystemen.

ALTER TABLE integration_credentials DROP CONSTRAINT integration_credentials_provider_check;
ALTER TABLE integration_credentials ADD CONSTRAINT integration_credentials_provider_check
  CHECK (provider IN ('gmail', 'microsoft365', 'imap'));

CREATE TABLE connections (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind                 text NOT NULL CHECK (kind IN ('imap', 'csv')),
  label                text NOT NULL,
  -- Konto bzw. Quelle (z. B. Postfachadresse, "Export Fachsoftware"). Kein Geheimnis.
  account              text NOT NULL,
  -- Nicht geheime Einstellungen (Server, Port, TLS). Passwörter liegen NUR verschlüsselt in integration_credentials.
  config               jsonb NOT NULL DEFAULT '{}',
  access               text NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'read_write')),
  status               text NOT NULL DEFAULT 'connected'
                       CHECK (status IN ('connected', 'error', 'needs_reauth', 'revoked')),
  credential_id        uuid REFERENCES integration_credentials(id) ON DELETE SET NULL,
  consecutive_failures int NOT NULL DEFAULT 0,
  last_sync_at         timestamptz,
  last_success_at      timestamptz,
  last_error           text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  revoked_at           timestamptz,
  revoked_by           uuid REFERENCES users(id)
);
-- Ein Konto kann nur einmal aktiv verbunden sein; nach Widerruf darf es neu verbunden werden.
CREATE UNIQUE INDEX connections_active_account_idx ON connections (tenant_id, kind, lower(account)) WHERE status <> 'revoked';

-- Fortschritt je Ordner/Bereich für die inkrementelle Synchronisation.
CREATE TABLE sync_cursors (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  scope          text NOT NULL,
  uid_validity   text,
  last_uid       bigint NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, scope)
);

-- Sync-Protokoll: jeder Lauf mit Ergebnis und Zahlen.
CREATE TABLE sync_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  trigger        text NOT NULL CHECK (trigger IN ('initial', 'incremental', 'manual', 'import')),
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz,
  status         text NOT NULL CHECK (status IN ('running', 'ok', 'partial', 'failed', 'skipped')),
  stats          jsonb NOT NULL DEFAULT '{}',
  error          text
);
CREATE INDEX sync_runs_conn_idx ON sync_runs (tenant_id, connection_id, started_at DESC);

-- Was aus welcher Quelle stammt: Grundlage für Änderungs-/Löscherkennung, Konflikte und Widerruf.
CREATE TABLE external_records (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  entity_type    text NOT NULL CHECK (entity_type IN ('customer', 'quote')),
  external_id    text NOT NULL,
  entity_id      uuid NOT NULL,
  content_hash   text NOT NULL,
  data           jsonb NOT NULL DEFAULT '{}',
  first_seen_at  timestamptz NOT NULL,
  last_seen_at   timestamptz NOT NULL,
  missing_since  timestamptz,
  PRIMARY KEY (connection_id, entity_type, external_id)
);

-- Kunden tragen weitere Merkmale für den Abgleich über Quellen.
ALTER TABLE customers ADD COLUMN phone text, ADD COLUMN postal_code text, ADD COLUMN street text;

-- Kennungen eines Kunden in verschiedenen Quellen (weitere E-Mail-Adressen, Kundennummer der Fachsoftware).
CREATE TABLE customer_identities (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id    uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  connection_id  uuid REFERENCES connections(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('email', 'customer_number', 'phone')),
  value          text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- E-Mail-Adressen eindeutig je Betrieb; Kundennummern eindeutig je Quelle.
CREATE UNIQUE INDEX customer_identities_email_idx ON customer_identities (tenant_id, value) WHERE kind = 'email';
CREATE UNIQUE INDEX customer_identities_number_idx ON customer_identities (tenant_id, connection_id, value) WHERE kind = 'customer_number';
CREATE INDEX customer_identities_customer_idx ON customer_identities (tenant_id, customer_id);

-- Mögliche Dubletten. Zusammengeführt wird nur nach Entscheidung eines Menschen.
CREATE TABLE match_candidates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_a    uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  customer_b    uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  score         numeric(4,3) NOT NULL,
  reasons       text[] NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'merged', 'rejected')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (customer_a < customer_b),
  UNIQUE (tenant_id, customer_a, customer_b)
);

-- Herkunft von Nachrichten und Angeboten.
ALTER TABLE messages ADD COLUMN source_connection_id uuid REFERENCES connections(id) ON DELETE SET NULL;
ALTER TABLE quotes ALTER COLUMN source_message_id DROP NOT NULL;
ALTER TABLE quotes
  ADD COLUMN source_connection_id uuid REFERENCES connections(id) ON DELETE SET NULL,
  ADD COLUMN external_ref text,
  -- Felder, die im Dokument nicht sicher gefunden wurden. Sie bleiben leer statt geschätzt.
  ADD COLUMN data_gaps text[] NOT NULL DEFAULT '{}',
  ADD COLUMN field_sources jsonb NOT NULL DEFAULT '{}';
ALTER TABLE quotes ADD CONSTRAINT quotes_has_source CHECK (source_message_id IS NOT NULL OR source_connection_id IS NOT NULL);
ALTER TABLE quotes DROP CONSTRAINT quotes_detection_verdict_check;
ALTER TABLE quotes ADD CONSTRAINT quotes_detection_verdict_check CHECK (detection_verdict IN ('quote', 'needs_review', 'imported'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['connections', 'sync_cursors', 'sync_runs', 'external_records', 'customer_identities', 'match_candidates'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON connections, sync_cursors, sync_runs, external_records, customer_identities, match_candidates TO werkflow_app;
