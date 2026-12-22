#!/bin/sh
# Whole-service tests: the real image and Chromium, with stand-in Trakt and Letterboxd sites.
set -e
cd "$(dirname "$0")/../.."
MOCKS=$(mktemp -d)
export MOCKS
trap 'rm -rf "$MOCKS"' EXIT
cp test/e2e/mocks.js "$MOCKS/mocks.mjs"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=letterboxd.com -keyout "$MOCKS/key.pem" -out "$MOCKS/cert.pem" 2>/dev/null
chmod -R a+rX "$MOCKS"
docker build -q -t trakt-letterboxd-sync-e2e . >/dev/null
NODE_TLS_REJECT_UNAUTHORIZED=0 node --no-warnings --test --test-concurrency=3 ${@:-test/e2e/*.test.js}
