import { SignInButton } from "@/components/sign-in-button";
import { loginConfigured } from "@/server/config";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default function Home() {
  return <main className="landing">
    <header className="site-header">
      <Link className="brand" href="/" aria-label="Рекламный штурман — главная"><span className="brand-icon" aria-hidden="true">↗</span><span>Рекламный<br/>штурман</span></Link>
      <span className="header-description">Реклама для локального бизнеса</span>
      <a className="text-link" href="#how-it-works">Как это работает <span aria-hidden="true">↓</span></a>
    </header>
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <p className="eyebrow"><span/> Ваш бизнес. Ваш кабинет. Ваш бюджет.</p>
        <h1 id="hero-title">Вы занимаетесь<br/>бизнесом.<br/><em>Штурман —<br/>рекламой.</em></h1>
        <p className="hero-description">Расскажите, что вы делаете и кому помогаете.<br className="desktop-break"/> Задайте бюджет — без подбора ставок и сложных настроек.</p>
        <SignInButton available={loginConfigured()}/>
        <div className="hero-footnote"><span aria-hidden="true">◎</span> Средства остаются в вашем рекламном кабинете</div>
      </div>
      <aside className="route-card" aria-label="Путь к запуску рекламы">
        <div className="route-card-top"><span>ВАШ МАРШРУТ</span><span aria-hidden="true">↗</span></div>
        <h2>От знакомства<br/>до первых обращений</h2>
        <ol className="route-steps">
          <li><span className="step-number">01</span><div><h3>Расскажите о себе</h3><p>Услуги, город и ваши преимущества.<br/>Вы знаете бизнес лучше всех.</p></div></li>
          <li><span className="step-number">02</span><div><h3>Задайте границы</h3><p>Сумма и срок рекламы.<br/>Расходы — под вашим контролем.</p></div></li>
          <li><span className="step-number">03</span><div><h3>Видьте результат</h3><p>Расходы, обращения и клиенты.<br/>Каждое изменение — с объяснением.</p></div></li>
        </ol>
        <div className="route-bottom"><span className="small-dot"/> Начнём с подключения Яндекса <span aria-hidden="true">→</span></div>
      </aside>
    </section>
    <section className="principles" id="how-it-works" aria-label="Что важно в управлении рекламой">
      <article><span className="principle-icon" aria-hidden="true">↗</span><h2>Ваш кабинет</h2><p>Подключение напрямую к Яндексу.<br/>Вы сохраняете доступ к своей рекламе.</p></article>
      <article><span className="principle-icon" aria-hidden="true">◷</span><h2>Понятные расходы</h2><p>Сколько потратили и что получили.<br/>Обращения и клиенты считаются отдельно.</p></article>
      <article><span className="principle-icon" aria-hidden="true">↶</span><h2>Объяснимые изменения</h2><p>Что изменили, по какой причине<br/>и какие настройки можно вернуть.</p></article>
    </section>
    <footer className="site-footer"><span>Рекламный штурман</span><span>Больше внимания своему делу.</span></footer>
  </main>;
}
