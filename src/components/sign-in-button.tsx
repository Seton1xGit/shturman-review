"use client";

import { createAuthClient } from "better-auth/react";
import { useState } from "react";

const authClient = createAuthClient();

export function SignInButton({ available }: { available: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function signIn() {
    setPending(true);
    setError("");
    try {
      const result = await authClient.signIn.social({ provider: "yandex", callbackURL: "/dashboard" });
      if (result.error) { setError("Не получилось открыть вход. Попробуйте позже."); setPending(false); }
    } catch { setError("Нет связи. Проверьте подключение и попробуйте ещё раз."); setPending(false); }
  }
  return <div className="sign-in">
    <button className="primary-button" disabled={!available || pending} onClick={signIn}>
      <span className="yandex-letter" aria-hidden="true">Я</span>{pending ? "Открываем Яндекс…" : "Войти через Яндекс"}<span aria-hidden="true">↗</span>
    </button>
    <p className="button-note" aria-live="polite">{error || (available ? "Вход без нового пароля. Кабинет подключите следующим шагом." : "Вход пока недоступен. Подключение сервиса ещё не завершено.")}</p>
  </div>;
}
