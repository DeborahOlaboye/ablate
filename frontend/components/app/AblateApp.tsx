"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DUSD, NETWORK, XLM, explainError } from "@/lib/config";
import {
  NO_DEBT,
  formatAmount,
  formatHf,
  readAllowance,
  readBalance,
  readConfig,
  readHealth,
  readPosition,
  readXlmPrice,
  type AblateConfig,
  type Health,
  type Position,
} from "@/lib/ablate";
import { loadActivity, type Activity } from "@/lib/activity";
import { getKit, installRule, openPosition, removeRule, repay, setBudget } from "@/lib/wallet";

const XLM_C = 0.75; // collateral factor of the demo XLM reserve
const DUSD_L = 0.95; // liability factor of the demo DUSD reserve

interface Snapshot {
  xlm: bigint;
  dusd: bigint;
  health: Health;
  position: Position;
  config: AblateConfig | null;
  allowance: bigint;
  price: number | null;
  /** Seconds since the oracle price was set, at the time of this read. */
  priceAge: number | null;
}

interface Notice {
  tone: "ok" | "err" | "info";
  text: string;
  hash?: string;
}

const toUnits = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? BigInt(Math.round(n * 1e7)) : 0n;
};
const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;

export default function AblateApp() {
  const [account, setAccount] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [autoKeeper, setAutoKeeper] = useState(true);
  const lastAutoRun = useRef(0);

  // Restore a stored passkey session silently.
  useEffect(() => {
    getKit()
      .connectWallet()
      .then((r) => r && setAccount(r.contractId))
      .catch(() => undefined)
      .finally(() => setBooting(false));
  }, []);

  const refresh = useCallback(async () => {
    if (!account) return;
    try {
      const [xlm, dusd, health, position, config, allowance, price] = await Promise.all([
        readBalance(XLM, account),
        readBalance(DUSD, account),
        readHealth(account),
        readPosition(account),
        readConfig(account),
        readAllowance(account),
        readXlmPrice(),
      ]);
      const priceAge = price ? Math.max(0, Math.round(Date.now() / 1000 - price.timestamp)) : null;
      setSnap({ xlm, dusd, health, position, config, allowance, price: price?.price ?? null, priceAge });
    } catch {
      // Transient RPC failure: keep the last snapshot.
    }
  }, [account]);

  const refreshActivity = useCallback(async () => {
    if (!account) return;
    try {
      setActivity(await loadActivity(account));
    } catch {
      // ignore
    }
  }, [account]);

  useEffect(() => {
    if (!account) return;
    const first = setTimeout(() => {
      refresh();
      refreshActivity();
    }, 0);
    const a = setInterval(refresh, 6000);
    const b = setInterval(refreshActivity, 20000);
    return () => {
      clearTimeout(first);
      clearInterval(a);
      clearInterval(b);
    };
  }, [account, refresh, refreshActivity]);

  const run = async (label: string, fn: () => Promise<string | void>, ok: string) => {
    setBusy(label);
    setNotice({ tone: "info", text: `${label}…` });
    try {
      const hash = await fn();
      setNotice({ tone: "ok", text: ok, hash: hash || undefined });
      await refresh();
      refreshActivity();
    } catch (e) {
      setNotice({ tone: "err", text: explainError(e instanceof Error ? e.message : String(e)).split("\n")[0] });
    } finally {
      setBusy(null);
    }
  };

  const keeperPass = () =>
    run(
      "Keeper pass: checking health and rescuing",
      async () => {
        const res = await fetch("/api/rescue", { method: "POST", body: JSON.stringify({ account }) });
        const body = await res.json();
        if (body.status === "rescued") return body.hash as string;
        if (body.status === "healthy") throw new Error(`Nothing to do: health ${body.hf} is above trigger ${body.trigger}.`);
        if (body.status === "not_installed") throw new Error("Ablate is not armed on this account.");
        if (body.status === "budget_exhausted") throw new Error("The rescue budget or wallet balance is used up.");
        throw new Error(body.error ?? "keeper pass failed");
      },
      "Rescued by a keeper with no rights over your account.",
    );

  // Auto keeper: once the position is below its trigger, run a pass (at most every 20s).
  const belowTrigger =
    !!snap?.config && snap.position.debt > 0n && snap.health.hf < BigInt(snap.config.trigger_hf);
  useEffect(() => {
    if (!autoKeeper || !belowTrigger || busy || Date.now() - lastAutoRun.current < 20_000) return;
    const t = setTimeout(() => {
      lastAutoRun.current = Date.now();
      keeperPass();
    }, 1500);
    return () => clearTimeout(t);
    // keeperPass is recreated each render; the conditions above gate it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoKeeper, belowTrigger, busy]);

  if (booting) {
    return <Shell><p className="text-dust">Looking for a saved wallet…</p></Shell>;
  }

  if (!account) {
    return (
      <Shell>
        <WalletGate
          busy={busy}
          onCreate={() =>
            run(
              "Creating your passkey wallet",
              async () => {
                const r = await getKit().createWallet("Ablate", "Ablate demo", {
                  autoSubmit: true,
                  autoFund: true,
                  nativeTokenContract: XLM,
                });
                if (r.submitResult && !r.submitResult.success) throw new Error(r.submitResult.error.message);
                setAccount(r.contractId);
              },
              "Wallet created and funded with testnet XLM.",
            )
          }
          onConnect={() =>
            run(
              "Connecting",
              async () => {
                const r = await getKit().connectWallet({ prompt: true });
                if (!r) throw new Error("No wallet found for that passkey.");
                setAccount(r.contractId);
              },
              "Connected.",
            )
          }
        />
        <NoticeBar notice={notice} />
      </Shell>
    );
  }

  const hasDebt = !!snap && snap.position.debt > 0n;
  return (
    <Shell>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-[0.2em] text-dust">Smart account</p>
          <a href={`${NETWORK.explorer}/contract/${account}`} className="num text-sm text-bone hover:text-glow">
            {account}
          </a>
        </div>
        <div className="flex items-center gap-6">
          <Balance label="XLM" value={snap?.xlm} />
          <Balance label="DUSD" value={snap?.dusd} />
          <button
            className="text-sm text-smoke hover:text-bone"
            onClick={async () => {
              await getKit().disconnect();
              setAccount(null);
              setSnap(null);
            }}
          >
            Disconnect
          </button>
        </div>
      </div>

      <NoticeBar notice={notice} />

      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <div className="space-y-6">
          <PositionCard snap={snap} />
          {snap && !hasDebt && (
            <OpenPositionCard
              busy={busy}
              price={snap.price}
              xlmBalance={snap.xlm}
              onOpen={(c, b) => run("Opening position", () => openPosition(account, c, b), "Position opened.")}
            />
          )}
          {snap && hasDebt && (
            <ArmCard
              snap={snap}
              busy={busy}
              onArm={(trigger, target, budget) =>
                run(
                  "Arming Ablate (two passkey prompts)",
                  async () => {
                    await installRule(trigger, target);
                    return setBudget(account, budget);
                  },
                  "Ablate armed. Keepers can now rescue this position, and only rescue it.",
                )
              }
              onBudget={(budget) => run("Updating budget", () => setBudget(account, budget), "Rescue budget updated.")}
              onDisarm={(ruleId) => run("Disarming", () => removeRule(ruleId), "Ablate removed from this account.")}
              onRepay={(amount) => run("Repaying", () => repay(account, amount), "Repaid.")}
            />
          )}
        </div>
        <div className="space-y-6">
          <DemoCard
            snap={snap}
            busy={busy}
            onPrice={(p) =>
              run(
                `Setting XLM to $${p.toFixed(2)}`,
                async () => {
                  const res = await fetch("/api/oracle", { method: "POST", body: JSON.stringify({ price: p }) });
                  const body = await res.json();
                  if (!res.ok) throw new Error(body.error ?? "price update failed");
                  return body.hash as string;
                },
                `Oracle now prices XLM at $${p.toFixed(2)}.`,
              )
            }
            onKeeper={keeperPass}
            autoKeeper={autoKeeper}
            onAutoKeeper={setAutoKeeper}
          />
          <ActivityCard items={activity} />
        </div>
      </div>
    </Shell>
  );
}

// ---------------------------------------------------------------------------

function Shell({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto max-w-6xl px-5 py-10">{children}</main>;
}

function Card({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-seam bg-soot p-6">
      <div className="mb-5 flex items-center justify-between gap-3">
        <h2 className="text-xs uppercase tracking-[0.2em] text-dust">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Balance({ label, value }: { label: string; value?: bigint }) {
  return (
    <div className="text-right">
      <div className="text-[11px] uppercase tracking-wider text-smoke">{label}</div>
      <div className="num text-sm">{value === undefined ? "…" : formatAmount(value)}</div>
    </div>
  );
}

function Button({
  children,
  onClick,
  disabled,
  tone = "ember",
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone?: "ember" | "ghost";
}) {
  const base = "rounded-md px-4 py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-40";
  const look = tone === "ember" ? "bg-ember text-char hover:bg-glow" : "border border-seam text-bone hover:border-dust";
  return (
    <button className={`${base} ${look}`} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

function Field({ label, value, onChange, suffix, hint }: { label: string; value: string; onChange: (v: string) => void; suffix: string; hint?: string }) {
  return (
    <label className="block">
      <span className="text-xs text-dust">{label}</span>
      <div className="mt-1.5 flex items-center rounded-md border border-seam bg-char focus-within:border-dust">
        <input
          className="num w-full bg-transparent px-3 py-2.5 text-bone outline-none"
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="pr-3 text-xs text-smoke">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-xs text-smoke">{hint}</span>}
    </label>
  );
}

function NoticeBar({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  const tone =
    notice.tone === "err" ? "border-alarm/40 text-alarm" : notice.tone === "ok" ? "border-cool/40 text-cool" : "border-seam text-dust";
  return (
    <div className={`mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-char px-4 py-3 text-sm ${tone}`}>
      <span className={notice.tone === "info" ? "pulse" : ""}>{notice.text}</span>
      {notice.hash && (
        <a className="num text-xs text-dust hover:text-bone" href={`${NETWORK.explorer}/tx/${notice.hash}`}>
          tx {short(notice.hash)}
        </a>
      )}
    </div>
  );
}

function WalletGate({ busy, onCreate, onConnect }: { busy: string | null; onCreate: () => void; onConnect: () => void }) {
  return (
    <div className="grid gap-10 py-6 lg:grid-cols-[1.2fr_1fr] lg:items-center">
      <div>
        <p className="text-xs uppercase tracking-[0.25em] text-glow">Testnet demo</p>
        <h1 className="mt-4 text-4xl font-extrabold leading-tight tracking-tight [font-stretch:112%]">
          Borrow against XLM, arm Ablate, then crash the price.
        </h1>
        <p className="mt-5 max-w-lg text-dust">
          You get a smart account secured by a passkey on this device. Fees are sponsored and the wallet is funded with testnet XLM. Nothing here touches mainnet.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Button onClick={onCreate} disabled={!!busy}>Create passkey wallet</Button>
          <Button onClick={onConnect} disabled={!!busy} tone="ghost">I already have one</Button>
        </div>
      </div>
      <ol className="space-y-4 rounded-xl border border-seam bg-soot p-6 text-sm">
        {[
          ["Open a position", "Supply XLM as collateral and borrow DUSD from the demo Blend pool."],
          ["Arm Ablate", "Set a trigger and target health factor and a rescue budget."],
          ["Drop the XLM price", "Use the demo oracle to push your position below its trigger."],
          ["Watch the rescue", "A keeper with no rights over your account restores your target."],
        ].map(([t, d], i) => (
          <li key={t} className="flex gap-4">
            <span className="num text-glow">{String(i + 1).padStart(2, "0")}</span>
            <span>
              <span className="block text-bone">{t}</span>
              <span className="text-dust">{d}</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function hfNumber(h: bigint): number {
  return h >= NO_DEBT ? Infinity : Number(h) / 1e7;
}

function Gauge({ hf, trigger, target }: { hf: number; trigger?: number; target?: number }) {
  const min = 0.9;
  const max = 2.0;
  const pos = (v: number) => `${(Math.min(Math.max(v, min), max) - min) / (max - min) * 100}%`;
  const marks = [
    { v: 1.0, label: "liquidation", tone: "text-alarm" },
    ...(trigger ? [{ v: trigger, label: "trigger", tone: "text-flare" }] : []),
    ...(target ? [{ v: target, label: "target", tone: "text-cool" }] : []),
  ];
  return (
    <div className="relative h-3 rounded-full heat">
      {marks.map((m) => (
        <div key={m.label} className="absolute top-full mt-2 -translate-x-1/2 text-center" style={{ left: pos(m.v) }}>
          <div className={`num text-[11px] ${m.tone}`}>{m.v.toFixed(2)}</div>
          <div className="text-[10px] uppercase tracking-wider text-smoke">{m.label}</div>
        </div>
      ))}
      {Number.isFinite(hf) && (
        <div
          className="absolute -top-2 h-7 w-1.5 -translate-x-1/2 rounded bg-bone shadow-[0_0_14px_rgba(255,255,255,.7)] transition-all duration-700"
          style={{ left: pos(hf) }}
        />
      )}
    </div>
  );
}

function PositionCard({ snap }: { snap: Snapshot | null }) {
  if (!snap) {
    return <Card title="Position"><p className="text-dust">Reading the pool…</p></Card>;
  }
  const hf = hfNumber(snap.health.hf);
  const trigger = snap.config ? snap.config.trigger_hf / 1e7 : undefined;
  const target = snap.config ? snap.config.target_hf / 1e7 : undefined;
  const price = snap.price ?? 0;
  const liqPrice = Number.isFinite(hf) && hf > 0 ? price / hf : null;
  const firePrice = Number.isFinite(hf) && trigger ? (price * trigger) / hf : null;
  const danger = Number.isFinite(hf) && trigger !== undefined && hf < trigger;
  return (
    <Card
      title="Position"
      aside={
        danger ? <span className="pulse text-xs font-semibold uppercase tracking-wider text-ember">Below trigger</span> : null
      }
    >
      <div className="flex items-end justify-between gap-4">
        <div>
          <div className="text-xs text-dust">Health factor</div>
          <div className={`num mt-1 text-5xl font-medium ${danger ? "text-ember" : hf < 1.1 ? "text-alarm" : "text-bone"}`}>
            {formatHf(snap.health.hf)}
          </div>
        </div>
        <div className="text-right text-xs text-dust">
          <div>XLM oracle price</div>
          <div className="num mt-1 text-lg text-bone">{snap.price ? `$${snap.price.toFixed(4)}` : "…"}</div>
        </div>
      </div>
      <div className="mt-6 mb-12">
        <Gauge hf={hf} trigger={trigger} target={target} />
      </div>
      <div className="grid grid-cols-2 gap-4 border-t border-seam pt-5 sm:grid-cols-4">
        <Metric label="Collateral" value={`${formatAmount(snap.position.collateral)} XLM`} />
        <Metric label="Debt" value={`${formatAmount(snap.position.debt)} DUSD`} />
        <Metric label="Ablate fires at" value={firePrice ? `$${firePrice.toFixed(4)}` : "not armed"} />
        <Metric label="Liquidation at" value={liqPrice ? `$${liqPrice.toFixed(4)}` : "no debt"} />
      </div>
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wider text-smoke">{label}</div>
      <div className="num mt-1 text-sm text-bone">{value}</div>
    </div>
  );
}

function OpenPositionCard({
  busy,
  price,
  xlmBalance,
  onOpen,
}: {
  busy: string | null;
  price: number | null;
  xlmBalance: bigint;
  onOpen: (collateral: bigint, borrow: bigint) => void;
}) {
  const [collateral, setCollateral] = useState("5000");
  const [borrow, setBorrow] = useState("750");
  const projected = useMemo(() => {
    const c = Number(collateral);
    const b = Number(borrow);
    if (!price || !(c > 0) || !(b > 0)) return null;
    return (c * price * XLM_C) / (b / DUSD_L);
  }, [collateral, borrow, price]);
  const tooMuch = toUnits(collateral) > xlmBalance;
  return (
    <Card title="Open a position">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Supply as collateral" value={collateral} onChange={setCollateral} suffix="XLM" hint={`Wallet: ${formatAmount(xlmBalance)} XLM`} />
        <Field label="Borrow" value={borrow} onChange={setBorrow} suffix="DUSD" />
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-dust">
          Starting health factor{" "}
          <span className={`num ${projected !== null && projected < 1.25 ? "text-ember" : "text-bone"}`}>
            {projected ? projected.toFixed(3) : "…"}
          </span>
          {projected !== null && projected < 1.25 && <span className="text-ember">: too close to liquidation for the demo</span>}
        </p>
        <Button
          disabled={!!busy || tooMuch || !projected || projected < 1.05}
          onClick={() => onOpen(toUnits(collateral), toUnits(borrow))}
        >
          Supply and borrow
        </Button>
      </div>
    </Card>
  );
}

function ArmCard({
  snap,
  busy,
  onArm,
  onBudget,
  onDisarm,
  onRepay,
}: {
  snap: Snapshot;
  busy: string | null;
  onArm: (trigger: number, target: number, budget: bigint) => void;
  onBudget: (budget: bigint) => void;
  onDisarm: (ruleId: number) => void;
  onRepay: (amount: bigint) => void;
}) {
  const [trigger, setTrigger] = useState("1.20");
  const [target, setTarget] = useState("1.40");
  const [budget, setBudgetInput] = useState("300");
  const [repayAmt, setRepayAmt] = useState("");
  const t = Number(trigger);
  const g = Number(target);
  const valid = t >= 1.01 && g > t && g <= 5;

  if (snap.config) {
    return (
      <Card title="Ablate" aside={<span className="text-xs font-semibold uppercase tracking-wider text-cool">Armed</span>}>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Metric label="Trigger" value={formatHf(snap.config.trigger_hf)} />
          <Metric label="Target" value={formatHf(snap.config.target_hf)} />
          <Metric label="Budget left" value={`${formatAmount(snap.allowance)} DUSD`} />
          <Metric label="Context rule" value={`#${snap.config.rule_id}`} />
        </div>
        <p className="mt-5 text-sm leading-relaxed text-dust">
          Rule #{snap.config.rule_id} on your account covers calls to the Blend pool. It has no signers. The Ablate policy lets it authorize one thing only: a guard-approved repay or collateral top-up, moving funds from this account into this account&apos;s own position.
        </p>
        <div className="mt-5 grid gap-4 border-t border-seam pt-5 sm:grid-cols-2">
          <div className="flex items-end gap-2">
            <Field label="Set rescue budget" value={budget} onChange={setBudgetInput} suffix="DUSD" />
            <Button tone="ghost" disabled={!!busy} onClick={() => onBudget(toUnits(budget))}>Set</Button>
          </div>
          <div className="flex items-end gap-2">
            <Field label="Repay yourself" value={repayAmt} onChange={setRepayAmt} suffix="DUSD" />
            <Button tone="ghost" disabled={!!busy || toUnits(repayAmt) === 0n} onClick={() => onRepay(toUnits(repayAmt))}>Repay</Button>
          </div>
        </div>
        <div className="mt-5 flex justify-end">
          <button className="text-sm text-smoke hover:text-alarm disabled:opacity-40" disabled={!!busy} onClick={() => onDisarm(snap.config!.rule_id)}>
            Disarm Ablate
          </button>
        </div>
      </Card>
    );
  }

  return (
    <Card title="Arm Ablate">
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Trigger health factor" value={trigger} onChange={setTrigger} suffix="HF" hint="Rescue below this" />
        <Field label="Target health factor" value={target} onChange={setTarget} suffix="HF" hint="Restore up to this" />
        <Field label="Rescue budget" value={budget} onChange={setBudgetInput} suffix="DUSD" hint={`Wallet: ${formatAmount(snap.dusd)} DUSD`} />
      </div>
      <ul className="mt-5 space-y-2 text-sm text-dust">
        <li>Adds a context rule for the Blend pool with no signers and the Ablate policy.</li>
        <li>Approves the pool to pull at most {budget || "0"} DUSD, and only through guarded rescues.</li>
        <li>Your passkey stays the only key that can borrow, withdraw or send funds.</li>
      </ul>
      <div className="mt-5 flex items-center justify-between gap-3">
        <span className="text-xs text-smoke">{valid ? "Two passkey prompts." : "Trigger at least 1.01, target above trigger and at most 5."}</span>
        <Button disabled={!!busy || !valid || toUnits(budget) === 0n} onClick={() => onArm(Math.round(t * 1e7), Math.round(g * 1e7), toUnits(budget))}>
          Arm Ablate
        </Button>
      </div>
    </Card>
  );
}

function DemoCard({
  snap,
  busy,
  onPrice,
  onKeeper,
  autoKeeper,
  onAutoKeeper,
}: {
  snap: Snapshot | null;
  busy: string | null;
  onPrice: (p: number) => void;
  onKeeper: () => void;
  autoKeeper: boolean;
  onAutoKeeper: (v: boolean) => void;
}) {
  const [custom, setCustom] = useState("");
  const presets = [
    { p: 0.3, label: "$0.30 reset" },
    { p: 0.25, label: "$0.25 −17%" },
    { p: 0.22, label: "$0.22 −27%" },
  ];
  const age = snap?.priceAge ?? null;
  return (
    <Card title="Demo market">
      <p className="text-sm text-dust">
        The demo pool prices XLM with an oracle this app controls, so you can move the price on purpose.
      </p>
      <div className="mt-4 grid grid-cols-3 gap-2">
        {presets.map((x) => (
          <button
            key={x.p}
            disabled={!!busy}
            onClick={() => onPrice(x.p)}
            className="num rounded-md border border-seam px-2 py-2.5 text-xs text-bone transition hover:border-ember disabled:opacity-40"
          >
            {x.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-end gap-2">
        <Field label="Custom XLM price" value={custom} onChange={setCustom} suffix="USD" />
        <Button tone="ghost" disabled={!!busy || !(Number(custom) >= 0.1 && Number(custom) <= 0.5)} onClick={() => onPrice(Number(custom))}>
          Set
        </Button>
      </div>
      {age !== null && <p className="num mt-2 text-xs text-smoke">price updated {age < 120 ? `${age}s` : `${Math.round(age / 60)}m`} ago</p>}

      <div className="mt-6 border-t border-seam pt-5">
        <h3 className="text-sm font-semibold text-bone">Keepers</h3>
        <p className="mt-1 text-sm text-dust">
          A keeper needs no permission from you. Run one pass from this server, or run your own with{" "}
          <code className="num text-xs text-glow">npm run keeper</code>.
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <Button onClick={onKeeper} disabled={!!busy}>Run a keeper pass</Button>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-dust">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--color-ember)]"
              checked={autoKeeper}
              onChange={(e) => onAutoKeeper(e.target.checked)}
            />
            Auto keeper
          </label>
        </div>
        <p className="mt-2 text-xs text-smoke">With auto keeper on, this page asks the server to rescue as soon as health drops below the trigger.</p>
      </div>
    </Card>
  );
}

function ActivityCard({ items }: { items: Activity[] }) {
  const tone = { ember: "bg-ember", cool: "bg-cool", dust: "bg-dust" } as const;
  return (
    <Card title="Activity · last 24h">
      {items.length === 0 ? (
        <p className="text-sm text-smoke">Nothing yet. Arm Ablate to see events here.</p>
      ) : (
        <ul className="space-y-4">
          {items.map((a) => (
            <li key={a.id} className="flex gap-3">
              <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${tone[a.tone]}`} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-sm text-bone">{a.title}</span>
                  <a className="num text-[11px] text-smoke hover:text-bone" href={`${NETWORK.explorer}/tx/${a.txHash}`}>
                    {new Date(a.at).toLocaleTimeString()}
                  </a>
                </div>
                <div className="num text-xs text-dust">{a.detail}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
