const express = require("express");
const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const ADM_USER = String(process.env.ADM_USER || "admin").trim();
const ADM_PASS = String(process.env.ADM_PASS || "admin123");
const CONCURRENCY = 5;
const MAX_BATCH = 50;
const operators = [{ user: ADM_USER, quota: 9999 }];

function onlyDigits(v) {
  return String(v || "").replace(/[^0-9]/g, "");
}

function parseLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function stripePost(path, params) {
  const form = new URLSearchParams();
  const walk = (prefix, val) => {
    if (val === undefined || val === null) return;
    if (typeof val === "object" && !Array.isArray(val)) {
      for (const [k, v] of Object.entries(val)) walk(`${prefix}[${k}]`, v);
    } else {
      form.append(prefix, String(val));
    }
  };
  for (const [k, v] of Object.entries(params || {})) walk(k, v);

  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

function parseCard(raw) {
  const parts = String(raw || "")
    .trim()
    .split(/[|/:;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length < 4) return { ok: false, err: "Use NUMERO|MES|ANO|CVC" };

  const number = onlyDigits(parts[0]);
  const expMonth = Number(onlyDigits(parts[1]));
  let expYear = Number(onlyDigits(parts[2]));
  const cvc = onlyDigits(parts[3]);

  if (expYear > 0 && expYear < 100) expYear += 2000;
  if (number.length < 12 || number.length > 19) return { ok: false, number, err: "Número inválido" };
  if (!expMonth || expMonth < 1 || expMonth > 12) return { ok: false, number, err: "Mês inválido" };
  if (!expYear || expYear < 2024 || expYear > 2045) return { ok: false, number, err: "Ano inválido" };
  if (cvc.length < 3 || cvc.length > 4) return { ok: false, number, err: "CVC inválido" };

  return { ok: true, number, expMonth, expYear, cvc };
}

async function verifyOne(raw) {
  const p = parseCard(raw);
  if (!p.ok) return { raw, apto: false, verdict: "NÃO APTO 😔", msg: p.err };
  if (!STRIPE_SECRET_KEY) {
    return { raw, last4: p.number.slice(-4), apto: false, verdict: "NÃO APTO 😔", msg: "STRIPE_SECRET_KEY ausente" };
  }
  try {
    const pm = await stripePost("/payment_methods", {
      type: "card",
      card: { number: p.number, exp_month: p.expMonth, exp_year: p.expYear, cvc: p.cvc }
    });
    const cust = await stripePost("/customers", {
      payment_method: pm.id,
      metadata: { mode: "setup_intent_no_charge" }
    });
    const si = await stripePost("/setup_intents", {
      customer: cust.id,
      payment_method: pm.id,
      usage: "off_session",
      confirm: true
    });
    const apto = si.status === "succeeded";
    return {
      raw,
      last4: pm.card?.last4 || p.number.slice(-4),
      brand: pm.card?.brand || "card",
      apto,
      verdict: apto ? "APTO 😊" : "NÃO APTO 😔",
      msg: si.id
    };
  } catch (err) {
    return { raw, last4: p.number.slice(-4), apto: false, verdict: "NÃO APTO 😔", msg: err.message || "Falha Stripe" };
  }
}

async function verifyBatch(list) {
  const out = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      out[idx] = await verifyOne(list[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

app.post(["/api/adm-login", "/adm-login"], (req, res) => {
  const user = String(req.body?.user || "").trim();
  const pass = String(req.body?.pass || "");
  if (user === ADM_USER && pass === ADM_PASS) return res.json({ ok: true, user });
  return res.status(401).json({ ok: false, error: "Credenciais inválidas" });
});

app.post(["/api/verify", "/verify"], async (req, res) => {
  const line = String(req.body?.card || req.body?.line || "").trim();
  if (!line) return res.status(400).json({ ok: false, error: "Cartão vazio" });
  return res.json({ ok: true, result: await verifyOne(line) });
});

app.post(["/api/verify-batch", "/verify-batch"], async (req, res) => {
  const list = Array.isArray(req.body?.items)
    ? req.body.items.map((x) => String(x || "").trim()).filter(Boolean)
    : parseLines(req.body?.text || "");
  if (!list.length) return res.status(400).json({ ok: false, error: "Lista vazia" });
  if (list.length > MAX_BATCH) return res.status(400).json({ ok: false, error: "Máximo de 50 por vez" });
  const results = await verifyBatch(list);
  const liveCount = results.filter((r) => r.apto).length;
  return res.json({
    ok: true,
    total: results.length,
    liveCount,
    notAptCount: results.length - liveCount,
    results
  });
});

app.post(["/api/operators", "/operators"], (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const quota = Math.max(1, Number(req.body?.quota || 10));
  if (!username || password.length < 4) return res.status(400).json({ ok: false, error: "Usuário ou senha inválidos" });
  const found = operators.find((o) => o.user.toLowerCase() === username.toLowerCase());
  if (found) found.quota = quota;
  else operators.push({ user: username, quota });
  return res.json({ ok: true, operators });
});

const CLIENT_JS = [
  "const $ = (id) => document.getElementById(id);",
  "let last = [];",
  "function getLines() {",
  "  return String($('list').value || '').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);",
  "}",
  "function upd() {",
  "  $('cnt').textContent = getLines().length + ' / 50';",
  "}",
  "['input', 'change', 'keyup', 'paste'].forEach((ev) => $('list').addEventListener(ev, () => setTimeout(upd, 0)));",
  "setInterval(upd, 250);",
  "function fmt(r, i) {",
  "  const v = r.verdict || (r.apto ? 'APTO 😊' : 'NÃO APTO 😔');",
  "  const c = r.brand ? r.brand.toUpperCase() + ' •••• ' + r.last4 : r.raw;",
  "  return (i + 1) + '. [' + v + '] ' + c + (r.msg ? ' -> ' + r.msg : '');",
  "}",
  "async function cp(t) {",
  "  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t);",
  "  const ta = document.createElement('textarea');",
  "  ta.value = t;",
  "  document.body.appendChild(ta);",
  "  ta.select();",
  "  document.execCommand('copy');",
  "  ta.remove();",
  "}",
  "$('sair').onclick = () => { $('mainBox').classList.add('hide'); $('loginBox').classList.remove('hide'); };",
  "$('lb').onclick = async () => {",
  "  const r = await fetch('/api/adm-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: $('lu').value.trim(), pass: $('lp').value }) });",
  "  const d = await r.json().catch(() => null);",
  "  if (r.ok && d && d.ok) { $('loginBox').classList.add('hide'); $('mainBox').classList.remove('hide'); upd(); }",
  "  else $('lout').textContent = (d && d.error) || 'Erro';",
  "};",
  "$('b1').onclick = async () => {",
  "  const num = String($('n').value || '').replace(/[^0-9]/g, '');",
  "  const exp = String($('e').value || '').match(/[0-9]+/g) || [];",
  "  const cvc = String($('c').value || '').replace(/[^0-9]/g, '');",
  "  const card = [num, exp[0] || '', exp[1] || '', cvc].filter(Boolean).join('|');",
  "  $('b1').disabled = true;",
  "  $('o1').textContent = 'Verificando...';",
  "  try {",
  "    const r = await fetch('/api/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ card }) });",
  "    const d = await r.json();",
  "    $('o1').textContent = d && d.ok ? fmt(d.result, 0) : ((d && d.error) || 'Erro');",
  "  } catch (err) { $('o1').textContent = err.message; }",
  "  $('b1').disabled = false;",
  "};",
  "$('b2').onclick = async () => {",
  "  upd();",
  "  const items = getLines();",
  "  if (!items.length) return ($('o2').textContent = 'Lista vazia.');",
  "  if (items.length > 50) return ($('o2').textContent = 'Máximo de 50 por vez.');",
  "  $('b2').disabled = true;",
  "  $('o2').textContent = 'Verificando ' + items.length + '...';",
  "  try {",
  "    const r = await fetch('/api/verify-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }) });",
  "    const d = await r.json();",
  "    if (d && d.ok) {",
  "      last = d.results || [];",
  "      $('o2').textContent = 'TOTAL: ' + d.total + ' | APTO 😊: ' + d.liveCount + ' | NÃO APTO 😔: ' + d.notAptCount + '\\n\\n' + last.map(fmt).join('\\n');",
  "    } else $('o2').textContent = (d && d.error) || 'Erro';",
  "  } catch (err) { $('o2').textContent = err.message; }",
  "  $('b2').disabled = false;",
  "};",
  "$('dedup').onclick = () => {",
  "  const u = Array.from(new Set(getLines()));",
  "  $('list').value = u.join('\\n');",
  "  upd();",
  "  $('o2').textContent = 'Únicos: ' + u.length;",
  "};",
  "$('cAptas').onclick = async () => {",
  "  const a = last.filter((x) => Boolean(x.apto));",
  "  if (!a.length) return ($('o2').textContent = 'Nenhuma APTO 😊.');",
  "  const t = a.map(fmt).join('\\n');",
  "  await cp(t);",
  "  $('o2').textContent = 'Copiadas ' + a.length + ' APTO(S):\\n\\n' + t;",
  "};",
  "$('cAll').onclick = async () => {",
  "  if (!$('o2').textContent) return;",
  "  await cp($('o2').textContent);",
  "  $('o2').textContent += '\\n[COPIADO]';",
  "};",
  "$('clr').onclick = () => { $('list').value = ''; last = []; upd(); $('o2').textContent = 'Limpo.'; };",
  "$('ob').onclick = async () => {",
  "  const r = await fetch('/api/operators', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('ou').value.trim(), password: $('op').value, quota: Number($('oq').value || 10) }) });",
  "  const d = await r.json();",
  "  if (d && d.ok) {",
  "    $('olist').textContent = 'Operadores: ' + d.operators.map((o) => o.user + ' (COTA: ' + o.quota + ')').join(' • ');",
  "    $('ou').value = ''; $('op').value = '';",
  "  } else $('olist').textContent = (d && d.error) || 'Erro';",
  "};",
  "upd();"
].join("\n");

app.get("*", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(
    "<!DOCTYPE html><html lang='pt-BR'><head><meta charset='UTF-8'/><meta name='viewport' content='width=device-width,initial-scale=1.0'/><title>tio7 // ADM</title><style>" +
      "*{box-sizing:border-box}" +
      "body{margin:0;min-height:100vh;background-color:#050712;background-image:linear-gradient(rgba(0,240,255,0.04) 1px,transparent 1px),linear-gradient(90deg,rgba(168,85,247,0.04) 1px,transparent 1px),radial-gradient(circle at 50% 0%,rgba(0,240,255,0.12),transparent 55%);background-size:28px 28px,28px 28px,100% 100%;color:#e6f7ff;font-family:monospace;padding:16px}" +
      ".wrap{max-width:520px;margin:0 auto}" +
      ".top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;background:rgba(9,15,32,0.92);border:1px solid rgba(0,240,255,0.25);box-shadow:0 0 24px rgba(0,240,255,0.08);border-radius:16px;padding:14px 16px;margin-bottom:16px}" +
      ".brand{font-size:22px;font-weight:900;letter-spacing:1px;color:#ffffff;text-shadow:0 0 12px rgba(0,240,255,0.45)}" +
      ".badge-adm{background:rgba(168,85,247,0.16);color:#d8b4fe;border:1px solid #a855f7;border-radius:999px;padding:4px 11px;font-size:11px;font-weight:800;box-shadow:0 0 12px rgba(168,85,247,0.35)}" +
      ".quota{color:#00f0ff;font-size:12px;font-weight:800;letter-spacing:0.6px}" +
      ".sair{background:rgba(127,29,29,0.35);color:#fca5a5;border:1px solid #ef4444;border-radius:10px;padding:8px 16px;font-size:12px;font-weight:900;letter-spacing:1px;cursor:pointer;box-shadow:0 0 14px rgba(239,68,68,0.25)}" +
      ".box{background:rgba(8,13,28,0.94);border:1px solid rgba(0,240,255,0.22);border-top:2px solid #00f0ff;box-shadow:0 12px 32px rgba(0,0,0,0.55),0 0 22px rgba(0,240,255,0.07);border-radius:18px;padding:20px 18px;margin-bottom:18px}" +
      ".title{display:flex;align-items:flex-start;gap:10px;color:#00f0ff;font-weight:900;font-size:18px;line-height:1.25;letter-spacing:0.6px;margin-bottom:14px;text-shadow:0 0 12px rgba(0,240,255,0.3)}" +
      ".diamond{color:#c084fc;font-size:14px;line-height:1.35;text-shadow:0 0 10px rgba(192,132,252,0.8)}" +
      "input,textarea{width:100%;background:#050814;border:1px solid rgba(56,189,248,0.24);border-radius:12px;padding:13px 14px;color:#e6f7ff;font-family:inherit;font-size:14px;margin-bottom:10px;outline:none}" +
      "input:focus,textarea:focus{border-color:#00f0ff;box-shadow:0 0 12px rgba(0,240,255,0.2)}" +
      ".g2{display:grid;grid-template-columns:1.45fr 1fr;gap:10px}" +
      ".btn{width:100%;background:linear-gradient(180deg,rgba(16,185,129,0.22),rgba(5,150,105,0.16));color:#6ee7b7;border:1px solid #10b981;border-radius:12px;padding:14px 12px;font-family:inherit;font-size:13px;font-weight:900;letter-spacing:0.7px;cursor:pointer;box-shadow:0 0 18px rgba(16,185,129,0.22)}" +
      ".row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}" +
      ".sub{background:rgba(15,23,42,0.95);color:#bae6fd;border:1px solid rgba(56,189,248,0.3);border-radius:9px;padding:8px 11px;font-family:inherit;font-size:11px;font-weight:800;cursor:pointer}" +
      "pre{background:#040711;border:1px solid rgba(56,189,248,0.18);border-radius:12px;padding:12px;min-height:84px;max-height:250px;overflow:auto;white-space:pre-wrap;font-size:12px;color:#a7f3d0;margin-top:10px}" +
      ".hide{display:none}" +
      "</style></head><body><div class='wrap'>" +
      "<div class='top'><div style='display:flex;align-items:center;gap:10px;flex-wrap:wrap'><span class='brand'>tio7</span><span class='badge-adm'>ADMIN</span><span class='quota'>COTA: 9999</span></div><button id='sair' class='sair' type='button'>SAIR</button></div>" +
      "<div id='loginBox' class='box hide'><div class='title'><span class='diamond'>&#9670;</span><span>LOGIN ADMIN</span></div><input id='lu' placeholder='Usuário'/><input id='lp' type='password' placeholder='Senha'/><button id='lb' class='btn' type='button'>ENTRAR</button><pre id='lout' style='min-height:44px'></pre></div>" +
      "<div id='mainBox'>" +
      "<div class='box'><div class='title'><span class='diamond'>&#9670;</span><span>VALIDAR CARTÃO PARA ASSINATURA</span></div><div class='g2'><input id='n' placeholder='Número do cartão'/><input id='e' placeholder='MM / AA'/></div><input id='c' placeholder='CVC'/><button id='b1' class='btn' type='button'>VERIFICAR APTIDÃO PARA ASSINATURA</button><pre id='o1'>Pronto.</pre></div>" +
      "<div class='box'><div class='title'><span class='diamond'>&#9670;</span><span>LISTA EM LOTE (ATÉ 50 POR VEZ)</span></div><div style='display:flex;justify-content:space-between;font-size:11px;color:#7dd3fc;margin-bottom:6px'><span>NUMERO|MES|ANO|CVC</span><span id='cnt'>0 / 50</span></div><textarea id='list' rows='6' placeholder='4242424242424242|12|2028|123'></textarea><button id='b2' class='btn' type='button'>VERIFICAR LISTA (ATÉ 50 • 5 SIMULTÂNEOS)</button><div class='row'><button id='dedup' class='sub' type='button'>TIRAR DUPLICADOS</button><button id='cAptas' class='sub' type='button'>COPIAR APTAS 😊</button><button id='cAll' class='sub' type='button'>COPIAR TUDO</button><button id='clr' class='sub' type='button'>LIMPAR</button></div><pre id='o2'>Pronto.</pre></div>" +
      "<div class='box'><div class='title'><span class='diamond'>&#9670;</span><span>PAINEL ADMIN // GERENCIAR OPERADORES</span></div><input id='ou' placeholder='Novo usuário'/><input id='op' type='password' placeholder='Senha (mín. 4)'/><input id='oq' type='number' value='10'/><button id='ob' class='btn' type='button'>SALVAR OPERADOR</button><div id='olist' style='margin-top:10px;font-size:12px;color:#93c5fd'>Operadores: admin (COTA: 9999)</div></div>" +
      "</div></div><script>" + CLIENT_JS + "</script></body></html>"
  );
});

if (require.main === module) app.listen(PORT, () => console.log("Rodando na", PORT));
module.exports = (req, res) => app(req, res);
