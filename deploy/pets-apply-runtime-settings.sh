#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "This Pets runtime settings helper must be run through sudo." >&2
  exit 1
fi
if [[ "$#" -ne 4 ]]; then
  echo "Usage: $0 <public-port> <backend-port> <frontend-port> <allowed-origins>" >&2
  exit 2
fi

PUBLIC_PORT="$1"
BACKEND_PORT="$2"
FRONTEND_PORT="$3"
ALLOWED_ORIGINS="$4"

for port in "${PUBLIC_PORT}" "${BACKEND_PORT}" "${FRONTEND_PORT}"; do
  [[ "${port}" =~ ^[0-9]{1,5}$ ]] && (( 10#${port} >= 1 && 10#${port} <= 65535 )) || {
    echo "A Pets service port is invalid." >&2
    exit 2
  }
done
PUBLIC_PORT="$((10#${PUBLIC_PORT}))"
BACKEND_PORT="$((10#${BACKEND_PORT}))"
FRONTEND_PORT="$((10#${FRONTEND_PORT}))"
valid_allowed_origins() {
  local origin authority origin_port
  local -a origins
  [[ "${#ALLOWED_ORIGINS}" -le 9600 &&
     "${ALLOWED_ORIGINS}" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(,https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?)*$ ]] || return 1
  IFS=',' read -r -a origins <<< "${ALLOWED_ORIGINS}"
  [[ "${#origins[@]}" -le 32 ]] || return 1
  for origin in "${origins[@]}"; do
    authority="${origin#*://}"
    if [[ "${authority}" == *:* ]]; then
      origin_port="${authority##*:}"
      [[ "${origin_port}" =~ ^[0-9]{1,5}$ ]] && (( 10#${origin_port} >= 1 && 10#${origin_port} <= 65535 )) || return 1
    fi
  done
}
if [[ "${BACKEND_PORT}" == "${FRONTEND_PORT}" ]] || ! valid_allowed_origins; then
  echo "Pets runtime settings are invalid." >&2
  exit 2
fi

RUNTIME_DIR="/etc/pets"
FRONTEND_DROPIN_DIR="/etc/systemd/system/pets-frontend.service.d"
RUNTIME_ENV="${RUNTIME_DIR}/runtime-settings"
NGINX_SITE="/etc/nginx/sites-available/pets"
BACKEND_DROPIN_DIR="/etc/systemd/system/pets-backend.service.d"
BACKEND_DROPIN="${BACKEND_DROPIN_DIR}/10-runtime-settings.conf"
FRONTEND_DROPIN="${FRONTEND_DROPIN_DIR}/10-runtime-settings.conf"

for target in "${RUNTIME_DIR}" "${BACKEND_DROPIN_DIR}" "${FRONTEND_DROPIN_DIR}"; do
  if [[ -L "${target}" || ( -e "${target}" && ! -d "${target}" ) ]]; then
    echo "Refusing to replace an unsafe Pets configuration directory." >&2
    exit 1
  fi
done
for target in "${RUNTIME_ENV}" "${NGINX_SITE}" "${BACKEND_DROPIN}" "${FRONTEND_DROPIN}"; do
  if [[ -L "${target}" || ( -e "${target}" && ! -f "${target}" ) ]]; then
    echo "Refusing to replace an unsafe Pets configuration file." >&2
    exit 1
  fi
done

install -d -o root -g root -m 755 "${RUNTIME_DIR}" "${BACKEND_DROPIN_DIR}" "${FRONTEND_DROPIN_DIR}"
runtime_tmp="$(mktemp "${RUNTIME_DIR}/runtime-settings.XXXXXX")"
nginx_tmp="$(mktemp /etc/nginx/sites-available/pets.XXXXXX)"
backend_tmp="$(mktemp "${BACKEND_DROPIN_DIR}/10-runtime-settings.XXXXXX")"
frontend_tmp="$(mktemp "${FRONTEND_DROPIN_DIR}/10-runtime-settings.XXXXXX")"
cleanup() {
  rm -f -- "${runtime_tmp}" "${nginx_tmp}" "${backend_tmp}" "${frontend_tmp}"
}
trap cleanup EXIT

cat > "${runtime_tmp}" <<EOF
BACKEND_PORT=${BACKEND_PORT}
FRONTEND_API_BASE_URL=http://localhost:${BACKEND_PORT}
CORS_ALLOWED_ORIGINS=${ALLOWED_ORIGINS}
EOF
cat > "${nginx_tmp}" <<'EOF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    client_max_body_size 12m;

    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF
sed -i \
  -e "s/listen 80/listen ${PUBLIC_PORT}/g" \
  -e "s/127\\.0\\.0\\.1:3001/127.0.0.1:${BACKEND_PORT}/g" \
  -e "s/127\\.0\\.0\\.1:3000/127.0.0.1:${FRONTEND_PORT}/g" \
  "${nginx_tmp}"
cat > "${frontend_tmp}" <<EOF
[Service]
Environment=PORT=${FRONTEND_PORT}
ExecStart=
ExecStart=/usr/bin/npm run start -- --hostname 127.0.0.1 --port ${FRONTEND_PORT}
EOF
cat > "${backend_tmp}" <<'EOF'
[Service]
EnvironmentFile=-/etc/pets/runtime-settings
EOF

chown root:root "${runtime_tmp}" "${nginx_tmp}" "${backend_tmp}" "${frontend_tmp}"
chmod 600 "${runtime_tmp}"
chmod 644 "${nginx_tmp}" "${backend_tmp}" "${frontend_tmp}"
mv -f -- "${runtime_tmp}" "${RUNTIME_ENV}"
mv -f -- "${nginx_tmp}" "${NGINX_SITE}"
mv -f -- "${backend_tmp}" "${BACKEND_DROPIN}"
mv -f -- "${frontend_tmp}" "${FRONTEND_DROPIN}"
trap - EXIT
systemctl daemon-reload
nginx -t
systemctl reload nginx
echo "Pets runtime settings applied."
