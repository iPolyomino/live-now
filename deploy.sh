#!/bin/sh
set -eu

cd "$(dirname "$0")"

echo "==> Updating source code"
git pull --ff-only

echo "==> Building release binary"
cargo build --release --locked

echo "==> Installing binary"
sudo install -o root -g root -m 0755 \
    target/release/live-now \
    /usr/local/bin/live-now.new

sudo mv -f \
    /usr/local/bin/live-now.new \
    /usr/local/bin/live-now

echo "==> Restarting service"
sudo systemctl restart live-now

echo "==> Checking service"
sleep 2
systemctl is-active live-now

curl --fail --silent --show-error --max-time 10 \
    http://127.0.0.1:3000/healthz

printf '\n==> Deployment completed\n'
