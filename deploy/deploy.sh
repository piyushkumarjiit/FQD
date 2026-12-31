#!/bin/bash
# Provision or upgrade FQD on a Linux host after running `npm run build`.
set -e -u -o pipefail
# Required and optional configuration
DOMAIN="${DOMAIN:?DOMAIN env var must be set}"
APP_DIR="${APP_DIR:-/opt/fqd}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
NGINX_SITES_AVAILABLE="${NGINX_SITES_AVAILABLE:-/etc/nginx/sites-available}"
NGINX_SITES_ENABLED="${NGINX_SITES_ENABLED:-/etc/nginx/sites-enabled}"
# Ensure dedicated service user exists
if ! id -u fqd >/dev/null 2>&1; then
    echo "--> Creating dedicated system account: fqd"
    sudo useradd --system --no-create-home --shell /usr/sbin/nologin fqd
fi # user check
# Copy compiled server and web assets
echo "--> Syncing build artifacts to ${APP_DIR}"
sudo mkdir -p "${APP_DIR}/server/dist" "${APP_DIR}/web/dist" "${APP_DIR}/data"
sudo cp server/dist/server.mjs "${APP_DIR}/server/dist/"
sudo cp -r web/dist/. "${APP_DIR}/web/dist/"
sudo chown -R fqd:fqd "${APP_DIR}"
# Initialize environment file with random secrets if absent
ENV_FILE="${APP_DIR}/server/.env"
if [ ! -f "${ENV_FILE}" ]; then
    echo "--> Generating initial ${ENV_FILE} with random secrets"
    ADMIN_PW="$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))")"
    SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))")"
    sudo install -m 0600 -o fqd -g fqd /dev/null "${ENV_FILE}"
    sudo tee "${ENV_FILE}" >/dev/null <<EOF
ADMIN_PASSWORD=${ADMIN_PW}
APP_SECRET=${SECRET}
TRUST_PROXY=1
PORT="8795"
POLL_INTERVAL_MIN="10"
DATA_DIR=${APP_DIR}/data
WEB_DIR=${APP_DIR}/web/dist
EOF
    echo "    Generated admin password:"
    sudo grep ADMIN_PASSWORD "${ENV_FILE}"
fi # env check
# Install systemd unit and restart service
echo "--> Installing and restarting systemd unit"
sudo cp deploy/fqd.service "${SYSTEMD_DIR}/fqd.service"
sudo systemctl daemon-reload && sudo systemctl enable --now fqd && sudo systemctl restart fqd
# Configure nginx reverse proxy and TLS if not yet enabled
if [ ! -f "${NGINX_SITES_ENABLED}/fqd" ]; then
    echo "--> Configuring nginx vhost for ${DOMAIN}"
    sudo sed "s/limits.example.com/${DOMAIN}/" deploy/nginx.conf | sudo tee "${NGINX_SITES_AVAILABLE}/fqd" >/dev/null
    sudo ln -sf "${NGINX_SITES_AVAILABLE}/fqd" "${NGINX_SITES_ENABLED}/fqd"
    sudo nginx -t
    sudo systemctl reload nginx
    echo "--> Requesting TLS certificate via certbot"
    sudo certbot --nginx -d "${DOMAIN}" --non-interactive --agree-tos -m "admin@${DOMAIN}" --redirect || true
fi # nginx check
# Print final status
echo "--> Deployment complete: https://${DOMAIN}"
sudo systemctl --no-pager status fqd | head -5
