# Ablate

**A heat shield for Blend loans.** Ablate gives a Stellar smart account one narrow, pre-authorized permission: repay just enough debt to bring a Blend borrow position back to a safe health factor before it is liquidated. Anyone can trigger it. Nobody can use it to borrow, withdraw, or send the account's money anywhere else.

Built for Stellar Hacks: Full Orbit. Runs on Stellar testnet against a real Blend v2 deployment and the OpenZeppelin smart account the Smart Account Kit ships.

| | |
|---|---|
| Ablate guard | [`CBVNBJTXXLODPU4ED7TYDMAI7LWG4JJH5PRKN3UKLR26JAYAJFLADLQJ`](https://stellar.expert/explorer/testnet/contract/CBVNBJTXXLODPU4ED7TYDMAI7LWG4JJH5PRKN3UKLR26JAYAJFLADLQJ) |
| Ablate policy | [`CBRIKRBHFN6QXENRSLIVK2DVIZPINH67KR6QZT3UKRXGFX266OSCF6WC`](https://stellar.expert/explorer/testnet/contract/CBRIKRBHFN6QXENRSLIVK2DVIZPINH67KR6QZT3UKRXGFX266OSCF6WC) |
| Blend v2 pool (demo instance) | [`CBTOETA4QU64Y6KFGX7EV5DZYJFWPNBOLSSC466Z445V5YVMLY5T2WEG`](https://stellar.expert/explorer/testnet/contract/CBTOETA4QU64Y6KFGX7EV5DZYJFWPNBOLSSC466Z445V5YVMLY5T2WEG) |
| SEP-40 price oracle (demo) | [`CDXUEO6NOC7TBQQEVM2HHJZBDYWKXRYEVJNMLCMSPAAI6LQWK3KNHVTM`](https://stellar.expert/explorer/testnet/contract/CDXUEO6NOC7TBQQEVM2HHJZBDYWKXRYEVJNMLCMSPAAI6LQWK3KNHVTM) |
| DUSD demo dollar | [`CCNHRL7P3YWQR4CLKRDAULH22UBOMMEM5NCYAJG27YBF3XTQEX2J2KX3`](https://stellar.expert/explorer/testnet/contract/CCNHRL7P3YWQR4CLKRDAULH22UBOMMEM5NCYAJG27YBF3XTQEX2J2KX3) |

Every address is in [`contracts/deployments/testnet.json`](contracts/deployments/testnet.json).

## Proof it works on-chain

A full run on testnet ([`contracts/deployments/testnet-e2e.json`](contracts/deployments/testnet-e2e.json)). An OpenZeppelin smart account borrows against XLM and installs Ablate. Then the XLM price drops, and a key the account has never seen rescues it:

| Step | Transaction |
|---|---|
| Deploy smart account (stellar-accounts 0.8, Ed25519 owner) | [`db32b248…`](https://stellar.expert/explorer/testnet/tx/db32b2486e508dbd8cab068b84b01013c439e33c1f5649fcbb6d56f563bd6ec1) |
| Supply 5,000 XLM, borrow 750 DUSD (health 1.425) | [`5eff776d…`](https://stellar.expert/explorer/testnet/tx/5eff776d680b75e7faf8d7fb877aa5dd0e5ae55c25122be8bc0662d06166a3ed) |
| Install Ablate rule (trigger 1.20, target 1.40) | [`f96082cf…`](https://stellar.expert/explorer/testnet/tx/f96082cf95a2e6bcf942ac5abb50b2b0da1be8ae03e990315d7c851fb9a36f8d) |
| Approve a 500 DUSD rescue budget | [`687ac646…`](https://stellar.expert/explorer/testnet/tx/687ac64636ab839f3b7fa21b75786d4683bfa0a8c33dd4dad4fd52349aa2f63c) |
| XLM drops from $0.30 to $0.24 (health 1.140) | [`bbfa68f4…`](https://stellar.expert/explorer/testnet/tx/bbfa68f4e59d3f8ec632f5ed51f53140bcbe69f2ee56dfcae4de2543df603b12) |
| A stranger rescues: repays 139.29 DUSD, health back to 1.400 | [`10bde0a1…`](https://stellar.expert/explorer/testnet/tx/10bde0a171733e129f34072e79ec56578f47d902c84cd97875305ff55a49037c) |
| The keeper bot, unattended, after a second drop to $0.20: 1.167 → 1.400 | [`b8fb2648…`](https://stellar.expert/explorer/testnet/tx/b8fb2648f168e093f74e53d88f573a6c2eac40911e9b689aaa5b1366ef789fad) |

In the same run, the stranger also tried to borrow 100 DUSD to its own address through the Ablate rule. The account refused it with `#4105`.

## The problem

Blend is Stellar's main lending protocol. At the time of writing, DefiLlama listed Blend v2 at about $96M TVL with $12M borrowed (December 2026). A position is liquidated once its health factor falls below 1. Liquidators then buy the collateral at a discount through an auction, and the borrower absorbs the loss.

Most liquidations are a timing problem, not a solvency problem. The borrower often holds the stablecoins to repay but is asleep, travelling, or offline when the price moves. Today they have two options:

- stay online and react in time, or
- give a bot a key that can repay, but can also borrow, withdraw and transfer.

Ablate is a third option. The protection lives inside the account as a rule and a policy. Any keeper can trigger it, and none can abuse it.

## How it works

```
keeper ── guard.rescue(policy, pool, account, requests)
            │  reads positions, reserves and the pool's own SEP-40 prices
            │  refuses: healthy position, stale price, overshoot, borrow/withdraw
            ├─► policy.approve(account, pool, requests)      sha256(requests), this ledger only
            ├─► pool.submit_with_allowance(account, account, account, requests)
            │     └─► account.__check_auth  ── Ablate rule (no signers)
            │           └─► policy.enforce   ── call must match the approval; approval deleted
            │     └─► DUSD.transfer_from(pool, account → pool)   capped by the allowance
            └─ re-reads health: reverts unless it went up
```

1. **Arm.** The user's smart account adds one context rule: `CallContract(pool)`, **no signers**, with the Ablate policy attached. It also approves the pool to pull DUSD. That allowance is the total rescue budget.
2. **Watch.** Keepers poll each armed account's health factor. A keeper holds no key to the account, so anyone can run one and several can run at once.
3. **Fire.** Below the trigger, a keeper calls `guard.rescue`. The guard values the position exactly as Blend does: collateral is weighted down by `c_factor`, debt is weighted up by `1/l_factor`, and both use the pool's oracle. The guard projects the requested repay, refuses anything past the target, records a single-use approval in the policy, and calls the pool. The account's `__check_auth` runs the Ablate rule. The policy checks that the pool call matches the approval, then deletes the approval.

### Why a guard and a policy

Soroban forbids contract re-entrancy. A policy runs inside the account's `__check_auth`, while the pool is already on the call stack, so it cannot call back into the pool to read health. The guard therefore does all the reading before the pool call and leaves an approval that is bound to one request list (by hash), one account, one pool and one ledger. The policy only compares against that approval.

### Why the rule has no signers

In an OpenZeppelin smart account, a rule with policies defers entirely to its policies. With no signers, the account's authorization for this one kind of pool call is decided by the Ablate policy alone, so no key has to be shared with keepers. The user's passkey rule is untouched and remains the only way to borrow, withdraw or transfer.

## Guarantees

| A rescuer cannot | Enforced by |
|---|---|
| Borrow or withdraw | Policy and guard accept only `Repay` and `SupplyCollateral` (`#4106`, `#4206`) |
| Send funds to any other address | Policy requires `from`, `spender` and `to` to be the account itself (`#4105`) |
| Call any pool function other than `submit_with_allowance` | Policy (`#4104`) |
| Rescue a healthy position | Guard requires health below the trigger (`#4200`) |
| Over-repay to drain the wallet | Guard caps the projected health at target + 1% (`#4201`) |
| Skip the guard, or replay an approval | Policy requires a matching approval for this ledger and deletes it on use (`#4107`) |
| Rescue on an old price | Guard refuses prices older than 24 hours (`#4203`) |
| Spend more than the user agreed | The DUSD allowance caps the total across all rescues |
| Make health worse | Guard re-reads health after the pool call and reverts otherwise (`#4207`) |

Only the guard can write approvals; the policy is constructed with the guard's address. Removing the rule uninstalls the policy and clears any pending approval.

Trust assumptions: Ablate uses the pool's own oracle, so it is exactly as exposed to oracle error as Blend itself. A keeper chooses when to fire within the allowed window and pays the transaction fee.

## What is real and what is demo

| Real | Demo |
|---|---|
| Ablate guard and policy contracts | DUSD is a demo dollar issued by the deploy script |
| Blend v2 contracts (pool, factory, backstop, emitter, Comet), the published wasms from `blend-contract-sdk` 2.25.0, in our own instance | The price oracle is a demo SEP-40 contract whose admin sets prices, so a price drop can be shown on demand |
| OpenZeppelin smart account wasm `c514d35e…` (stellar-accounts 0.8.0), the exact build the Smart Account Kit deploys, with its WebAuthn and Ed25519 verifiers | The app's server pays fees for calls to the demo pool and token, because the public Smart Account Kit relayer refused them ("not allowlisted"). Wallet deployment still goes through that relayer |
| Passkey wallets through the Smart Account Kit; a keeper anyone can run | |

The guard reads everything from the pool it is given, including the pool's oracle, so the same contracts work against any Blend v2 pool.

## Repository layout

```
contracts/
  ablate-types/        shared types: Blend and SEP-40 interfaces, Ablate config, request hashing
  ablate-policy/       the smart-account policy (OpenZeppelin `Policy` trait)
  ablate-guard/        health math, quotes, rescue entry point
  mock-oracle/         demo SEP-40 oracle
  integration-tests/   real Blend v2 + OpenZeppelin smart-account wasms, real auth
  vendor/              Blend and OpenZeppelin wasms the tests and deploy script use
  scripts/deploy-testnet.sh
  deployments/         testnet addresses and the end-to-end proof
frontend/
  app/                 Next.js app: landing, /app, 404, API routes (oracle, rescue, relay)
  components/          UI
  lib/                 config, Soroban helpers, Ablate reads and rescue builder, wallet calls
  keeper/keeper.ts     the keeper bot
  scripts/e2e-testnet.ts   the on-chain end-to-end run above
```

## How to run

Prerequisites: Rust with the `wasm32v1-none` target, [stellar-cli](https://developers.stellar.org/docs/tools/cli) 30+, Node.js 22.12+, `jq`.

### Contracts

```bash
cd contracts
cargo test                    # 36 tests: unit tests plus integration tests on real Blend and OpenZeppelin wasms
stellar contract build        # guard ~16 KB, policy ~17 KB
```

The integration tests deploy Blend v2 and an OpenZeppelin smart account in the test environment, then rescue through real `__check_auth`, with no mocked auth on the rescue path. They also cover the refusal paths: healthy position, overshoot, borrow and withdraw, foreign recipient, pool call without approval, approval replay, stale price, invalid thresholds, a rule for the wrong contract, and uninstall.

### Deploy your own instance (optional)

The addresses above are already live. To deploy a fresh set:

```bash
cd contracts
./scripts/deploy-testnet.sh   # creates and funds ablate-admin / ablate-treasury identities, deploys everything
```

The script resumes where it stopped if a step fails. It writes `deployments/testnet.json` and copies it to `frontend/lib/`.

### App

```bash
cd frontend
npm install
cp .env.example .env.local    # set ORACLE_ADMIN_SECRET to enable the demo price buttons
npm run dev                   # http://localhost:3000
```

In the app:
1. Create a passkey wallet. It is funded with testnet XLM automatically.
2. Supply XLM and borrow DUSD.
3. Arm Ablate. This takes two passkey prompts: the rule, then the allowance.
4. Press a price button. With auto keeper on, the page asks the server to run a keeper pass as soon as health drops below the trigger, and the rescue appears in the activity feed.

### Keeper

```bash
cd frontend
npm run keeper                # finds armed accounts from policy events and rescues any below trigger
npm run keeper -- --once      # one pass
```

The keeper uses a friendbot-funded throwaway key unless `KEEPER_SECRET` is set. If it also has `ORACLE_ADMIN_SECRET`, it refreshes the demo oracle every few hours, because Blend refuses prices older than 24 hours.

### End-to-end run on testnet

```bash
cd frontend
ORACLE_ADMIN_SECRET=$(stellar keys show ablate-admin) npm run e2e
```

This repeats the proof run above with fresh keys, prints every transaction, and updates `contracts/deployments/testnet-e2e.json`.

## Who it is for

Blend borrowers anywhere: XLM, USDC and EURC markets serve users across Latin America, Africa, Europe and Asia, often on mobile and often away from a screen when prices move. First targets:

- Blend's existing borrowers, through a "protect this position" entry point in wallets that already use the Smart Account Kit;
- treasury desks and DAOs that borrow against XLM and cannot watch a position around the clock.

## Next

- Mainnet: point the guard at production Blend pools after an external review.
- Flash-loan deleverage: rescue by selling a slice of collateral, for users who hold no stablecoin reserve.
- Keeper tips: an optional per-rescue tip paid from the budget, so public keepers are paid for their gas.
- Multi-reserve positions: choose the cheapest repay or top-up across reserves.

## Credits

Blend v2 wasms and the test fixture design come from [`blend-contract-sdk`](https://crates.io/crates/blend-contract-sdk) (MIT). The smart account, verifiers and `Policy` interface are OpenZeppelin [stellar-accounts](https://crates.io/crates/stellar-accounts) (MIT). Passkey wallets use the [Smart Account Kit](https://github.com/stellar/smart-account-kit).

MIT licensed.
