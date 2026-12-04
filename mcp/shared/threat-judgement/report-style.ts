// Styles from the original threat judgement report.
export const reportStyle = `
*{box-sizing:border-box}body{margin:0;background:#eef2f6;color:#1d2939;font:14px/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}.paper{max-width:1120px;margin:28px auto;background:#fff;padding:42px 50px;box-shadow:0 8px 32px #102a4312}h1{font-size:30px;border-left:5px solid #d7a039;padding:18px;background:#fffaef}.benign h1{border-color:#218463;background:#f0f8f5}.danger h1{border-color:#c44242;background:#fff4f3}h2{font-size:21px;margin:34px 0 16px;padding-bottom:9px;border-bottom:1px solid #dce3eb}p,td{overflow-wrap:anywhere}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px;table-layout:fixed}th,td{border:1px solid #dfe5ed;text-align:left;padding:11px 13px;vertical-align:top}th{background:#f3f6fa}@media(max-width:760px){.paper{margin:0;padding:26px 18px;box-shadow:none}h1{font-size:24px}.table-wrap table{min-width:580px}.metrics{grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}}@media print{body{background:white}.paper{max-width:none;margin:0;padding:10mm;box-shadow:none}h1,h2{break-after:avoid}tr{break-inside:avoid}.table-wrap{overflow:visible}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}}
.hero{display:flex;flex-wrap:wrap;gap:18px 32px;border-radius:12px;padding:18px 20px;margin:18px 0 22px;border:1px solid;background:#fff}
.hero.danger{background:#fff4f3;border-color:#f0c4c7}
.hero.benign{background:#f0f8f5;border-color:#bfe2d3}
.hero.uncertain{background:#fff9eb;border-color:#f0dfae}
.hero-meta{flex:1 1 300px;min-width:260px;display:flex;flex-direction:column;gap:7px}
.kv-row{display:flex;align-items:baseline;gap:12px}
.kv-label{flex:0 0 58px;font-size:12px;color:#6b7280;letter-spacing:.05em}
.kv-value{font-size:15px;font-weight:650;color:#1f2937;overflow-wrap:anywhere}
.kv-value.verdict{font-size:24px;font-weight:700}
.hero.danger .kv-value.verdict{color:#c44242}.hero.benign .kv-value.verdict{color:#218463}.hero.uncertain .kv-value.verdict{color:#b7791f}
.hero-summary{flex:2 1 360px;min-width:240px}
.hero-summary-text{margin:6px 0 0;font-size:14px;color:#334155}
.verdict-label{font-size:12px;color:#6b7280;letter-spacing:.08em}
.metrics{display:grid;grid-template-columns:repeat(7,1fr);gap:12px;margin:0 0 22px}
.metric{border:1px solid #e2e8f0;border-radius:10px;padding:13px 15px;background:#fff}
.metric b{display:block;font-size:24px;line-height:1.25;color:#1f2937}
.metric span{font-size:12px;color:#6b7280}
.path{display:flex;overflow-x:auto;align-items:center;gap:7px;padding:14px 0}
.node{min-width:150px;max-width:240px;flex:1;text-align:left;padding:12px 10px;background:#edf4ff;border:1.5px solid #4c8dff;border-radius:8px}
.node b{display:block;font-size:12px}
.node small{display:block;font-size:11px;color:#69809c;margin-top:3px;line-height:1.55}
.node.speculative{background:#f1f3f6;border-style:dashed;border-color:#a6b2c1}
.arrow{font-size:20px;color:#9aaac0}
.chain-legend{font-size:12px;color:#6b7280;margin:4px 0 12px}
.action-list{display:flex;flex-direction:column;gap:12px}
.action-card{border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;background:#fff}
.action-head{display:flex;align-items:flex-start;gap:10px}
.action-title{font-weight:700;font-size:15px}
.priority{display:inline-block;border-radius:6px;padding:3px 8px;font-size:12px;font-weight:750;white-space:nowrap}
.priority.p1{background:#fce8ea;color:#b12839}.priority.p2{background:#fff2dc;color:#925c0a}.priority.p3{background:#edf1f6;color:#687b93}
.priority.unknown{background:#f5f4ef;color:#665f4c;border:1px dashed #a69e83}
.target-badges{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.badge{background:#f3f4f6;border:1px solid #e5e7eb;color:#374151;border-radius:7px;padding:3px 8px;font-size:12px}
.action-reason{color:#4b5563;font-size:13px;margin-top:6px}
.section-note{color:#6b7280;font-size:13px;margin:4px 0 10px}
.appendix-item{margin:14px 0;border-bottom:1px solid #eef2f6}
.appendix-item:first-child{margin-top:4px}
.appendix-title{font-weight:700;font-size:13px;color:#1f2937}
.evidence{white-space:pre-wrap;overflow-wrap:anywhere;background:#f8fafd;border:1px solid #e2e8f0;border-radius:8px;padding:12px;margin:8px 0;font:12px/1.65 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#334155}
.appendix-note{font-size:13px;color:#4b5563;margin:4px 0 6px}
@media print{.hero,.metrics,.node,.action-card{break-inside:avoid}}
`.slice(1)
