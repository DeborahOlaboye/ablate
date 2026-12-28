#!/usr/bin/env bash
# Deploys everything the Ablate demo needs to Stellar testnet:
#
#   * two demo tokens (BLND and DUSD, a demo dollar) as Stellar Asset Contracts
#   * a complete Blend v2 instance: emitter, Comet backstop LP, backstop,
#     pool factory, and one pool with XLM (collateral) and DUSD (borrowable)
#   * the mock SEP-40 oracle the pool prices against, so the demo can move
#     the XLM price on demand
#   * the Ablate guard and policy
#
# Progress is saved to deployments/testnet.state after every step, so a failed
# run can be re-run and resumes where it stopped. Delete that file to start
# over with fresh contracts. The final addresses go to deployments/testnet.json.
#
# Requires: stellar CLI >= 30, jq, and the wasms from `stellar contract build`.

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
NETWORK="${NETWORK:-testnet}"
STATE="$ROOT/deployments/$NETWORK.state"
OUT="$ROOT/deployments/$NETWORK.json"
WASM="$ROOT/target/wasm32v1-none/release"
VENDOR="$ROOT/vendor"
ADMIN="${ADMIN:-ablate-admin}"
TREASURY="${TREASURY:-ablate-treasury}"

export STELLAR_NO_UPDATE_CHECK=1
mkdir -p "$ROOT/deployments"
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"

s() { stellar -q "$@"; }
log() { printf '\n==> %s\n' "$*"; }
save() { # save NAME VALUE
  printf '%s=%q\n' "$1" "$2" >>"$STATE"
  printf -v "$1" '%s' "$2"
  echo "    $1=$2"
}
done_() { [[ -n "${!1:-}" ]]; }
invoke() { # invoke SOURCE CONTRACT -- fn args...
  local src="$1" id="$2"; shift 2
  s contract invoke --network "$NETWORK" --source "$src" --id "$id" "$@"
}

for wasm in ablate_guard ablate_policy mock_oracle; do
  [[ -f "$WASM/$wasm.wasm" ]] || { echo "missing $WASM/$wasm.wasm: run 'stellar contract build' first"; exit 1; }
done

# --- identities -------------------------------------------------------------
for id in "$ADMIN" "$TREASURY"; do
  if ! s keys address "$id" >/dev/null 2>&1; then
    log "creating identity $id"
    s keys generate "$id" --network "$NETWORK" --fund
  fi
done
ADMIN_G="$(s keys address "$ADMIN")"
TREASURY_G="$(s keys address "$TREASURY")"
for g in "$ADMIN_G" "$TREASURY_G"; do
  curl -sf "https://friendbot.stellar.org/?addr=$g" >/dev/null 2>&1 || true
done

# 7-decimal fixed point helpers
UNIT=10000000

# --- tokens -----------------------------------------------------------------
if ! done_ XLM; then
  save XLM "$(s contract id asset --network "$NETWORK" --asset native)"
fi
if ! done_ BLND; then
  log "BLND token"
  s contract asset deploy --network "$NETWORK" --source "$ADMIN" --asset "BLND:$ADMIN_G" >/dev/null 2>&1 || true
  save BLND "$(s contract id asset --network "$NETWORK" --asset "BLND:$ADMIN_G")"
fi
if ! done_ DUSD; then
  log "DUSD token"
  s contract asset deploy --network "$NETWORK" --source "$ADMIN" --asset "DUSD:$ADMIN_G" >/dev/null 2>&1 || true
  save DUSD "$(s contract id asset --network "$NETWORK" --asset "DUSD:$ADMIN_G")"
fi
if ! done_ TRUSTLINES; then
  log "treasury trustlines"
  s tx new change-trust --network "$NETWORK" --source "$TREASURY" --line "BLND:$ADMIN_G" >/dev/null
  s tx new change-trust --network "$NETWORK" --source "$TREASURY" --line "DUSD:$ADMIN_G" >/dev/null
  save TRUSTLINES 1
