import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Рекламный штурман — реклама вашего бизнеса",
  description: "Подключите свой кабинет, расскажите о бизнесе и управляйте рекламой с понятными результатами.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ru" data-scroll-behavior="smooth"><body>{children}</body></html>;
}
