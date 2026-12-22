use crate::api;
use kuota_core::domain::ArchifyAuditReport;
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct AuditsResp {
    items: Vec<ArchifyAuditReport>,
}

#[component]
pub fn ArchifySuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (audits, set_audits) = signal::<Vec<ArchifyAuditReport>>(vec![]);
    let (target, set_target) = signal("Ecosistema Kuota Rust (App + APK JNI + Office + CX + Landing)".to_string());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(r) = api::get_json::<AuditsResp>("/api/v1/archify/audits", None).await {
                set_audits.set(r.items);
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

    view! {
        <div class="stack">
            <section class="card stack">
                <div class="row-between">
                    <div>
                        <h2 style="margin:0;font-size:20px;">"Archify · Auditoría de Arquitectura & Ciberseguridad (Rust)"</h2>
                        <p class="muted" style="margin:4px 0 0;font-size:13px;">
                            "Evalúa seguridad OWASP/MASVS, integridad HMAC, memoria sin unsafe, persistencia SQLx y cumplimiento Ley 29733."
                        </p>
                    </div>
                    <span class="badge b-ok">"#![forbid(unsafe_code)]"</span>
                </div>
                <div class="row">
                    <input class="input" style="flex:1;" prop:value=move || target.get() on:input=move |ev| set_target.set(event_target_value(&ev)) />
                    <button type="button" class="btn btn-primary" on:click=move |ev| run_audit.run(ev)>"Ejecutar auditoría →"</button>
                </div>
            </section>

            {move || audits.get().into_iter().take(3).map(|rep| view! {
                <section class="card stack">
                    <div class="row-between">
                        <div>
                            <h3 style="margin:0;font-size:17px;">{rep.target}</h3>
                            <div class="muted" style="font-size:12px;">{format!("ID {} · {}", rep.id, rep.created_at)}</div>
                        </div>
                        <span class="badge b-ok" style="font-size:15px;">{format!("{}/100", rep.overall_score)}</span>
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
            }).collect_view()}
        </div>
    }
}
