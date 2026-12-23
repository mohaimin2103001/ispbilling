"use client";
import { CompareTable, PlanCards, PriceCalculator, usePlans } from "../../components/Pricing";
import { useAppShell } from "../../components/Shell";
import { SiteShell } from "../../components/SiteShell";
import { t } from "../../lib/i18n";

export default function PricingPage() {
  const { lang } = useAppShell();
  const { data, error, reload } = usePlans();
  return (
    <SiteShell>
      <div className="site-wrap">
        <section className="section" style={{ borderTop: 0 }}>
          <div className="section-head">
            <h1 style={{ fontSize: "clamp(38px,6vw,68px)" }}>{t(lang, "s_priceTitle")}</h1>
            <p className="lead">{t(lang, "s_priceLead")}</p>
          </div>
          {!data && error && <div className="banner"><span>{t(lang, "s_loadFail")}</span><button type="button" className="sc-btn" onClick={reload}>{t(lang, "s_retry")}</button></div>}
          {data && <PriceCalculator lang={lang} plans={data.plans} />}
        </section>
        {data && (
          <>
            <section className="section"><div className="section-head"><h2>{t(lang, "s_plansTitle")}</h2></div><PlanCards lang={lang} data={data} /></section>
            <section className="section"><div className="section-head"><h2>{t(lang, "s_compare")}</h2></div><CompareTable lang={lang} plans={data.plans} /></section>
          </>
        )}
      </div>
    </SiteShell>
  );
}
