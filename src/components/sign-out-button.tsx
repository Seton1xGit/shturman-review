"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createAuthClient } from "better-auth/react";

const client = createAuthClient();
export function SignOutButton() {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  async function signOut() {
    setPending(true); setError("");
    try {
      const result = await client.signOut();
      if (result.error) throw new Error("sign-out failed");
      router.push("/"); router.refresh();
    } catch { setError("Не удалось выйти. Попробуйте ещё раз."); setPending(false); }
  }
  return <div><button className="text-button" onClick={signOut} disabled={pending}>{pending ? "Выходим…" : "Выйти"}</button><span role="status">{error}</span></div>;
}
