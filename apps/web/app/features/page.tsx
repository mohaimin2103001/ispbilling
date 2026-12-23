"use client";
import Link from "next/link";
import { featureName, usePlans } from "../../components/Pricing";
import { Icon, type IconName } from "../../components/Icon";
import { useAppShell } from "../../components/Shell";
import { SiteShell } from "../../components/SiteShell";
import { t, type DictKey } from "../../lib/i18n";

const MODULES: [IconName, DictKey, DictKey, string[]][] = [
  ["billing", "s_mod1", "s_mod1d", ["vouchers"]], ["network", "s_mod2", "s_mod2d", ["bandwidth", "ip_log", "remote_router"]], ["system", "s_mod3", "s_mod3d", ["olt"]],
  ["resellers", "s_mod4", "s_mod4d", ["resellers"]], ["portal", "s_mod5", "s_mod5d", ["customer_app", "white_label"]], ["tickets", "s_mod6", "s_mod6d", ["field_schedule", "call_center"]],
  ["employees", "s_mod7", "s_mod7d", ["payroll"]], ["accounts", "s_mod8", "s_mod8d", ["accounts", "inventory", "assets"]], ["search", "s_mod9", "s_mod9d", ["gis_map", "network_diagram"]],
];

export default function FeaturesPage() {
  const { lang } = useAppShell();
  const { data } = usePlans();
  /** Names of the plans that include this module, straight from the live price list. */
  const plansWith = (f: string) => (data?.plans ?? []).filter((p) => p.features.includes(f)).map((p) => p.name).join(", ");
  return (
    <SiteShell>
      <div className="site-wrap">
        <section className="section" style={{ borderTop: 0 }}>
          <div className="section-head">
            <h1 style={{ fontSize: "clamp(38px,6vw,68px)" }}>{t(lang, "s_modsTitle")}</h1>
            <p className="lead">{t(lang, "s_featuresLead")}</p>
          </div>
          <div className="mods">
            {MODULES.map(([icon, title, body, feats]) => (
              <div className="mod" key={title}>
                <Icon name={icon} size={22} />
                <h3>{t(lang, title)}</h3>
                <p>{t(lang, body)}</p>
                {data && <ul>{feats.map((f) => <li key={f}>{featureName(lang, f)}: {plansWith(f)}</li>)}</ul>}
              </div>
            ))}
          </div>
          <div className="cta-row"><Link className="sc-btn primary big" href="/signup/">{t(lang, "s_startFree")}</Link><Link className="sc-btn big" href="/pricing/">{t(lang, "s_seePrices")}</Link></div>
        </section>
      </div>
    </SiteShell>
  );
}
