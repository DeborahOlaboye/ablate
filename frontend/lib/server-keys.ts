import "server-only";
import { Keypair } from "@stellar/stellar-sdk";
import { fundWithFriendbot } from "./soroban";

let payer: Promise<Keypair> | null = null;

/**
 * The key this server pays transaction fees with: for keeper rescues and for
 * sponsoring the app's already-authorized calls. It has no rights over any
 * account; a throwaway testnet key is enough.
 */
export function feePayer(): Promise<Keypair> {
  if (!payer) {
    payer = (async () => {
      if (process.env.FEE_PAYER_SECRET) return Keypair.fromSecret(process.env.FEE_PAYER_SECRET);
      const kp = Keypair.random();
      await fundWithFriendbot(kp.publicKey());
      return kp;
    })().catch((e) => {
      payer = null;
      throw e;
    });
  }
  return payer;
}

/** Admin of the demo price oracle. Only the demo price controls use it. */
export function oracleAdmin(): Keypair | null {
  const secret = process.env.ORACLE_ADMIN_SECRET;
  return secret ? Keypair.fromSecret(secret) : null;
}