fi
if ! done_ MINTED; then
  log "minting to treasury"
  invoke "$ADMIN" "$BLND" -- mint --to "$TREASURY_G" --amount "$((2010000 * UNIT))" >/dev/null
  invoke "$ADMIN" "$DUSD" -- mint --to "$TREASURY_G" --amount "$((5000000 * UNIT))" >/dev/null
  save MINTED 1
fi

# --- Blend v2 ---------------------------------------------------------------
if ! done_ POOL_HASH; then
  log "uploading Blend pool wasm"
  save POOL_HASH "$(s contract upload --network "$NETWORK" --source "$ADMIN" --wasm "$VENDOR/blend/pool.wasm")"
fi
if ! done_ EMITTER; then
  log "emitter"
  save EMITTER "$(s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$VENDOR/blend/emitter.wasm")"
fi
if ! done_ COMET; then
  log "comet backstop LP"
  save COMET "$(s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$VENDOR/blend/comet.wasm")"
fi
# The backstop and the pool factory name each other, so their addresses are
# derived up front from fixed salts.
if ! done_ BACKSTOP_SALT; then
  save BACKSTOP_SALT "$(openssl rand -hex 32)"
  save FACTORY_SALT "$(openssl rand -hex 32)"
fi
if ! done_ BACKSTOP; then
  save BACKSTOP "$(s contract id wasm --network "$NETWORK" --source "$ADMIN" --salt "$BACKSTOP_SALT")"
  save FACTORY "$(s contract id wasm --network "$NETWORK" --source "$ADMIN" --salt "$FACTORY_SALT")"
fi
if ! done_ COMET_READY; then
  log "seeding comet (80% BLND / 20% DUSD)"
  invoke "$TREASURY" "$COMET" -- init \
    --controller "$TREASURY_G" \
    --tokens "[\"$BLND\",\"$DUSD\"]" \
    --weights '["8000000","2000000"]' \
    --balances "[\"$((1000 * UNIT))\",\"$((25 * UNIT))\"]" \
    --swap_fee 30000 >/dev/null
  invoke "$TREASURY" "$COMET" -- join_pool \
    --pool_amount_out "$((199900 * UNIT))" \
    --max_amounts_in "[\"$((2000000 * UNIT))\",\"$((50000 * UNIT))\"]" \
    --user "$TREASURY_G" >/dev/null
  save COMET_READY 1
fi
if ! done_ EMITTER_READY; then
  log "handing BLND to the emitter"
  invoke "$ADMIN" "$BLND" -- set_admin --new_admin "$EMITTER" >/dev/null
  invoke "$ADMIN" "$EMITTER" -- initialize --blnd_token "$BLND" --backstop "$BACKSTOP" --backstop_token "$COMET" >/dev/null
  save EMITTER_READY 1
fi
if ! done_ BACKSTOP_DEPLOYED; then
  log "backstop"
  s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$VENDOR/blend/backstop.wasm" --salt "$BACKSTOP_SALT" -- \
    --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" --usdc_token "$DUSD" \
    --pool_factory "$FACTORY" --drop_list '[]' >/dev/null
  save BACKSTOP_DEPLOYED 1
fi
if ! done_ FACTORY_DEPLOYED; then
  log "pool factory"
  s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$VENDOR/blend/pool_factory.wasm" --salt "$FACTORY_SALT" -- \
    --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_HASH\"}" >/dev/null
  save FACTORY_DEPLOYED 1
fi

# --- oracle -----------------------------------------------------------------
if ! done_ ORACLE; then
  log "mock oracle"
  save ORACLE "$(s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$WASM/mock_oracle.wasm" -- \
    --admin "$ADMIN_G" --base '{"Other":"USD"}' --decimals 7)"
fi
log "setting oracle prices (XLM 0.30, DUSD 1.00)"
invoke "$ADMIN" "$ORACLE" -- set_prices \
  --prices "[[{\"Stellar\":\"$XLM\"},\"3000000\"],[{\"Stellar\":\"$DUSD\"},\"10000000\"]]" >/dev/null

