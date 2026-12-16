-- Customer-First: Autonomiestufen + Pause, Aufgaben, Entscheidungsgedächtnis.

CREATE TABLE autonomy_settings (
  tenant_id       uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  followup_level  text NOT NULL DEFAULT 'observe'
                  CHECK (followup_level IN ('observe', 'analyze', 'suggest', 'prepare', 'execute_after_approval', 'autonomous')),
  paused          boolean NOT NULL DEFAULT false,
  paused_at       timestamptz,
  paused_by       uuid REFERENCES users(id),
  pause_reason    text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid REFERENCES users(id)
);

-- Aufgaben und Erinnerungen (vom Inhaber, aus dem Radar oder später per Sprache).
CREATE TABLE tasks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id  uuid REFERENCES customers(id) ON DELETE CASCADE,
  quote_id     uuid REFERENCES quotes(id) ON DELETE CASCADE,
  title        text NOT NULL CHECK (length(btrim(title)) > 0),
  due_at       timestamptz,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  source       text NOT NULL CHECK (source IN ('owner', 'radar', 'voice', 'system')),
  -- Idempotenz für automatisch angelegte Aufgaben (z. B. aus dem Radar).
  source_key   text,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  done_at      timestamptz,
  UNIQUE (tenant_id, source_key)
);
CREATE INDEX tasks_open_idx ON tasks (tenant_id, due_at) WHERE status = 'open';

-- Entscheidungsgedächtnis als eigene Ebene.
ALTER TABLE memory_records DROP CONSTRAINT memory_records_layer_check;
ALTER TABLE memory_records ADD CONSTRAINT memory_records_layer_check
  CHECK (layer IN ('business', 'customer', 'operational', 'preference', 'learning', 'decision'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['autonomy_settings', 'tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON autonomy_settings, tasks TO werkflow_app;

-- Zeitpunkt der Stornierung einer Nachfass-Mail (fachliche Zeit, nicht Datenbankzeit):
-- Grundlage für „vom Sicherheitscheck gestoppt“ im Erfolgskonto.
ALTER TABLE follow_ups ADD COLUMN cancelled_at timestamptz;
