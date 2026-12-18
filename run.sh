#!/usr/bin/env bash
# Run k8s-studio in the foreground (Ctrl+C to stop).
set -euo pipefail
cd "$(dirname "$0")"
exec mvn spring-boot:run "$@"