# --- pool -------------------------------------------------------------------
reserve_config() { # index c_factor l_factor
  cat <<JSON
{"decimals":7,"c_factor":$2,"l_factor":$3,"util":7500000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":$1,"supply_cap":"1000000000000000","enabled":true}
JSON
}
if ! done_ POOL; then
  log "deploying pool"
  save POOL "$(invoke "$ADMIN" "$FACTORY" -- deploy --admin "$ADMIN_G" --name "Ablate Demo" \
    --salt "$(openssl rand -hex 32)" --oracle "$ORACLE" --backstop_take_rate 1000000 \
    --max_positions 4 --min_collateral 10000000 | tr -d '"')"
fi
if ! done_ RESERVES; then
  log "adding reserves (XLM collateral 0.75, DUSD 0.95)"
  invoke "$ADMIN" "$POOL" -- queue_set_reserve --asset "$XLM" --metadata "$(reserve_config 0 7500000 7500000)" >/dev/null
  invoke "$ADMIN" "$POOL" -- set_reserve --asset "$XLM" >/dev/null
  invoke "$ADMIN" "$POOL" -- queue_set_reserve --asset "$DUSD" --metadata "$(reserve_config 1 9500000 9500000)" >/dev/null
  invoke "$ADMIN" "$POOL" -- set_reserve --asset "$DUSD" >/dev/null
  save RESERVES 1
fi
if ! done_ BACKSTOPPED; then
  log "backstop deposit and activation"
  invoke "$TREASURY" "$BACKSTOP" -- deposit --from "$TREASURY_G" --pool_address "$POOL" --amount "$((50000 * UNIT))" >/dev/null
  invoke "$ADMIN" "$POOL" -- set_status --pool_status 3 >/dev/null
  invoke "$ADMIN" "$POOL" -- update_status >/dev/null
  save BACKSTOPPED 1
fi
if ! done_ LIQUIDITY; then
  log "treasury supplies 1,000,000 DUSD of lending liquidity"
  invoke "$TREASURY" "$POOL" -- submit --from "$TREASURY_G" --spender "$TREASURY_G" --to "$TREASURY_G" \
    --requests "[{\"address\":\"$DUSD\",\"amount\":\"$((1000000 * UNIT))\",\"request_type\":0}]" >/dev/null
  save LIQUIDITY 1
fi

# --- Ablate -----------------------------------------------------------------
if ! done_ GUARD; then
  log "Ablate guard"
  save GUARD "$(s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$WASM/ablate_guard.wasm")"
fi
if ! done_ POLICY; then
  log "Ablate policy"
  save POLICY "$(s contract deploy --network "$NETWORK" --source "$ADMIN" --wasm "$WASM/ablate_policy.wasm" -- --guard "$GUARD")"
fi

status="$(invoke "$ADMIN" "$POOL" --send=no -- get_config | jq -r '.status')"

jq -n \
  --arg network "$NETWORK" \
  --arg admin "$ADMIN_G" --arg treasury "$TREASURY_G" \
  --arg xlm "$XLM" --arg blnd "$BLND" --arg dusd "$DUSD" --arg dusdIssuer "$ADMIN_G" \
  --arg emitter "$EMITTER" --arg comet "$COMET" --arg backstop "$BACKSTOP" \
  --arg factory "$FACTORY" --arg pool "$POOL" --arg oracle "$ORACLE" \
  --arg guard "$GUARD" --arg policy "$POLICY" --arg status "$status" \
  '{
    network: $network,
    accounts: { admin: $admin, treasury: $treasury },
    tokens: { xlm: $xlm, blnd: $blnd, dusd: $dusd, dusdIssuer: $dusdIssuer },
    blend: { emitter: $emitter, comet: $comet, backstop: $backstop, poolFactory: $factory, pool: $pool, poolStatus: ($status | tonumber) },
    oracle: $oracle,
    ablate: { guard: $guard, policy: $policy }
  }' >"$OUT"

# The frontend and keeper read the same addresses.
if [[ -d "$ROOT/../frontend/lib" ]]; then
  cp "$OUT" "$ROOT/../frontend/lib/deployment.$NETWORK.json"
fi

log "done: $OUT"
cat "$OUT"
