const express = require("express");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const ADM_USER = String(process.env.ADM_USER || "admin").trim();
const ADM_PASS = String(process.env.ADM_PASS || "admin123");
const CONCURRENCY_LIMIT = 5;
const MAX_BATCH_SIZE = 50;

const operators = [
  { user: ADM_USER, quota: 9999, role: "ADMIN" }
];

async function stripePost(path, paramsObj) {
  const form = new URLSearchParams();
  function appendFields(prefix, val) {
    if (val === undefined || val === null) return;
    if (typeof val === "object" && !Array.isArray(val)) {
      for (const [k, v] of Object.entries(val)) {
        appendFields(`${prefix}[${k}]`, v);
      }
    } else {
      form.append(prefix, String(val));
    }
  }
  for (const [key, value] of Object.entries(paramsObj || {})) {
    appendFields(key, value);
  }

  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Erro Stripe HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function parseCardInput(rawInput) {
  const cleaned = String(rawInput || "").trim();
  if (!cleaned) return { valid: false, error: "Dados vazios" };

  const parts = cleaned
    .split(/[|/:;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length < 4) {
    return { valid: false, error: "Use NUMERO|MES|ANO|CVC" };
  }

  const number = parts[0].replace(/\D/g, "");
  const expMonth = Number(parts[1].replace(/\D/g, ""));
  let expYear = Number(parts[2].replace(/\D/g, ""));
  const cvc = parts[3].replace(/\D/g, "");

  if (number.length < 12 || number.length > 19) {
    return { valid: false, number, error: "Número inválido" };
  }
  if (!expMonth || expMonth < 1 || expMonth > 12) {
    return { valid: false, number, error: "Mês inválido" };
  }
  if (expYear > 0 && expYear < 100) expYear += 2000;
  if (!expYear || expYear < 2024 || expYear > 2045) {
    return { valid: false, number, error: "Ano inválido" };
  }
  if (cvc.length < 3 || cvc.length > 4) {
    return { valid: false, number, error: "CVC inválido" };
  }

  return { valid: true, number, expMonth, expYear, cvc };
}

async function verifySingleCard(rawLine) {
  const started = Date.now();
  const parsed = parseCardInput(rawLine);

  if (!parsed.valid) {
    return {
      raw: rawLine,
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      message: parsed.error
    };
  }

  if (!STRIPE_SECRET_KEY) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      message: "STRIPE_SECRET_KEY não configurada na Vercel"
    };
  }

  try {
    const pm = await stripePost("/payment_methods", {
      type: "card",
      card: {
        number: parsed.number,
        exp_month: parsed.expMonth,
        exp_year: parsed.expYear,
        cvc: parsed.cvc
      }
    });

    const customer = await stripePost("/customers", {
      payment_method: pm.id,
      metadata: {
        app: "tio7-validator",
        mode: "setup_intent_no_charge",
        last4: pm.card?.last4 || parsed.number.slice(-4)
      }
    });

    const setupIntent = await stripePost("/setup_intents", {
      customer: customer.id,
      payment_method: pm.id,
      usage: "off_session",
      confirm: true
    });

    const isApto = setupIntent.status === "succeeded";

    return {
      raw: rawLine,
      last4: pm.card?.last4 || parsed.number.slice(-4),
      brand: pm.card?.brand || "card",
      apto: isApto,
      verdict: isApto ? "APTO 😊" : "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      setupIntentId: setupIntent.id,
      message: isApto ? "Apto para assinatura (sem cobrança)" : "Status: " + setupIntent.status
    };
  } catch (err) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      message: err.message || "Falha na validação"
    };
  }
}

async function verifyBatchConcurrent(items, concurrency = CONCURRENCY_LIMIT) {
  const output = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) break;
      output[current] = await verifySingleCard(items[current]);
    }
  }

  const workersCount = Math.min(concurrency, items.length);
  const workers = [];
  for (let i = 0; i < workersCount; i++) workers.push(worker());
  await Promise.all(workers);
  return output;
}

app.get(["/api/health", "/health"], (req, res) => {
  res.json({
    ok: true,
    service: "tio7-validator",
    chargesEnabled: false,
    maxBatchSize: MAX_BATCH_SIZE,
    concurrentWorkers: CONCURRENCY_LIMIT,
    stripeConfigurada: Boolean(STRIPE_SECRET_KEY)
  });
});

