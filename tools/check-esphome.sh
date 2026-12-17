#!/usr/bin/env bash
# Generates YAML for the sample project, extra board profiles and the wizard, then validates each with `esphome config`.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${1:-build/esphome}
rm -rf "$OUT" && mkdir -p "$OUT"/{sample,profiles,wizard}
node tools/test-gen.mjs "$OUT/sample" > /dev/null
node tools/test-profiles.mjs "$OUT/profiles" > /dev/null
node tools/test-wizard.mjs "$OUT/wizard"
fail=0
for f in "$OUT"/*/*.yaml; do
  case "$(basename "$f")" in secrets.yaml|ha_*) continue ;; esac
  if (cd "$(dirname "$f")" && esphome config "$(basename "$f")" > /dev/null 2> err.log); then echo "OK    $f"; else echo "BŁĄD  $f"; cat "$(dirname "$f")/err.log" | tail -20; fail=1; fi
done
exit $fail
