import Link from "next/link";
import { DEPLOYMENT, NETWORK } from "@/lib/config";
import proof from "@/lib/proof.testnet.json";

const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;
const txHash = (url: string) => url.split("/").pop() ?? url;

function Gauge() {
  // Static illustration of the testnet run: 1.140 rescued back to 1.400.
  const pos = (hf: number) => `${((hf - 0.9) / 0.9) * 100}%`;
  return (
    <div className="rounded-xl border border-seam bg-soot p-6">
      <div className="mb-5 flex items-baseline justify-between">
        <span className="text-xs uppercase tracking-[0.2em] text-dust">Health factor · testnet run</span>
        <a href={proof.transactions.rescue} className="num text-xs text-dust underline decoration-seam underline-offset-4 hover:text-bone">
          tx {short(txHash(proof.transactions.rescue))}
        </a>
      </div>
      <div className="relative h-3 rounded-full heat">
        {[
          { hf: 1.0, label: "liquidation", tone: "text-alarm" },
          { hf: 1.2, label: "trigger", tone: "text-flare" },
          { hf: 1.4, label: "target", tone: "text-cool" },
        ].map((m) => (
          <div key={m.label} className="absolute top-full mt-2 -translate-x-1/2 text-center" style={{ left: pos(m.hf) }}>
            <div className={`num text-xs ${m.tone}`}>{m.hf.toFixed(2)}</div>
            <div className="text-[10px] uppercase tracking-wider text-smoke">{m.label}</div>
          </div>
        ))}
        <div className="absolute -top-1.5 h-6 w-1 -translate-x-1/2 rounded bg-bone/40" style={{ left: pos(1.14) }} />
        <div className="absolute -top-1.5 h-6 w-1 -translate-x-1/2 rounded bg-bone shadow-[0_0_12px_rgba(255,255,255,.6)]" style={{ left: pos(1.4) }} />
      </div>
      <div className="mt-14 grid grid-cols-3 gap-4 border-t border-seam pt-5">
        <Stat label="XLM price" value="$0.30 → $0.24" />
        <Stat label="Health" value={`${proof.healthBefore} → ${proof.healthAfter}`} />
        <Stat label="Repaid" value={`${proof.repaid} DUSD`} />
      </div>
      <p className="mt-4 text-sm text-dust">
        Submitted by a key the account had never seen. The same key was refused when it tried to borrow.
      </p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wider text-smoke">{label}</div>
      <div className="num mt-1 text-sm text-bone">{value}</div>
    </div>
  );
}

const steps = [
  {
    n: "01",
    title: "Arm",
    body: "Add one context rule to your smart account: scoped to the Blend pool, with no signers and the Ablate policy attached. Then give the pool a DUSD allowance. That allowance is your rescue budget, and nothing can spend past it.",
  },
  {
    n: "02",
    title: "Watch",
    body: "Keepers read your health factor every few seconds. A keeper holds no key to your account, so anyone can run one, and several can run side by side.",
  },
  {
    n: "03",
    title: "Fire",
    body: "Below your trigger, a keeper calls the guard. The guard prices your position the way Blend does, works out the smallest repayment that restores your target, and approves exactly that. Your account then authorizes the pool call only if it matches the approval.",
  },
];

const can = [
  "Repay your debt, or add your collateral, from your own wallet into your own position",
  "Act only while your health factor is below your trigger",
  "Restore health to your target, with at most 1% overshoot",
  "Spend only within the allowance you set",
];

const cannot = [
  { text: "Borrow or withdraw", check: "policy and guard: Repay and SupplyCollateral only (#4106, #4206)" },
  { text: "Send funds to any other address", check: "policy: from, spender and to must be your account (#4105)" },
  { text: "Touch a healthy position", check: "guard: health must be below trigger (#4200)" },
  { text: "Over-repay to drain your wallet", check: "guard: projected health capped at target + 1% (#4201)" },
  { text: "Replay an approval or skip the guard", check: "policy: approval is for one request list, one ledger, used once (#4107)" },
  { text: "Rescue on an old price", check: "guard: oracle prices older than 24h are refused (#4203)" },
];

const flow = [
  ["keeper", "guard.rescue(policy, pool, account, requests)", "anyone, from any key"],
  ["guard", "reads positions, reserves and SEP-40 prices", "refuses healthy, stale, or overshooting rescues"],
  ["guard → policy", "approve(account, pool, requests)", "records sha256(requests) for this ledger"],
  ["guard → pool", "submit_with_allowance(account, account, account, requests)", "Blend pulls the repayment through your allowance"],
  ["pool → account", "require_auth → __check_auth", "your account evaluates the Ablate rule"],
  ["account → policy", "enforce(context, rule, account)", "checks the call matches the approval, then deletes it"],
  ["guard", "re-reads health", "the rescue reverts unless health went up"],
];

