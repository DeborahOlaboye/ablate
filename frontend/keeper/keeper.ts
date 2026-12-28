/**
 * Ablate keeper.
 *
 * Watches every smart account that installed Ablate on the demo Blend pool
 * and rescues any position whose health factor falls below its trigger. The
 * keeper holds no authority over the accounts it watches: it submits
 * `guard.rescue` from its own throwaway key, and the guard and policy decide
 * whether the rescue is allowed. Anyone can run one; several can run at once.
 *
 *   npm run keeper                       # watch and rescue
 *   KEEPER_SECRET=S... npm run keeper    # use a fixed fee-paying key
 *   ORACLE_ADMIN_SECRET=S... npm run keeper
 *       # demo only: also refresh the mock oracle so Blend never sees a
 *       # stale price (Blend refuses prices older than 24 hours)
 */
import { Keypair, Operation, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { DUSD, GUARD, NETWORK, ORACLE, POLICY, XLM, explainError } from "../lib/config";
import {
  formatAmount,
  formatHf,
  quoteRepay,
  readAllowance,
  readBalance,
  readConfig,
  readHealth,
  repayRequest,
  rescue,
} from "../lib/ablate";
import { addr, fundWithFriendbot, i128, prepare, read, server, submit, variant, vec } from "../lib/soroban";

const POLL_MS = Number(process.env.KEEPER_POLL_MS ?? 15_000);
/** How far back to look for installs on start (RPC keeps about 7 days). */
const LOOKBACK_LEDGERS = Number(process.env.KEEPER_LOOKBACK_LEDGERS ?? 100_000);
/** Refresh demo oracle prices when older than this. */
const PRICE_REFRESH_SECONDS = 6 * 60 * 60;

type Log = Record<string, unknown>;
const log = (event: string, fields: Log = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Accounts that installed Ablate, discovered from policy events. */
const watched = new Set<string>();
let cursor: string | undefined;
let startLedger: number | undefined;

function topicNames(topics: xdr.ScVal[]): string[] {
  return topics.map((t) => {
    try {
      return String(scValToNative(t));
    } catch {
      return "";
    }
  });
}

/** Ledger a getEvents cursor points at (the TOID's upper 32 bits). */
function cursorLedger(c: string): number {
  return Number(BigInt(c.split("-")[0]) >> 32n);
}

/**
 * Pages through policy events until caught up. The RPC scans a bounded
 * window of ledgers per call, so an empty page does not mean "done".
 */
async function discover(): Promise<void> {
  for (let page = 0; page < 50; page++) {
    const latest = (await server.getLatestLedger()).sequence;
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [POLICY] }];
    let res: rpc.Api.GetEventsResponse;
    try {
      res = await server.getEvents(
        cursor
          ? { cursor, filters, limit: 200 }
          : { startLedger: startLedger ?? Math.max(1, latest - LOOKBACK_LEDGERS), filters, limit: 200 },
      );
    } catch (e) {
      // Start ledger outside the RPC's retention window: restart from its oldest ledger.
      const match = String(e).match(/ledger range: (\d+)/);
      if (!cursor && match && startLedger !== Number(match[1])) {
        startLedger = Number(match[1]);
        continue;
      }
      throw e;
    }
    for (const ev of res.events) {
      const [name, account] = topicNames(ev.topic);
      if (name === "ablate_installed" && account) {
        if (!watched.has(account)) log("watching", { account, ledger: ev.ledger });
        watched.add(account);
      }
      if (name === "ablate_uninstalled" && account) {
        watched.delete(account);
        log("unwatching", { account, ledger: ev.ledger });
      }
    }
    cursor = res.cursor;
    if (!cursor || cursorLedger(cursor) >= res.latestLedger) return;
  }
}

async function check(keeper: Keypair, account: string): Promise<void> {
  const config = await readConfig(account);
  if (!config) {
    watched.delete(account);
    return;
  }
  const health = await readHealth(account);
  if (health.hf >= BigInt(config.trigger_hf)) {
    return;
  }
  const amount = await quoteRepay(account);
  if (amount <= 0n) return;
  const [allowance, balance] = await Promise.all([readAllowance(account), readBalance(DUSD, account)]);
  const affordable = [amount, allowance, balance].reduce((a, b) => (b < a ? b : a));
  if (affordable <= 0n) {
    log("budget_exhausted", { account, hf: formatHf(health.hf), allowance, balance });
    return;
  }
  log("rescuing", {
    account,
    hf: formatHf(health.hf),
    trigger: formatHf(config.trigger_hf),
    repay: formatAmount(affordable),
    partial: affordable < amount,
  });
  try {
    const sent = await rescue(keeper, account, config.rule_id, repayRequest(affordable));
    const report = sent.returnValue as { pre_hf: bigint; post_hf: bigint };
    log("rescued", {
      account,
      from: formatHf(report.pre_hf),
      to: formatHf(report.post_hf),
      tx: `${NETWORK.explorer}/tx/${sent.hash}`,
    });
  } catch (e) {
    // Another keeper may have rescued first; the next poll re-reads health.
    log("rescue_failed", { account, reason: explainError(String(e)).split("\n")[0] });
  }
}

async function refreshOracle(admin: Keypair): Promise<void> {
  const xlm = await read<{ price: bigint; timestamp: bigint } | undefined>(ORACLE, "lastprice", [variant("Stellar", addr(XLM))]);
  const dusd = await read<{ price: bigint; timestamp: bigint } | undefined>(ORACLE, "lastprice", [variant("Stellar", addr(DUSD))]);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const oldest = [xlm, dusd].reduce((m, p) => (p && p.timestamp < m ? p.timestamp : m), now);
  if (xlm && dusd && now - oldest < BigInt(PRICE_REFRESH_SECONDS)) return;
  const prices = vec([
    vec([variant("Stellar", addr(XLM)), i128(xlm?.price ?? 3_000_000n)]),
    vec([variant("Stellar", addr(DUSD)), i128(dusd?.price ?? 10_000_000n)]),
  ]);
  const sent = await submit(admin, await prepare(admin, Operation.invokeContractFunction({
    contract: ORACLE,
    function: "set_prices",
    args: [prices],
  })));
  log("oracle_refreshed", { tx: sent.hash });
}

async function main() {
  const keeper = process.env.KEEPER_SECRET ? Keypair.fromSecret(process.env.KEEPER_SECRET) : Keypair.random();
  if (!process.env.KEEPER_SECRET) {
    await fundWithFriendbot(keeper.publicKey());
  }
  const admin = process.env.ORACLE_ADMIN_SECRET ? Keypair.fromSecret(process.env.ORACLE_ADMIN_SECRET) : null;
  log("started", { keeper: keeper.publicKey(), guard: GUARD, policy: POLICY, pollMs: POLL_MS, oracleHeartbeat: !!admin });

  const once = process.argv.includes("--once");
  for (;;) {
    try {
      if (admin) await refreshOracle(admin);
      await discover();
      for (const account of watched) {
        await check(keeper, account).catch((e) => log("check_failed", { account, reason: String(e).split("\n")[0] }));
      }
    } catch (e) {
      log("loop_error", { reason: String(e).split("\n")[0] });
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  log("stopped", { watched: watched.size });
}

main();
