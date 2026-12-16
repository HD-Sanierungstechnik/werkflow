-- Anmeldung: eigene Konten mit Passwort (scrypt), Sitzungen in PostgreSQL, Einladungen.
-- Grundsatz wie überall: kein Zugriff an RLS vorbei. Wo der Mandant noch unbekannt ist (Anmeldung,
-- Sitzung aus Cookie, Einladungslink), lösen eng begrenzte SECURITY-DEFINER-Funktionen genau das auf.

ALTER TABLE users ADD COLUMN password_hash text;
ALTER TABLE users ADD COLUMN disabled_at timestamptz;
-- Anmelde-E-Mail ist mandantenübergreifend eindeutig (sonst wäre unklar, in welchen Betrieb man sich anmeldet).
CREATE UNIQUE INDEX users_login_email_idx ON users (lower(email)) WHERE password_hash IS NOT NULL;

-- Sitzungs-Token nur als SHA-256-Hash: Ein Datenbankleck verrät keine gültigen Sitzungen.
CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  csrf_token    text NOT NULL,
  ip            text,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- Einladung: einmaliger Link zum Setzen des Passworts (Token nur als Hash, 72 h gültig).
CREATE TABLE account_invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sessions', 'account_invites'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, account_invites TO werkflow_app;

-- Begrenzung von Anmeldeversuchen. Schlüssel sind Hashes (keine E-Mail-Adressen im Klartext), kein Mandantenbezug.
CREATE TABLE rate_limits (
  key           text NOT NULL,
  window_start  timestamptz NOT NULL,
  count         int NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limits TO werkflow_app;

-- Anmeldung: Konto zur E-Mail (nur aktive Konten mit Passwort). Gibt nur, was der Passwortvergleich braucht.
CREATE FUNCTION app_login_lookup(p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid, password_hash text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT u.id, u.tenant_id, u.password_hash FROM users u
   WHERE lower(u.email) = lower(btrim(p_email)) AND u.password_hash IS NOT NULL AND u.disabled_at IS NULL
$$;

-- Sitzung aus dem Cookie: nur gültige, nicht abgelaufene Sitzungen aktiver Konten.
CREATE FUNCTION app_session_resolve(p_token_hash text)
RETURNS TABLE (session_id uuid, user_id uuid, tenant_id uuid, role text, email text, display_name text, tenant_name text, csrf_token text, last_seen_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.id, u.id, s.tenant_id, u.role, u.email, u.display_name, t.name, s.csrf_token, s.last_seen_at
    FROM sessions s JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id JOIN tenants t ON t.id = s.tenant_id
   WHERE s.token_hash = p_token_hash AND s.expires_at > now() AND u.disabled_at IS NULL
$$;

-- Einladungslink: nur unbenutzte, nicht abgelaufene Einladungen.
CREATE FUNCTION app_invite_resolve(p_token_hash text)
RETURNS TABLE (invite_id uuid, user_id uuid, tenant_id uuid, email text, tenant_name text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT i.id, u.id, i.tenant_id, u.email, t.name
    FROM account_invites i JOIN users u ON u.id = i.user_id JOIN tenants t ON t.id = i.tenant_id
   WHERE i.token_hash = p_token_hash AND i.used_at IS NULL AND i.expires_at > now() AND u.disabled_at IS NULL
$$;

REVOKE ALL ON FUNCTION app_login_lookup(text), app_session_resolve(text), app_invite_resolve(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_login_lookup(text), app_session_resolve(text), app_invite_resolve(text) TO werkflow_app;
