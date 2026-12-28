import { rpc, scValToNative } from "@stellar/stellar-sdk";
import { GUARD, POLICY } from "./config";
import { formatHf } from "./ablate";
import { addr, server } from "./soroban";

export interface Activity {
  id: string;
  ledger: number;
  at: string;
  txHash: string;
  title: string;
  detail: string;
  tone: "ember" | "cool" | "dust";
}

const DAY_LEDGERS = 17_280;

function cursorLedger(c: string): number {
  return Number(BigInt(c.split("-")[0]) >> 32n);
}

function describe(name: string, value: Record<string, unknown>): Pick<Activity, "title" | "detail" | "tone"> | null {
  switch (name) {
    case "ablate_installed":
      return {
        title: "Ablate armed",
        detail: `rule ${value.context_rule_id}, trigger ${formatHf(value.trigger_hf as number)}, target ${formatHf(value.target_hf as number)}`,
        tone: "cool",
      };
    case "ablate_thresholds_updated":
      return {
        title: "Thresholds updated",
        detail: `trigger ${formatHf(value.trigger_hf as number)}, target ${formatHf(value.target_hf as number)}`,
        tone: "dust",
      };
    case "ablate_uninstalled":
      return { title: "Ablate disarmed", detail: `rule ${value.context_rule_id} removed`, tone: "dust" };
    case "rescued":
      return {
        title: "Rescued",
        detail: `health ${formatHf(value.pre_hf as bigint)} → ${formatHf(value.post_hf as bigint)}`,
        tone: "ember",
      };
    default:
      return null;
  }
}

/**
 * Ablate events for one account over the last day, newest first. Pages
 * through the RPC's scan windows until it reaches the latest ledger.
 */
export async function loadActivity(account: string, lookbackLedgers = DAY_LEDGERS): Promise<Activity[]> {
  const latest = (await server.getLatestLedger()).sequence;
  const filters: rpc.Api.EventFilter[] = [
    { type: "contract", contractIds: [POLICY, GUARD], topics: [["*", addr(account).toXdr("base64"), "*"]] },
  ];
  const out: Activity[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const res = await server.getEvents(
      cursor ? { cursor, filters, limit: 100 } : { startLedger: Math.max(1, latest - lookbackLedgers), filters, limit: 100 },
    );
    for (const ev of res.events) {
      const name = String(scValToNative(ev.topic[0]));
      const d = describe(name, scValToNative(ev.value) as Record<string, unknown>);
      if (!d) continue;
      out.push({ id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, txHash: ev.txHash, ...d });
    }
    cursor = res.cursor;
    if (!cursor || cursorLedger(cursor) >= res.latestLedger) break;
  }
  return out.reverse();
}
