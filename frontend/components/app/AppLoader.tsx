"use client";

import dynamic from "next/dynamic";

// The Smart Account Kit needs WebAuthn and IndexedDB, so the app renders in the browser only.
const AblateApp = dynamic(() => import("./AblateApp"), {
  ssr: false,
  loading: () => (
    <main className="mx-auto max-w-6xl px-5 py-10">
      <p className="text-dust">Loading…</p>
    </main>
  ),
});

export default function AppLoader() {
  return <AblateApp />;
}
