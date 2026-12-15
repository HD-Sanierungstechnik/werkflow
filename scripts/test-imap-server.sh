#!/usr/bin/env bash
# Startet einen ECHTEN Dovecot-IMAP-Server nur für Integrationstests (localhost:1143, ohne TLS).
# Testkonten werden pro Testlauf über IMAP-Ordner getrennt; Passwörter sind reine Testwerte.
# Aufruf: scripts/test-imap-server.sh [Basisverzeichnis]
set -euo pipefail
case "$(dovecot --version)" in 2.3.*) ;; *) echo "Benötigt Dovecot 2.3 (gefunden: $(dovecot --version))"; exit 1;; esac
BASE="${1:-/tmp/werkflow-imap}"
mkdir -p "$BASE/mail" "$BASE/run"
RUN_USER="${SUDO_USER:-$(id -un)}"
if [ "$RUN_USER" = "root" ]; then RUN_USER=dovenull; fi
cat > "$BASE/dovecot.conf" <<CONF
protocols = imap
listen = 127.0.0.1
base_dir = $BASE/run
log_path = $BASE/dovecot.log
ssl = no
disable_plaintext_auth = no
auth_mechanisms = plain login
auth_failure_delay = 0
mail_location = maildir:$BASE/mail/%u
mail_uid = $(id -u $RUN_USER)
mail_gid = $(id -g $RUN_USER)
first_valid_uid = 0
default_internal_user = $RUN_USER
default_login_user = $RUN_USER
service imap-login {
  inet_listener imap {
    address = 127.0.0.1
    port = 1143
  }
}
passdb {
  driver = passwd-file
  args = scheme=PLAIN username_format=%u $BASE/users
}
userdb {
  driver = static
  args = uid=$(id -u $RUN_USER) gid=$(id -g $RUN_USER) home=$BASE/mail/%u
}
namespace inbox {
  inbox = yes
  mailbox Sent {
    special_use = \Sent
    auto = subscribe
  }
}
CONF
# Testkonten (nur Testwerte, niemals produktiv verwenden)
cat > "$BASE/users" <<USERS
huber@test.local:{PLAIN}test-passwort-huber
meier@test.local:{PLAIN}test-passwort-meier
USERS
chown -R "$RUN_USER" "$BASE/mail"
# Tests ändern Testkonten (Passwortwechsel simulieren) und laufen als normaler Benutzer.
if [ -n "${SUDO_USER:-}" ]; then chown "$SUDO_USER" "$BASE" "$BASE/users"; fi
dovecot -c "$BASE/dovecot.conf"
for i in $(seq 1 20); do (exec 3<>/dev/tcp/127.0.0.1/1143) 2>/dev/null && { echo "Dovecot läuft auf 127.0.0.1:1143"; exit 0; }; sleep 0.25; done
echo "Dovecot startet nicht:"; cat "$BASE/dovecot.log"; exit 1
