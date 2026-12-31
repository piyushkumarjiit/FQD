#!/usr/bin/env bash
# Deploy / update FQD on the VPS.
# Run from the repo root after `npm run build`:  bash deploy/deploy.sh
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/fqd}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
NGINX_SITES_AVAILABLE="${NGINX_SITES_AVAILABLE:-/etc/nginx/sites-available}"
NGINX_SITES_ENABLED="${NGINX_SITES_ENABLED:-/etc/nginx/sites-enabled}"
DOMAIN="${DOMAIN:?set DOMAIN=your-domain}"

if ! id -u fqd >/dev/null 2>&1; then
  echo "==> Creating fqd system user"
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin fqd
fi

echo "==> Installing files to $APP_DIR"
sudo mkdir -p "$APP_DIR/server/dist" "$APP_DIR/web/dist" "$APP_DIR/data"
sudo cp server/dist/server.mjs "$APP_DIR/server/dist/"
sudo cp -r web/dist/. "$APP_DIR/web/dist/"
sudo chown -R fqd:fqd "$APP_DIR"

if [ ! -f "$APP_DIR/server/.env" ]; then
  echo "==> Creating server/.env (edit the password & secret!)"
  ADMIN_PW=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
  SECRET=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
  sudo install -m 0600 -o fqd -g fqd /dev/null "$APP_DIR/server/.env"
  sudo tee "$APP_DIR/server/.env" >/dev/null <<ENV
ADMIN_PASSWORD=$ADMIN_PW
APP_SECRET=$SECRET
TRUST_PROXY=1
PORT=8795
POLL_INTERVAL_MIN=10
DATA_DIR=$APP_DIR/data
WEB_DIR=$APP_DIR/web/dist
ENV
  echo "    --> Generated password:"
  sudo grep ADMIN_PASSWORD "$APP_DIR/server/.env"
fi

echo "==> systemd service"
sudo cp deploy/fqd.service "$SYSTEMD_DIR/fqd.service"
sudo systemctl daemon-reload
sudo systemctl enable --now fqd
sudo systemctl restart fqd

if [ ! -f "$NGINX_SITES_ENABLED/fqd" ]; then
  echo "==> nginx vhost for $DOMAIN"
  sudo sed "s/limits.example.com/$DOMAIN/" deploy/nginx.conf | sudo tee "$NGINX_SITES_AVAILABLE/fqd" >/dev/null
  sudo ln -sf "$NGINX_SITES_AVAILABLE/fqd" "$NGINX_SITES_ENABLED/fqd"
  sudo nginx -t && sudo systemctl reload nginx
  echo "==> TLS via certbot"
  sudo certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m admin@"$DOMAIN" --redirect || true
fi

echo "==> Done. https://$DOMAIN"
sudo systemctl --no-pager status fqd | head -5