app.post(["/api/adm-login", "/adm-login"], (req, res) => {
  const user = String(req.body?.user || "").trim();
  const pass = String(req.body?.pass || "");
  if (user === ADM_USER && pass === ADM_PASS) {
    return res.json({ ok: true, user });
  }
  return res.status(401).json({ ok: false, error: "Usuário ou senha ADM inválidos." });
});

app.post(["/api/verify", "/verify"], async (req, res) => {
  try {
    const line = String(req.body?.card || req.body?.line || "").trim();
    if (!line) return res.status(400).json({ ok: false, error: "Informe os dados do cartão." });
    const result = await verifySingleCard(line);
    return res.json({ ok: true, charged: false, result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Erro interno" });
  }
});

app.post(["/api/verify-batch", "/verify-batch"], async (req, res) => {
  try {
    const rawList = Array.isArray(req.body?.items)
      ? req.body.items.map((l) => String(l || "").trim()).filter(Boolean)
      : String(req.body?.text || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);

    if (!rawList.length) {
      return res.status(400).json({ ok: false, error: "Cole pelo menos 1 cartão na lista." });
    }
    if (rawList.length > MAX_BATCH_SIZE) {
      return res.status(400).json({ ok: false, error: `Limite de ${MAX_BATCH_SIZE} cartões por vez.` });
    }

    const results = await verifyBatchConcurrent(rawList, CONCURRENCY_LIMIT);
    const liveCount = results.filter((r) => r.apto).length;

    return res.json({
      ok: true,
      charged: false,
      maxBatchSize: MAX_BATCH_SIZE,
      concurrentWorkers: CONCURRENCY_LIMIT,
      total: results.length,
      liveCount,
      notAptCount: results.length - liveCount,
      results
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Erro interno" });
  }
});

app.post(["/api/operators", "/operators"], (req, res) => {
  const newUser = String(req.body?.username || "").trim();
  const newPass = String(req.body?.password || "");
  const quota = Math.max(1, Number(req.body?.quota || 10));

  if (!newUser || newPass.length < 4) {
    return res.status(400).json({ ok: false, error: "Usuário obrigatório e senha com mín. 4 caracteres." });
  }

  const existing = operators.find((o) => o.user.toLowerCase() === newUser.toLowerCase());
  if (existing) {
    existing.quota = quota;
  } else {
    operators.push({ user: newUser, quota, role: "OPERADOR" });
  }

  return res.json({ ok: true, operators });
});

function renderHtml() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>tio7 // VALIDADOR</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background-color: #070913;
      background-image:
        linear-gradient(rgba(0, 229, 255, 0.05) 1px, transparent 1px),
        linear-gradient(90deg, rgba(0, 229, 255, 0.05) 1px, transparent 1px);
      background-size: 26px 26px;
      color: #e6f7ff;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      padding: 14px;
    }
    .wrap { max-width: 540px; margin: 0 auto; }
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      background: rgba(10, 15, 30, 0.92);
      border: 1px solid rgba(0, 229, 255, 0.25);
      border-radius: 14px;
      padding: 12px 14px;
      margin-bottom: 16px;
      box-shadow: 0 0 22px rgba(0, 229, 255, 0.08);
    }
    .brand { font-size: 20px; font-weight: 800; letter-spacing: 1px; color: #ffffff; }
    .badge-admin {
      background: rgba(168, 85, 247, 0.18);
      border: 1px solid #a855f7;
      color: #e9d5ff;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
    }
    .quota-txt { font-size: 12px; color: #00f0ff; font-weight: 700; }
    .btn-sair {
      background: rgba(190, 18, 60, 0.22);
      border: 1px solid #f43f5e;
      color: #ffe4e6;
      padding: 7px 14px;
      border-radius: 10px;
      font-weight: 800;
      font-size: 12px;
      cursor: pointer;
    }
    .panel {
      position: relative;
      background: rgba(9, 14, 28, 0.94);
      border: 1px solid rgba(0, 229, 255, 0.28);
      border-radius: 18px;
      padding: 18px;
      margin-bottom: 16px;
      box-shadow: 0 0 28px rgba(0, 229, 255, 0.08);
    }
    .panel::before {
      content: "";
      position: absolute;
      top: 0;
      left: 18px;
      right: 18px;
      height: 2px;
      background: linear-gradient(90deg, transparent, #00f0ff, #a855f7, transparent);
    }
    .sec-title {
      font-size: 19px;
      font-weight: 800;
      line-height: 1.2;
      color: #00f0ff;
      text-shadow: 0 0 12px rgba(0, 240, 255, 0.35);
      margin: 0 0 14px;
      display: flex;
      gap: 8px;
      align-items: flex-start;
    }
    .diamond { color: #c084fc; font-size: 15px; margin-top: 2px; }
    .row-2 { display: grid; grid-template-columns: 1.5fr 1fr; gap: 10px; margin-bottom: 10px; }
    input, textarea {
      width: 100%;
      background: #060914;
      border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 12px;
      padding: 13px 14px;
      color: #e6f7ff;
      font-family: inherit;
      font-size: 14px;
      margin-bottom: 10px;
      outline: none;
    }
    input:focus, textarea:focus {
      border-color: #00f0ff;
      box-shadow: 0 0 10px rgba(0, 240, 255, 0.2);
    }
    .btn-neon-green {
      width: 100%;
      background: linear-gradient(180deg, #059669 0%, #065f46 100%);
      border: 1px solid #10b981;
      color: #a7f3d0;
      padding: 14px 16px;
      border-radius: 12px;
      font-family: inherit;
      font-size: 15px;
      font-weight: 800;
      line-height: 1.25;
      letter-spacing: 0.6px;
      cursor: pointer;
      box-shadow: 0 0 18px rgba(16, 185, 129, 0.25);
    }
    .btn-neon-green:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-group { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
    .btn-sub {
      background: #0b1224;
      border: 1px solid rgba(0, 240, 255, 0.3);
      color: #bae6fd;
      padding: 9px 11px;
      border-radius: 10px;
      font-family: inherit;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
    }
    .meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: #7dd3fc;
      margin-bottom: 6px;
    }
    pre.log {
      background: #050811;
      border: 1px solid rgba(0, 240, 255, 0.2);
      border-radius: 12px;
      padding: 12px;
      min-height: 110px;
      max-height: 280px;
      overflow: auto;
      white-space: pre-wrap;
      font-size: 12px;
      color: #dcfce7;
      margin: 12px 0 0;
    }
    .hidden { display: none; }
    .op-list { margin-top: 10px; font-size: 12px; color: #93c5fd; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="brand">tio7</span>
        <span class="badge-admin">ADMIN</span>
        <span id="quota-display" class="quota-txt">COTA: 9999</span>
      </div>
      <button id="btn-sair" class="btn-sair" type="button">SAIR</button>
    </div>

    <div id="login-box" class="panel hidden">
      <div class="sec-title"><span class="diamond">◇</span><div>ACESSO ADMIN</div></div>
      <input id="adm-user" type="text" placeholder="Usuário admin" />
      <input id="adm-pass" type="password" placeholder="Senha admin" />
      <button id="btn-login" class="btn-neon-green" type="button">ENTRAR NO PAINEL</button>
      <pre id="login-status" class="log" style="min-height:48px;">Modo liberado. Use SAIR para bloquear ou entre com credenciais.</pre>
    </div>

    <div id="app-body">
      <div class="panel">
        <div class="sec-title">
          <span class="diamond">◇</span>
          <div>VALIDAR CARTÃO<br/>PARA ASSINATURA</div>
        </div>
        <div class="row-2">
          <input id="cc-num" type="text" placeholder="Número do cartão" style="margin-bottom:0;" />
          <input id="cc-exp" type="text" placeholder="MM / AA" style="margin-bottom:0;" />
        </div>
        <input id="cc-cvc" type="text" placeholder="CVC (ex: 123)" />
        <button id="btn-single" class="btn-neon-green" type="button">
          VERIFICAR APTIDÃO<br/>PARA ASSINATURA
        </button>
        <pre id="single-log" class="log">Aguardando cartão (SetupIntent off_session • sem cobrança).</pre>
      </div>

      <div class="panel">
        <div class="sec-title">
          <span class="diamond">◇</span>
          <div>LISTA EM LOTE<br/>(ATÉ 50 POR VEZ)</div>
        </div>
        <div class="meta">
          <span>1 cartão por linha (NUMERO|MES|ANO|CVC)</span>
          <span id="list-count">0 / 50</span>
        </div>
        <textarea id="batch-list" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>
        <button id="btn-batch" class="btn-neon-green" type="button">
          VERIFICAR LISTA<br/>(ATÉ 50 • 5 SIMULTÂNEOS)
        </button>
        <div class="btn-group">
          <button id="btn-dedup" class="btn-sub" type="button">TIRAR DUPLICADOS</button>
          <button id="btn-copy-aptas" class="btn-sub" type="button">COPIAR APTAS 😊</button>
          <button id="btn-copy-all" class="btn-sub" type="button">COPIAR TUDO</button>
          <button id="btn-clear" class="btn-sub" type="button">LIMPAR</button>
        </div>
        <pre id="batch-log" class="log">Pronto para verificar até 50 cartões por vez sem cobrança.</pre>
      </div>

      <div class="panel">
        <div class="sec-title">
          <span class="diamond">◇</span>
          <div>PAINEL ADMIN //<br/>GERENCIAR OPERADORES</div>
        </div>
        <input id="op-user" type="text" placeholder="Novo usuário" />
        <input id="op-pass" type="password" placeholder="Senha (mín. 4)" />
        <input id="op-quota" type="number" value="10" min="1" />
        <button id="btn-add-op" class="btn-neon-green" type="button">SALVAR OPERADOR</button>
        <div id="op-list" class="op-list">Operadores ativos: admin (COTA: 9999)</div>
      </div>
    </div>
  </div>

  <script>
    const loginBox = document.getElementById("login-box");
    const appBody = document.getElementById("app-body");
    const btnSair = document.getElementById("btn-sair");
    const btnLogin = document.getElementById("btn-login");
    const loginStatus = document.getElementById("login-status");

    const ccNum = document.getElementById("cc-num");
    const ccExp = document.getElementById("cc-exp");
    const ccCvc = document.getElementById("cc-cvc");
    const btnSingle = document.getElementById("btn-single");
    const singleLog = document.getElementById("single-log");

    const batchList = document.getElementById("batch-list");
    const listCount = document.getElementById("list-count");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnCopyAptas = document.getElementById("btn-copy-aptas");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const batchLog = document.getElementById("batch-log");

    const opUser = document.getElementById("op-user");
    const opPass = document.getElementById("op-pass");
    const opQuota = document.getElementById("op-quota");
    const btnAddOp = document.getElementById("btn-add-op");
    const opList = document.getElementById("op-list");

    let lastBatchResults = [];

    function getLines() {
      return batchList.value.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
    }

    function updateCounter() {
      const n = getLines().length;
      listCount.textContent = n + " / 50";
    }

    ["input", "change", "keyup", "paste"].forEach((ev) => {
      batchList.addEventListener(ev, () => setTimeout(updateCounter, 0));
    });
    setInterval(updateCounter, 600);

    function formatResult(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const label = item.brand ? item.brand.toUpperCase() + " •••• " + item.last4 : item.raw;
      const info = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
      return (idx + 1) + ". [" + verdict + "] " + label + info;
    }

    async function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }

    btnSair.addEventListener("click", () => {
      appBody.classList.add("hidden");
      loginBox.classList.remove("hidden");
      loginStatus.textContent = "Sessão encerrada.";
    });

    btnLogin.addEventListener("click", async () => {
      const user = document.getElementById("adm-user").value.trim();
      const pass = document.getElementById("adm-pass").value;
      loginStatus.textContent = "Entrando...";
      try {
        const r = await fetch("/api/adm-login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user, pass })
        });
        const data = await r.json().catch(() => null);
        if (r.ok && data && data.ok) {
          loginBox.classList.add("hidden");
          appBody.classList.remove("hidden");
        } else {
          loginStatus.textContent = (data && data.error) || "Falha no login.";
        }
      } catch (err) {
        loginStatus.textContent = "Erro: " + err.message;
      }
    });

    btnSingle.addEventListener("click", async () => {
      const num = ccNum.value.replace(/\\D/g, "");
      const expParts = ccExp.value.split(/[^0-9]+/).filter(Boolean);
      const mm = expParts[0] || "";
      const aa = expParts[1] || "";
      const cvc = ccCvc.value.replace(/\\D/g, "");
      const line = [num, mm, aa, cvc].filter(Boolean).join("|");

      if (!line) {
        singleLog.textContent = "[ERRO] Preencha o cartão.";
        return;
      }

      btnSingle.disabled = true;
      singleLog.textContent = "Validando aptidão para assinatura (sem cobrança)...";
      try {
      
