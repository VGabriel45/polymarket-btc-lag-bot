#!/bin/sh
# Entrypoint (npm start): copy bot history shipped in ./seed onto the volume where no bet has settled yet (an empty ledger),
# then start the bot.
if [ -d seed ]; then
  for d in seed/*/; do
    name=$(basename "$d")
    if [ ! -s "/data/$name/ledger.jsonl" ]; then
      mkdir -p "/data/$name" && cp -R "$d". "/data/$name/" && echo "seeded /data/$name"
    fi
  done
fi
# One node process (no tsx wrapper) so a stop signal reaches the bot, which saves and exits 0.
exec node --import tsx scripts/lag/run.ts --headless
