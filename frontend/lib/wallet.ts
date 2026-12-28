"use client";

import { contract, type xdr } from "@stellar/stellar-sdk";
import {
  IndexedDBStorage,
  SmartAccountKit,
  createCallContractContext,
  type TransactionResult,
} from "smart-account-kit";
import { DUSD, NETWORK, POLICY, POOL, REQUEST, SMART_ACCOUNT, XLM } from "./config";
import { ablateParamsScVal, requestsScVal, type BlendRequest } from "./ablate";
import { addr, i128, latestLedger, u32 } from "./soroban";

let kit: SmartAccountKit | null = null;

/** One Smart Account Kit per tab: passkey wallet, fee-sponsored through the SDF relayer. */
export function getKit(): SmartAccountKit {
  if (!kit) {
    kit = new SmartAccountKit({
      rpcUrl: NETWORK.rpcUrl,
      networkPassphrase: NETWORK.passphrase,
      accountWasmHash: SMART_ACCOUNT.wasmHash,
      webauthnVerifierAddress: SMART_ACCOUNT.webauthnVerifier,
      ed25519VerifierAddress: SMART_ACCOUNT.ed25519Verifier,
      // Same-origin route that forwards to SMART_ACCOUNT.relayerUrl.
      relayerUrl: `${window.location.origin}/api/relay`,
      rpName: "Ablate",
      storage: new IndexedDBStorage(),
    });
  }
  return kit;
}

export class TxFailed extends Error {}

function unwrap(result: TransactionResult): string {
  if (!result.success) {
    throw new TxFailed(result.error.message);
  }
  return result.hash;
}

/** A contract call with raw ScVal arguments, ready for the kit to sign. */
function call(contractId: string, method: string, args: xdr.ScVal[]) {
  return contract.AssembledTransaction.build({
    contractId,
    method,
    args,
    networkPassphrase: NETWORK.passphrase,
    rpcUrl: NETWORK.rpcUrl,
    parseResultXdr: (v) => v,
  });
}

/** Supply XLM collateral and borrow DUSD in one Blend submit. */
export async function openPosition(account: string, collateral: bigint, borrow: bigint): Promise<string> {
  const requests: BlendRequest[] = [{ address: XLM, amount: collateral, request_type: REQUEST.supplyCollateral }];
  if (borrow > 0n) requests.push({ address: DUSD, amount: borrow, request_type: REQUEST.borrow });
  const tx = await call(POOL, "submit", [addr(account), addr(account), addr(account), requestsScVal(requests)]);
  return unwrap(await getKit().signAndSubmit(tx));
}

/** Repay DUSD from the wallet (a normal, user-signed repay). */
export async function repay(account: string, amount: bigint): Promise<string> {
  const requests: BlendRequest[] = [{ address: DUSD, amount, request_type: REQUEST.repay }];
  const tx = await call(POOL, "submit", [addr(account), addr(account), addr(account), requestsScVal(requests)]);
  return unwrap(await getKit().signAndSubmit(tx));
}

/**
 * Arms Ablate: a CallContract(pool) rule with no signers and the Ablate
 * policy. Returns the transaction hash.
 */
export async function installRule(triggerHf: number, targetHf: number): Promise<string> {
  const k = getKit();
  const tx = await k.rules.add(
    createCallContractContext(POOL),
    "Ablate",
    [],
    new Map<string, unknown>([[POLICY, ablateParamsScVal(triggerHf, targetHf)]]),
  );
  return unwrap(await k.signAndSubmitAdmin(tx));
}

/** Removes the Ablate rule; the policy uninstalls itself with it. */
export async function removeRule(ruleId: number): Promise<string> {
  const k = getKit();
  const tx = await k.rules.remove(ruleId);
  return unwrap(await k.signAndSubmitAdmin(tx));
}

/** Sets the DUSD allowance the pool may pull for rescues. */
export async function setBudget(account: string, amount: bigint): Promise<string> {
  // Allowances live up to about 180 days on Stellar; ask for roughly 120.
  const expiration = (await latestLedger()) + 2_000_000;
  const tx = await call(DUSD, "approve", [addr(account), addr(POOL), i128(amount), u32(expiration)]);
  return unwrap(await getKit().signAndSubmit(tx));
}
