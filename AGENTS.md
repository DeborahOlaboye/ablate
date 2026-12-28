# AGENTS.md

Guide for coding agents working in this repository. Human-facing docs are in README.md.

## Layout

- `contracts/`: Cargo workspace, soroban-sdk 28 (pinned to match `stellar-accounts` 0.8.0).
  - `ablate-types`: shared types and cross-contract client traits. No contract.
  - `ablate-policy`: OpenZeppelin `Policy` implementation. Error codes 4100–4109.
  - `ablate-guard`: health math and `rescue`. Error codes 4200–4207.
  - `mock-oracle`: demo SEP-40 oracle. Error code 4300.
  - `integration-tests`: loads `vendor/blend/*.wasm` and `vendor/openzeppelin/*.wasm` with `contractimport!`.
  - `scripts/deploy-testnet.sh`: resumable deploy; progress in `deployments/testnet.state`.
  - `deployments/testnet.json`: canonical addresses. `testnet-e2e.json`: proof run.
- `frontend/`: Next.js 16 (App Router, Turbopack, Tailwind v4), `"type": "module"`.
  - `lib/config.ts`: network, OpenZeppelin smart-account constants, addresses (imports `lib/deployment.testnet.json`).
  - `lib/soroban.ts`: ScVal builders, `read` (simulation), `prepare`/`submit` for keypair-signed calls, retries.
  - `lib/ablate.ts`: reads (health, config, quotes, position) and `rescue()`, which builds the signer-less auth entry.
  - `lib/wallet.ts`: client-only Smart Account Kit calls (passkey).
  - `app/api/relay`: Smart Account Kit relayer protocol; sponsors pool and DUSD calls, forwards the rest upstream.
  - `app/api/rescue`: one keeper pass. `app/api/oracle`: demo price control (needs `ORACLE_ADMIN_SECRET`).
  - `keeper/keeper.ts`: standalone keeper. `scripts/e2e-testnet.ts`: on-chain proof run.

## Commands

```bash
# contracts
cd contracts && cargo test && stellar contract build

# frontend
cd frontend && npm install
npx tsc --noEmit -p . && npx eslint . && npm run build
npm run dev                       # needs .env.local (see .env.example)
npm run keeper -- --once
ORACLE_ADMIN_SECRET=$(stellar keys show ablate-admin) npm run e2e
```

## Invariants to keep

- The policy must only authorize `submit_with_allowance` on the configured pool, with `from == spender == to == smart_account`, request types 2 (SupplyCollateral) and 5 (Repay) only, and only against a guard approval for the same pool, the same ledger and the same `sha256(requests.to_xdr())`. Approvals are single use.
- Only the guard address given to the policy constructor may call `approve`.
- The guard must refuse when health >= trigger, when projected health > target × 1.01, and when post-rescue health did not improve.
- The policy cannot read Blend during `enforce` (Soroban forbids re-entrancy). Keep all reads in the guard.
- Health factor and thresholds are 7-decimal fixed point (`1_0000000` = 1.0). Blend `b_rate` and `d_rate` are 12-decimal.
- Demo reserve indexes: XLM is 0, DUSD is 1 (`readPosition` in `lib/ablate.ts` relies on this).

## Gotchas

- `@stellar/stellar-sdk` 17 XDR objects use properties, not accessor methods (`entry.credentials.type`, `inv.subInvocations`). Simulation records CAP-71 `sorobanCredentialsAddressV2` entries by default; use `addressCredentials` / `withAddressCredentials` in `lib/soroban.ts`.
- Smart-account auth payloads need one context rule id per auth context: the root invocation plus every sub-invocation.
- `getEvents` scans a bounded ledger window per call; page with the cursor until `cursorLedger(cursor) >= latestLedger`.
- Blend rejects oracle prices older than 24 hours. Run the keeper with `ORACLE_ADMIN_SECRET` to keep demo prices fresh.
- Never commit `.env.local` or identity secrets. Testnet identities: `ablate-admin` (issuer, oracle and pool admin) and `ablate-treasury` (backstop and liquidity).
