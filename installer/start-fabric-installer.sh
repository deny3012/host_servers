#!/bin/sh
set -eu

if [ -z "${FABRIC_INSTALLER_URL:-}" ] || ! printf '%s' "$FABRIC_INSTALLER_URL" | grep -Eq '^https://maven\.fabricmc\.net/net/fabricmc/fabric-installer/[0-9][0-9A-Za-z.+-]*/fabric-installer-[0-9][0-9A-Za-z.+-]*\.jar$'; then
  echo "Fabric installer URL is missing or invalid." >&2
  exit 1
fi
if [ -z "${MINECRAFT_VERSION:-}" ] || ! printf '%s' "$MINECRAFT_VERSION" | grep -Eq '^(LATEST|[0-9][0-9A-Za-z.+-]{0,39})$'; then
  echo "Minecraft version is missing or invalid." >&2
  exit 1
fi
if [ -n "${FABRIC_LOADER_VERSION:-}" ] && ! printf '%s' "$FABRIC_LOADER_VERSION" | grep -Eq '^[0-9][0-9A-Za-z.+-]{0,39}$'; then
  echo "Fabric loader version is invalid." >&2
  exit 1
fi

mkdir -p /workspace
if curl --fail --location --retry 3 --connect-timeout 15 --max-time 120 \
  "$FABRIC_INSTALLER_URL" -o /tmp/fabric-installer.jar >/tmp/fabric-installer.log 2>&1; then
  :
else
  result=$?
  printf 'error:download-%s\n' "$result" >/tmp/fabric-installer-result
  touch /tmp/fabric-installer-exited
  while :; do sleep 3600; done
fi

set -- java -jar /tmp/fabric-installer.jar server -dir /workspace
if [ "$MINECRAFT_VERSION" != "LATEST" ]; then
  set -- "$@" -mcversion "$MINECRAFT_VERSION"
fi
if [ -n "${FABRIC_LOADER_VERSION:-}" ]; then
  set -- "$@" -loader "$FABRIC_LOADER_VERSION"
fi
set -- "$@" -downloadMinecraft

if "$@" >>/tmp/fabric-installer.log 2>&1; then
  printf '%s\n' "success" >/tmp/fabric-installer-result
else
  result=$?
  printf 'error:%s\n' "$result" >/tmp/fabric-installer-result
fi
touch /tmp/fabric-installer-exited
while :; do sleep 3600; done
