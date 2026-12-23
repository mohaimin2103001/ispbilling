"use client";
import Link from "next/link";
import { Icon, type IconName } from "../components/Icon";
import { PriceCalculator, usePlans } from "../components/Pricing";
import { useAppShell } from "../components/Shell";
import { SiteShell } from "../components/SiteShell";
import { formatNum } from "../lib/format";
import { t, tf, type DictKey } from "../lib/i18n";

const MODULES: [IconName, DictKey, DictKey][] = [
  ["billing", "s_mod1", "s_mod1d"], ["network", "s_mod2", "s_mod2d"], ["system", "s_mod3", "s_mod3d"],
  ["resellers", "s_mod4", "s_mod4d"], ["portal", "s_mod5", "s_mod5d"], ["tickets", "s_mod6", "s_mod6d"],
  ["employees", "s_mod7", "s_mod7d"], ["accounts", "s_mod8", "s_mod8d"], ["search", "s_mod9", "s_mod9d"],
];

const DAY = [1, 2, 3, 4, 5] as const;
const FAQ = [1, 2, 3, 4, 5] as const;

export default function LandingPage() {
  const { lang } = useAppShell();
  const { data, error, reload } = usePlans();
  const days = formatNum(data?.trialDays ?? 30, lang);
  return (
    <SiteShell>
      <div className="site-wrap">
        <section className="hero">
          <div>
            <h1>{t(lang, "s_heroTitle")}</h1>
            <p className="lead">{t(lang, "s_heroLead")}</p>
            <div className="cta-row">
              <Link className="sc-btn primary big" href="/signup/">{t(lang, "s_startFree")}</Link>
              <Link className="sc-btn big" href="/pricing/">{t(lang, "s_seePrices")}</Link>
            </div>
            <p className="fine">{tf(lang, "s_heroFine", { d: days })}</p>
          </div>
          <div className="daylog">
            <h2>{t(lang, "s_dayTitle")}</h2>
            <ol>
              {DAY.map((n) => (
                <li key={n}>
                  <time>{t(lang, `s_day${n}t`)}</time>
                  <div><strong>{t(lang, `s_day${n}`)}</strong><span>{t(lang, `s_day${n}d`)}</span></div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="section">
          <div className="section-head"><h2>{t(lang, "s_modsTitle")}</h2></div>
          <div className="mods">
            {MODULES.map(([icon, title, body]) => (
              <div className="mod" key={title}><Icon name={icon} size={22} /><h3>{t(lang, title)}</h3><p>{t(lang, body)}</p></div>
            ))}
          </div>
        </section>

        <section className="section">
          <div className="section-head">
            <h2>{t(lang, "s_priceTitle")}</h2>
            <p className="lead">{t(lang, "s_priceLead")}</p>
          </div>
          {data ? <PriceCalculator lang={lang} plans={data.plans} /> : error ? (
            <div className="banner"><span>{t(lang, "s_loadFail")}</span><button type="button" className="sc-btn" onClick={reload}>{t(lang, "s_retry")}</button></div>
          ) : <div className="calc" style={{ minHeight: 220 }} aria-busy="true" />}
        </section>

        <section className="section">
          <div className="section-head"><h2>{t(lang, "s_worksTitle")}</h2><p className="lead">{t(lang, "s_worksLead")}</p></div>
          <div className="brands">{["MikroTik", "VSOL", "BDCOM", "Corelink", "C-DATA"].map((b) => <span key={b}>{b}</span>)}</div>
        </section>

        <section className="section faq">
          <div className="section-head"><h2>{t(lang, "s_faqTitle")}</h2></div>
          {FAQ.map((n) => (
            <details key={n}><summary>{t(lang, `s_q${n}`)}<Icon name="plus" /></summary><p>{t(lang, `s_a${n}`)}</p></details>
          ))}
        </section>

        <section className="section endcta">
          <h2>{t(lang, "s_endTitle")}</h2>
          <div className="cta-row"><Link className="sc-btn primary big" href="/signup/">{t(lang, "s_startFree")}</Link></div>
          <p className="fine">{tf(lang, "s_heroFine", { d: days })}</p>
        </section>
      </div>
    </SiteShell>
  );
}