export default function Home() {
  return (
    <main>
      <section className="mx-auto grid max-w-6xl gap-12 px-5 pb-20 pt-16 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:pt-24">
        <div>
          <p className="mb-5 text-xs uppercase tracking-[0.25em] text-glow">For Blend borrowers on Stellar</p>
          <h1 className="text-5xl font-extrabold leading-[0.95] tracking-tight [font-stretch:112%] sm:text-6xl">
            Your loan gets
            <br />a heat shield.
          </h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-dust">
            Ablate gives your smart account one narrow permission: repay just enough debt to bring your health factor back up before liquidation. Anyone can trigger it. Nobody can use it to move your money anywhere else.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/app" className="rounded-md bg-ember px-5 py-3 font-semibold text-char transition hover:bg-glow">
              Try it on testnet
            </Link>
            <a href="#guarantees" className="rounded-md border border-seam px-5 py-3 font-semibold text-bone transition hover:border-dust">
              What a rescuer can and cannot do
            </a>
          </div>
        </div>
        <Gauge />
      </section>

      <section className="border-y border-seam bg-soot/60">
        <div className="mx-auto grid max-w-6xl gap-10 px-5 py-16 md:grid-cols-[1fr_1.4fr]">
          <h2 className="text-3xl font-bold leading-tight [font-stretch:110%]">
            Liquidation is a penalty for being offline.
          </h2>
          <div className="space-y-4 text-dust">
            <p>
              Blend liquidates a position once its health factor drops below 1. Liquidators buy the collateral at a discount, and the borrower absorbs the loss. Most of the time the borrower had the funds to prevent it, but wasn&apos;t watching when the price moved.
            </p>
            <p>
              Today the options are to stay online, or to hand a bot a key that could also borrow, withdraw or send funds. Ablate puts the protection in the account itself, as a policy any keeper can trigger and none can abuse.
            </p>
          </div>
        </div>
      </section>

      <section id="how" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-20">
        <h2 className="text-3xl font-bold [font-stretch:110%]">How it works</h2>
        <div className="mt-10 grid gap-px overflow-hidden rounded-xl border border-seam bg-seam md:grid-cols-3">
          {steps.map((s) => (
            <div key={s.n} className="bg-char p-7">
              <div className="num text-sm text-glow">{s.n}</div>
              <h3 className="mt-3 text-xl font-semibold">{s.title}</h3>
              <p className="mt-3 leading-relaxed text-dust">{s.body}</p>
            </div>
          ))}
        </div>

        <div className="mt-14 rounded-xl border border-seam bg-soot p-6">
          <h3 className="text-sm uppercase tracking-[0.2em] text-dust">One rescue, call by call</h3>
          <ol className="mt-5 divide-y divide-seam">
            {flow.map(([who, what, why], i) => (
              <li key={i} className="grid gap-1 py-3 md:grid-cols-[9rem_1fr_1fr] md:gap-6">
                <span className="num text-xs text-glow">{who}</span>
                <span className="num text-sm text-bone">{what}</span>
                <span className="text-sm text-dust">{why}</span>
              </li>
            ))}
          </ol>
          <p className="mt-4 text-sm text-smoke">
            Soroban forbids re-entrancy, so the policy cannot read Blend while the pool is mid-call. The guard does the reading first and leaves a single-use approval for the policy to check.
          </p>
        </div>
      </section>

      <section id="guarantees" className="scroll-mt-20 border-y border-seam bg-soot/60">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <h2 className="text-3xl font-bold [font-stretch:110%]">Guarantees, enforced on-chain</h2>
          <div className="mt-10 grid gap-6 lg:grid-cols-[1fr_1.5fr]">
            <div className="rounded-xl border border-cool/30 bg-char p-6">
              <h3 className="text-sm uppercase tracking-[0.2em] text-cool">A rescuer can</h3>
              <ul className="mt-4 space-y-3">
                {can.map((c) => (
                  <li key={c} className="flex gap-3 text-bone">
                    <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-cool" />
                    {c}
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-xl border border-ember/30 bg-char p-6">
              <h3 className="text-sm uppercase tracking-[0.2em] text-ember">A rescuer cannot</h3>
              <ul className="mt-4 divide-y divide-seam">
                {cannot.map((c) => (
                  <li key={c.text} className="grid gap-1 py-3 sm:grid-cols-[1fr_1.3fr] sm:gap-4">
                    <span className="text-bone">{c.text}</span>
                    <span className="num text-xs leading-relaxed text-dust">{c.check}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-5 py-20">
        <h2 className="text-3xl font-bold [font-stretch:110%]">Live on Stellar {NETWORK.name}</h2>
        <div className="mt-8 grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl border border-seam bg-soot p-6">
            <h3 className="text-sm uppercase tracking-[0.2em] text-dust">Contracts</h3>
            <dl className="mt-4 divide-y divide-seam text-sm">
              {[
                ["Ablate guard", DEPLOYMENT.ablate.guard],
                ["Ablate policy", DEPLOYMENT.ablate.policy],
                ["Blend pool (demo)", DEPLOYMENT.blend.pool],
                ["Price oracle (demo)", DEPLOYMENT.oracle],
                ["DUSD token (demo)", DEPLOYMENT.tokens.dusd],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-dust">{k}</dt>
                  <dd>
                    <a className="num text-bone hover:text-glow" href={`${NETWORK.explorer}/contract/${v}`}>
                      {short(v)}
                    </a>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="rounded-xl border border-seam bg-soot p-6">
            <h3 className="text-sm uppercase tracking-[0.2em] text-dust">End-to-end run</h3>
            <dl className="mt-4 divide-y divide-seam text-sm">
              {[
                ["Deploy smart account", proof.transactions.deployAccount],
                ["Supply XLM, borrow DUSD", proof.transactions.borrow],
                ["Install Ablate rule", proof.transactions.installRule],
                ["Approve rescue budget", proof.transactions.approveBudget],
                ["XLM price drops", proof.transactions.priceDrop],
                ["Stranger rescues", proof.transactions.rescue],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-dust">{k}</dt>
                  <dd>
                    <a className="num text-bone hover:text-glow" href={v}>
                      {short(txHash(v))}
                    </a>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        <p className="mt-8 max-w-3xl text-sm leading-relaxed text-smoke">
          Built on OpenZeppelin smart accounts (stellar-accounts 0.8, the build the Smart Account Kit deploys on testnet and mainnet), passkeys through the Smart Account Kit, Blend v2, and the SEP-40 oracle interface. The demo runs its own Blend deployment with a price oracle it controls, so the price drop can be shown on demand.
        </p>
      </section>
    </main>
  );
}
