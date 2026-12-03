#!/bin/bash
# Serves the API over HTTPS on the EC2 instance: nginx in front of Node, Let's Encrypt certificate.
# Runs on the instance through SSM; safe to run again (also on a replaced instance).
#
#   AWS_PROFILE=thesnatchupp ./infra/aws/setup-https.sh api.example.com            # nginx only
#   AWS_PROFILE=thesnatchupp ./infra/aws/setup-https.sh api.example.com --certificate
#
# --certificate requests the Let's Encrypt certificate, which accepts the Let's Encrypt
# Subscriber Agreement. The DNS A record must already point at the instance.
set -euo pipefail
export AWS_PAGER= AWS_REGION="${AWS_REGION:-us-east-2}"
STACK="${STACK:-flip-starter}"
domain="${1:?Pass the API domain, e.g. api.example.com}"
[[ $domain =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "Invalid domain: $domain" >&2; exit 1; }
certificate=false
[[ ${2:-} == --certificate ]] && certificate=true

instance=$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue" --output text)

remote=$(cat <<EOF
set -euo pipefail
DOMAIN='$domain'
CERTIFICATE='$certificate'
EOF
cat <<'EOF'
dnf install -y -q nginx certbot python3-certbot-nginx

# Node moves to port 3000 behind nginx; override.env survives deploys (write-env.sh rewrites api.env).
mkdir -p /etc/systemd/system/flip-api.service.d
printf '[Service]\nEnvironmentFile=-/etc/flip/override.env\n' > /etc/systemd/system/flip-api.service.d/override.conf
touch /etc/flip/override.env && chmod 600 /etc/flip/override.env
sed -i '/^PORT=/d;/^TRUST_PROXY=/d' /etc/flip/override.env
printf 'PORT=3000\nTRUST_PROXY=1\n' >> /etc/flip/override.env

cat > /etc/nginx/conf.d/flip-api.conf <<'CONF'
# Only the instance itself uses this (deploy.sh health check).
server {
    listen 80;
    listen [::]:80;
    server_name localhost;
    allow 127.0.0.1;
    allow ::1;
    deny all;
    location / { proxy_pass http://127.0.0.1:3000; }
}

server {
    listen 80;
    server_name __DOMAIN__;
    client_max_body_size 25m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # Replace, not append: clients cannot forge their address (the API trusts one proxy).
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
CONF
sed -i "s/__DOMAIN__/$DOMAIN/" /etc/nginx/conf.d/flip-api.conf
# Requests for any other host (such as the bare IP) are dropped.
cat > /etc/nginx/conf.d/00-default.conf <<'CONF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    return 444;
}
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    ssl_reject_handshake on;
}
CONF
nginx -t

systemctl daemon-reload
systemctl restart flip-api
for i in $(seq 30); do curl -fs http://127.0.0.1:3000/health >/dev/null && break; sleep 2; done
systemctl enable --now nginx
systemctl reload nginx
# reload is asynchronous; give the new workers a moment.
curl -fsS --retry 10 --retry-delay 1 --retry-all-errors http://localhost/health; echo

if [ "$CERTIFICATE" = true ]; then
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect
  systemctl enable --now certbot-renew.timer
  curl -fsS --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/health"; echo
fi
EOF
)

params=$(node -e 'console.log(JSON.stringify({commands:[process.argv[1]], executionTimeout:["600"]}))' "$remote")
command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "$params" --query Command.CommandId --output text)
status=Pending
while [[ $status == Pending || $status == InProgress || $status == Delayed ]]; do
  sleep 5
  status=$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
    --query Status --output text 2>/dev/null || echo Pending)
done
aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text
[[ $status == Success ]] || { echo "Setup failed: $status" >&2; exit 1; }
