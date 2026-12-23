use crate::api;
use kuota_core::domain::{ArchifyAuditReport, LiveUrlScanReport};
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct AuditsResp {
    items: Vec<ArchifyAuditReport>,
    #[serde(default)]
    url_scans: Vec<LiveUrlScanReport>,
}

#[component]
pub fn ArchifySuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (audits, set_audits) = signal::<Vec<ArchifyAuditReport>>(vec![]);
    let (url_scans, set_url_scans) = signal::<Vec<LiveUrlScanReport>>(vec![]);
    let (target, set_target) = signal("Ecosistema Kuota 100% Rust (App + APK JNI + Studio + Office + Growth + CX + Landing)".to_string());
    let (scan_url, set_scan_url) = signal("https://kuota-app-production.up.railway.app/api/v1/health".to_string());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(r) = api::get_json::<AuditsResp>("/api/v1/archify/audits", None).await {
                set_audits.set(r.items);
                set_url_scans.set(r.url_scans);
            }
        });
    });
    Effect::new(move |_| reload.run(()));

    let run_audit = Callback::new(move |_: web_sys::MouseEvent| {
        let t = target.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, ArchifyAuditReport>(
                "/api/v1/archify/audits/run",
                None,
                &serde_json::json!({ "target": t }),
            )
            .await
            {
                Ok(rep) => {
                    on_toast.run(format!("Auditoría Archify completada: {}/100", rep.overall_score));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let run_url_scan = Callback::new(move |_: web_sys::MouseEvent| {
        let u = scan_url.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, LiveUrlScanReport>(
                "/api/v1/archify/scan-url",
                None,
                &serde_json::json!({ "url": u }),
            )
            .await
            {
                Ok(rep) => {
                    on_toast.run(format!(
                        "Escaneo HTTPS {}: {}/100 ({} ms)",
                        rep.http_status, rep.overall_score, rep.latency_ms
                    ));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    view! {
        <div class="stack">
            <div class="grid-2">
                <section class="card stack">
                    <div class="row-between">
                        <h2 style="margin:0;font-size:19px;">"Archify · Auditoría Interna Rust"</h2>
                        <span class="badge b-ok">"#![forbid(unsafe_code)]"</span>
                    </div>
                    <div class="row">
                        <input class="input" style="flex:1;" prop:value=move || target.get() on:input=move |ev| set_target.set(event_target_value(&ev)) />
                        <button type="button" class="btn btn-primary" on:click=move |ev| run_audit.run(ev)>"Auditar →"</button>
                    </div>
                </section>

                <section class="card stack">
                    <div class="row-between">
                        <h2 style="margin:0;font-size:19px;">"Escáner HTTPS OWASP en vivo (anti-SSRF)"</h2>
                        <span class="badge b-brand">"reqwest rustls"</span>
                    </div>
                    <div class="row">
                        <input class="input" style="flex:1;" prop:value=move || scan_url.get() on:input=move |ev| set_scan_url.set(event_target_value(&ev)) />
                        <button type="button" class="btn btn-ok" on:click=move |ev| run_url_scan.run(ev)>"Escanear URL"</button>
                    </div>
                </section>
            </div>

            {move || (!url_scans.get().is_empty()).then(|| view! {
                <section class="card stack">
                    <h3 style="margin:0;font-size:17px;">"Resultados recientes de escaneo HTTPS"</h3>
                    {move || url_scans.get().into_iter().take(2).map(|sc| view! {
                        <div class="card-soft stack" style="gap:6px;">
                            <div class="row-between">
                                <strong>{format!("{} (HTTP {} · {} ms)", sc.url, sc.http_status, sc.latency_ms)}</strong>
                                <span class="badge b-ok">{format!("{}/100", sc.overall_score)}</span>
                            </div>
                            <div class="row" style="flex-wrap:wrap;gap:6px;">
                                {sc.headers_checked.into_iter().map(|h| view! {
                                    <span class=if h.passed { "badge b-ok" } else { "badge b-warn" }>{h.title}</span>
                                }).collect_view()}
                            </div>
                        </div>
                    }).collect_view()}
                </section>
            })}

            {move || audits.get().into_iter().take(3).map(|rep| {
                let export_href = api::api_url(&format!("/api/v1/archify/audits/{}/export", rep.id));
                view! {
                    <section class="card stack">
                        <div class="row-between">
                            <div>
                                <h3 style="margin:0;font-size:17px;">{rep.target}</h3>
                                <div class="muted" style="font-size:12px;">{format!("ID {} · {}", rep.id, rep.created_at)}</div>
                            </div>
                            <div class="row">
                                <a class="btn btn-secondary btn-sm" href=export_href target="_blank">"Exportar .md ↗"</a>
                                <span class="badge b-ok" style="font-size:15px;">{format!("{}/100", rep.overall_score)}</span>
                            </div>
                        </div>
                        <div class="grid-3">
                            <div class="card-soft"><strong>"Seguridad: "</strong><span class="tnum">{format!("{}/100", rep.security_score)}</span></div>
                            <div class="card-soft"><strong>"Arquitectura: "</strong><span class="tnum">{format!("{}/100", rep.architecture_score)}</span></div>
                            <div class="card-soft"><strong>"Performance / Legal: "</strong><span class="tnum">{format!("{} / {}", rep.performance_score, rep.compliance_score)}</span></div>
                        </div>
                        <div class="stack" style="gap:8px;">
                            {rep.findings.into_iter().map(|f| view! {
                                <div class="list-item">
                                    <div>
                                        <div style="font-weight:700;font-size:13.5px;">{format!("[{}] {}", f.id, f.title)}</div>
                                        <div class="muted" style="font-size:12px;">{format!("{} · {}", f.category, f.recommendation)}</div>
                                    </div>
                                    <span class=if f.passed { "badge b-ok" } else { "badge b-warn" }>
                                        {if f.passed { "PASS ✓" } else { "REVISAR" }}
                                    </span>
                                </div>
                            }).collect_view()}
                        </div>
                    </section>
                }
            }).collect_view()}
        </div>
    }
}
