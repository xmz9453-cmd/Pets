#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPERATIONS_USER="${PETS_OPERATIONS_USER:-${SUDO_USER:-zhe}}"
SERVICE_SUDOERS_FILE="/etc/sudoers.d/pets-service-restart"
SERVICE_SUDOERS_RULE="${OPERATIONS_USER} ALL=(root) NOPASSWD: /usr/bin/systemctl start pets-backend.service, /usr/bin/systemctl start pets-frontend.service, /usr/bin/systemctl stop pets-backend.service, /usr/bin/systemctl stop pets-frontend.service, /usr/bin/systemctl restart pets-backend.service, /usr/bin/systemctl restart pets-frontend.service, /usr/local/sbin/pets-apply-runtime-settings"
SERVICE_SUDOERS_OLD_RULE="zhe ALL=(root) NOPASSWD: /usr/bin/systemctl restart pets-backend.service, /usr/bin/systemctl restart pets-frontend.service"
SERVICE_SUDOERS_PREVIOUS_RULE="zhe ALL=(root) NOPASSWD: /usr/bin/systemctl start pets-backend.service, /usr/bin/systemctl start pets-frontend.service, /usr/bin/systemctl stop pets-backend.service, /usr/bin/systemctl stop pets-frontend.service, /usr/bin/systemctl restart pets-backend.service, /usr/bin/systemctl restart pets-frontend.service"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this one-time Pets service permission update with sudo." >&2
  exit 1
fi
if [[ ! "${OPERATIONS_USER}" =~ ^[A-Za-z_][A-Za-z0-9_-]{0,31}$ ]] ||
   ! id "${OPERATIONS_USER}" >/dev/null 2>&1; then
  echo "The Pets SSH operations account does not exist or is invalid." >&2
  exit 1
fi
if [[ ! -f "${SCRIPT_DIR}/pets-apply-runtime-settings.sh" || -L "${SCRIPT_DIR}/pets-apply-runtime-settings.sh" ]]; then
  echo "The Pets runtime settings helper is missing or unsafe." >&2
  exit 1
fi
if [[ -L "${SERVICE_SUDOERS_FILE}" ]]; then
  echo "Refusing to replace a symbolic-link sudoers file." >&2
  exit 1
fi

if [[ -e "${SERVICE_SUDOERS_FILE}" ]]; then
  if [[ ! -f "${SERVICE_SUDOERS_FILE}" ]] ||
    { ! cmp -s "${SERVICE_SUDOERS_FILE}" <(printf '%s\n' "${SERVICE_SUDOERS_RULE}") &&
      ! cmp -s "${SERVICE_SUDOERS_FILE}" <(printf '%s\n' "${SERVICE_SUDOERS_OLD_RULE}") &&
      ! cmp -s "${SERVICE_SUDOERS_FILE}" <(printf '%s\n' "${SERVICE_SUDOERS_PREVIOUS_RULE}"); }; then
    echo "The existing Pets sudoers file has unexpected contents; refusing to replace it." >&2
    exit 1
  fi
fi

install -o root -g root -m 755 "${SCRIPT_DIR}/pets-apply-runtime-settings.sh" /usr/local/sbin/pets-apply-runtime-settings
sudoers_tmp="$(mktemp /etc/sudoers.d/pets-service-restart.XXXXXX)"
trap 'rm -f -- "${sudoers_tmp}"' EXIT
printf '%s\n' "${SERVICE_SUDOERS_RULE}" > "${sudoers_tmp}"
chown root:root "${sudoers_tmp}"
chmod 440 "${sudoers_tmp}"
visudo -cf "${sudoers_tmp}" >/dev/null
mv -- "${sudoers_tmp}" "${SERVICE_SUDOERS_FILE}"
trap - EXIT
visudo -cf /etc/sudoers >/dev/null
echo "Pets runtime settings helper and application service permissions are ready."
