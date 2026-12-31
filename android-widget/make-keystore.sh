#!/bin/sh
# 產生固定的 App 簽章檔（只需要 openssl，不用裝 Java）
#   ./make-keystore.sh widget.p12
set -eu
out=${1:?用法：./make-keystore.sh 輸出檔.p12}
if [ -e "$out" ]; then echo "$out 已經存在，不覆蓋（換掉簽章的話，手機要先移除舊的 App）" >&2; exit 1; fi
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 10950 -subj "/CN=family-widget" -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null
openssl pkcs12 -export -name widget -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -passout pass:family-widget -out "$out"
echo "已產生 $out"
