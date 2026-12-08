#!/bin/sh
# vault-ssh.sh: the SSH command of the Pi's vault clone (git config
# core.sshCommand; docs/13 section 7.3, T18.1). Installed by setup-vault.sh as
# /usr/local/lib/shadow-assistant/vault-ssh.
#
# The deploy key is a systemd credential: /etc/credstore/shadow-core.vault-deploy-key
# (root 0600) reaches a process only as $CREDENTIALS_DIRECTORY/vault-deploy-key,
# - in the Core: LoadCredential=vault-deploy-key:... (drop-in vault.conf);
# - by hand: `sudo setup-vault.sh git <args>` runs git as the Core's account in
#   a transient unit with the same LoadCredential= line.
# So the key file is never readable by the account itself, and there is one way
# to reach it. Without the credential this command fails (exit 255, as ssh).
#
# Fixed options: only this key (no agent, no ~/.ssh keys), no user ssh config,
# the host key pinned in /etc/shadow-assistant/vault-known_hosts (written by
# setup-vault.sh; never updated by ssh), no prompt.

key="${CREDENTIALS_DIRECTORY:+$CREDENTIALS_DIRECTORY/vault-deploy-key}"
if [ -z "$key" ] || [ ! -r "$key" ]; then
  echo "vault-ssh: no vault-deploy-key credential; run git through 'sudo setup-vault.sh git ...' (or the Core unit)" >&2
  exit 255
fi
exec /usr/bin/ssh -F /dev/null \
  -i "$key" \
  -o IdentitiesOnly=yes \
  -o IdentityAgent=none \
  -o UserKnownHostsFile=/etc/shadow-assistant/vault-known_hosts \
  -o GlobalKnownHostsFile=/dev/null \
  -o StrictHostKeyChecking=yes \
  -o UpdateHostKeys=no \
  -o BatchMode=yes \
  -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=no \
  "$@"
