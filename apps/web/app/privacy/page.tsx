"use client";
import { useAppShell } from "../../components/Shell";
import { SiteShell } from "../../components/SiteShell";
import { t } from "../../lib/i18n";

export default function PrivacyPage() {
  const { lang } = useAppShell();
  return (
    <SiteShell>
      <article className="site-wrap"><div className="prose">
        <h1>{t(lang, "s_privacy")}</h1>
        <p>{t(lang, "t_privacyIntro")}</p>
        {([1, 2, 3, 4] as const).map((n) => <section key={n}><h2>{t(lang, `t_p${n}`)}</h2><p>{t(lang, `t_p${n}b`)}</p></section>)}
      </div></article>
    </SiteShell>
  );
}
