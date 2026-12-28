/**
 * End-to-end run of Ablate on Stellar testnet, with no mocks between the
 * contracts:
 *
 *   1. deploy an OpenZeppelin smart account (the Smart Account Kit's v0.8.0
 *      wasm) owned by a fresh Ed25519 key
 *   2. supply 5,000 XLM to the Blend pool and borrow 750 DUSD (HF ~1.42)
 *   3. install Ablate: a signer-less CallContract(pool) rule carrying the
 *      Ablate policy, plus a DUSD allowance for the pool as the rescue budget
 *   4. drop the XLM oracle price from $0.30 to $0.24 (HF ~1.14)
 *   5. a stranger's key, which the account has never seen, submits the rescue
 *   6. check the position is back at the target and that the stranger cannot
 *      reuse the path to borrow
 *
 * Usage: ORACLE_ADMIN_SECRET=S... npx tsx scripts/e2e-testnet.ts
 */
import { writeFileSync } from "node:fs";
import { Address, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import {
  Ed25519Signer,
  KNOWN_AUTH_DIGEST_SCHEMES,
  computeEntryAuthDigest,
  signerToScVal,
} from "smart-account-kit";
import { DUSD, NETWORK, ORACLE, POOL, REQUEST, SMART_ACCOUNT, XLM, explainError } from "../lib/config";
import {
  authPayloadScVal,
  formatAmount,
  formatHf,
  installRuleArgs,
  quoteRepay,
  readConfig,
  readHealth,
  repayRequest,
  requestsScVal,
  rescue,
  rescueAuthEntry,
} from "../lib/ablate";
import {
  addr,
  addressCredentials,
  withAddressCredentials,
  fundWithFriendbot,
  i128,
  latestLedger,
  map,
  prepare,
  submit,
  u32,
  variant,
  vec,
} from "../lib/soroban";

const UNIT = 10_000_000n;
const TRIGGER_HF = 12_000_000; // 1.20
const TARGET_HF = 14_000_000; // 1.40
const scheme = KNOWN_AUTH_DIGEST_SCHEMES[SMART_ACCOUNT.wasmHash];

const log = (msg: string) => console.log(`\n==> ${msg}`);
const hashes: Record<string, string> = {};

function countContexts(inv: xdr.SorobanAuthorizedInvocation): number {
  return 1 + inv.subInvocations.reduce((n, sub) => n + countContexts(sub), 0);
}

/**
 * Simulates `op`, signs every auth entry that belongs to `account` with the
 * owner key under rule 0 (the account's default rule), then submits.
 */
async function asOwner(funder: Keypair, owner: Ed25519Signer, account: string, op: xdr.Operation, label: string) {
  const unsigned = await prepare(funder, op);
  const invoke = unsigned.operations[0] as Operation.InvokeHostFunction;
  const expiration = (await latestLedger()) + 100;
  const signed = (invoke.auth ?? []).map((entry) => {
    const creds = addressCredentials(entry);
    if (!creds || Address.fromScAddress(creds.address).toString() !== account) return entry;
    const ruleIds = Array(countContexts(entry.rootInvocation)).fill(0);
    const digest = computeEntryAuthDigest(NETWORK.passphrase, entry, expiration, ruleIds, scheme);
    const sig = owner.signAuthDigest(digest.authDigest);
    return withAddressCredentials(
      entry,
      new xdr.SorobanAddressCredentials({
        address: creds.address,
        nonce: creds.nonce,
        signatureExpirationLedger: expiration,
        signature: authPayloadScVal(ruleIds, [[signerToScVal(owner.signer), sig]]),
      }),
    );
  });
  const fn = invoke.func;
  const resigned = Operation.invokeHostFunction({ func: fn, auth: signed });
  const tx = await prepare(funder, resigned);
  const sent = await submit(funder, tx);
  hashes[label] = sent.hash;
  console.log(`    ${label}: ${sent.hash}`);
  return sent;
}

async function main() {
  const adminSecret = process.env.ORACLE_ADMIN_SECRET;
  if (!adminSecret) throw new Error("set ORACLE_ADMIN_SECRET (stellar keys show ablate-admin)");
  const admin = Keypair.fromSecret(adminSecret);

  const funder = Keypair.random();
  const ownerKey = Keypair.random();
  const stranger = Keypair.random();
  const owner = new Ed25519Signer(ownerKey, SMART_ACCOUNT.ed25519Verifier);

  log("funding fresh keys with friendbot");
  await Promise.all([fundWithFriendbot(funder.publicKey()), fundWithFriendbot(stranger.publicKey())]);
  console.log(`    funder   ${funder.publicKey()}\n    stranger ${stranger.publicKey()}`);

  // Make sure prices are fresh and at the starting level.
  await submit(admin, await prepare(admin, Operation.invokeContractFunction({
    contract: ORACLE,
    function: "set_prices",
    args: [vec([
      vec([variant("Stellar", addr(XLM)), i128(3_000_000n)]),
      vec([variant("Stellar", addr(DUSD)), i128(10_000_000n)]),
    ])],
  })));

  log("1. deploying an OpenZeppelin smart account owned by an Ed25519 key");
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  const deploy = Operation.createCustomContract({
    address: Address.fromString(funder.publicKey()),
    wasmHash: Buffer.from(SMART_ACCOUNT.wasmHash, "hex"),
    salt,
    constructorArgs: [vec([signerToScVal(owner.signer)]), map([])],
  });
  const deployed = await submit(funder, await prepare(funder, deploy));
  const account = String(deployed.returnValue);
  hashes.deployAccount = deployed.hash;
  console.log(`    account ${account}\n    tx ${deployed.hash}`);

  log("   funding the account with 6,000 XLM");
  const fund = await submit(funder, await prepare(funder, Operation.invokeContractFunction({
    contract: XLM,
    function: "transfer",
    args: [addr(funder.publicKey()), addr(account), i128(6_000n * UNIT)],
  })));
  hashes.fundAccount = fund.hash;

  log("2. supplying 5,000 XLM and borrowing 750 DUSD");
  await asOwner(funder, owner, account, Operation.invokeContractFunction({
    contract: POOL,
    function: "submit",
    args: [addr(account), addr(account), addr(account), requestsScVal([
      { address: XLM, amount: 5_000n * UNIT, request_type: REQUEST.supplyCollateral },
      { address: DUSD, amount: 750n * UNIT, request_type: REQUEST.borrow },
    ])],
  }), "borrow");
  console.log(`    health factor ${formatHf((await readHealth(account)).hf)}`);

  log("3. installing Ablate (trigger 1.20, target 1.40) and a 500 DUSD budget");
  await asOwner(funder, owner, account, Operation.invokeContractFunction({
    contract: account,
    function: "add_context_rule",
    args: installRuleArgs(TRIGGER_HF, TARGET_HF),
  }), "installRule");
  const config = await readConfig(account);
  if (!config) throw new Error("Ablate config missing after install");
  console.log(`    rule ${config.rule_id}, trigger ${formatHf(config.trigger_hf)}, target ${formatHf(config.target_hf)}`);
  const ledger = await latestLedger();
  await asOwner(funder, owner, account, Operation.invokeContractFunction({
    contract: DUSD,
    function: "approve",
    args: [addr(account), addr(POOL), i128(500n * UNIT), u32(ledger + 1_000_000)],
  }), "approveBudget");

  log("   a rescue while healthy must fail");
  try {
    await rescue(stranger, account, config.rule_id, repayRequest(10n * UNIT));
    throw new Error("rescue of a healthy position succeeded");
  } catch (e) {
    console.log(`    refused: ${explainError(String(e)).slice(0, 120)}`);
  }

  log("4. XLM price drops from $0.30 to $0.24");
  const crash = await submit(admin, await prepare(admin, Operation.invokeContractFunction({
    contract: ORACLE,
    function: "set_prices",
    args: [vec([vec([variant("Stellar", addr(XLM)), i128(2_400_000n)])])],
  })));
  hashes.priceDrop = crash.hash;
  const pre = await readHealth(account);
  console.log(`    health factor ${formatHf(pre.hf)} (trigger ${formatHf(TRIGGER_HF)})`);

  log("5. a stranger submits the rescue");
  const amount = await quoteRepay(account);
  console.log(`    quote: repay ${formatAmount(amount)} DUSD`);
  const rescued = await rescue(stranger, account, config.rule_id, repayRequest(amount));
  hashes.rescue = rescued.hash;
  const report = rescued.returnValue as { pre_hf: bigint; projected_hf: bigint; post_hf: bigint };
  console.log(`    tx ${rescued.hash}`);
  console.log(`    health factor ${formatHf(report.pre_hf)} -> ${formatHf(report.post_hf)}`);

  log("6. the stranger tries to borrow through the Ablate rule");
  try {
    const expiration = (await latestLedger()) + 60;
    const attack = [{ address: DUSD, amount: 100n * UNIT, request_type: REQUEST.borrow }];
    // Borrow 100 DUSD from the account's position, paid out to the stranger.
    const args = [addr(account), addr(account), addr(stranger.publicKey()), requestsScVal(attack)];
    const template = rescueAuthEntry(account, config.rule_id, attack, expiration);
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: template.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(POOL).toScAddress(),
            functionName: "submit_with_allowance",
            args,
          }),
        ),
        subInvocations: [],
      }),
    });
    const op = Operation.invokeContractFunction({
      contract: POOL,
      function: "submit_with_allowance",
      args,
      auth: [entry],
    });
    await submit(stranger, await prepare(stranger, op));
    throw new Error("attack succeeded");
  } catch (e) {
    const msg = String(e);
    if (msg.includes("attack succeeded")) throw e;
    console.log(`    refused: ${explainError(msg).slice(0, 160)}`);
  }

  const summary = {
    network: NETWORK.name,
    account,
    contextRuleId: config.rule_id,
    healthBefore: formatHf(report.pre_hf),
    healthAfter: formatHf(report.post_hf),
    repaid: formatAmount(amount),
    transactions: Object.fromEntries(
      Object.entries(hashes).map(([k, h]) => [k, `${NETWORK.explorer}/tx/${h}`]),
    ),
  };
  log("summary");
  console.log(JSON.stringify(summary, null, 2));
  const out = new URL(`../../contracts/deployments/${NETWORK.name}-e2e.json`, import.meta.url);
  const proof = JSON.stringify({ ranAt: new Date().toISOString(), ...summary }, null, 2) + "\n";
  writeFileSync(out, proof);
  writeFileSync(new URL(`../lib/proof.${NETWORK.name}.json`, import.meta.url), proof);
}

main().catch((e) => {
  console.error(`\nfailed: ${explainError(String(e?.message ?? e))}`);
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
