
const express = require("express");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const ADM_USER = String(process.env.ADM_USER || "admin").trim();
const ADM_PASS = String(process.env.ADM_PASS || "admin123");
const CONCURRENCY_LIMIT = 5;

let stripeClient = null;
let stripeLoadError = null;

function getStripe() {
  if (!STRIPE_SECRET_KEY) {
    return { client: null, error: "STRIPE_SECRET_KEY não configurada na Vercel." };
  }
  if (stripeClient) {
    return { client: stripeClient, error: null };
  }
  try {
    const Stripe = require("stripe");
    stripeClient = new Stripe(STRIPE_SECRET_KEY);
    return { client: stripeClient, error: null };
  } catch (err) {
    stripeLoadError = err.message || "Falha ao carregar módulo stripe";
    return { client: null, error: stripeLoadError };
  }
}

function parseCardLine(line) {
  const cleaned = String(line || "").trim();
  if (!cleaned) return { valid: false, error: "Linha vazia" };

  const parts = cleaned
    .split(/[|/:;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length < 4) {
    return { valid: false, error: "Formato inválido (use NUMERO|MES|ANO|CVC)" };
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
  const parsed = parseCardLine(rawLine);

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

  const { client: stripe, error: keyErr } = getStripe();
  if (!stripe) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      message: keyErr
    };
  }

  try {
    const pm = await stripe.paymentMethods.create({
      type: "card",
      card: {
        number: parsed.number,
        exp_month: parsed.expMonth,
        exp_year: parsed.expYear,
        cvc: parsed.cvc
      }
    });

    const customer = await stripe.customers.create({
      payment_method: pm.id,
      metadata: {
        app: "nexus-terminal-adm",
        mode: "setup_intent_no_charge",
        last4: pm.card?.last4 || parsed.number.slice(-4)
      }
    });

    const setupIntent = await stripe.setupIntents.create({
      customer: customer.id,
      payment_method: pm.id,
      usage: "off_session",
      confirm: true
    });

    const isLive = setupIntent.status === "succeeded";

    return {
      raw: rawLine,
      last4: pm.card?.last4 || parsed.number.slice(-4),
      brand: pm.card?.brand || "card",
      apto: isLive,
      verdict: isLive ? "APTO 😊" : "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      setupIntentId: setupIntent.id,
      message: isLive ? "SetupIntent confirmado (sem cobrança)" : "Status: " + setupIntent.status
    };
  } catch (err) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      ms: Date.now() - started,
      message: err.message || "Falha na validação Stripe"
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
    service: "nexus-terminal-adm",
    chargesEnabled: false,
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

    if (!rawList.length) return res.status(400).json({ ok: false, error: "Lista vazia para verificar." });
    if (rawList.length > 50) return res.status(400).json({ ok: false, error: "Máximo de 50 itens por lote." });

    const results = await verifyBatchConcurrent(rawList, CONCURRENCY_LIMIT);
    const liveCount = results.filter((r) => r.apto).length;

    return res.json({
      ok: true,
      charged: false,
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

function renderTerminalHtml() {
  return `<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>NEXUS TERMINAL // ADM</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: radial-gradient(circle at top, #102033 0%, #05080f 75%);
      color: #e6edf3;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      padding: 16px;
    }
    .wrap { max-width: 820px; margin: 0 auto; }
    .top-banner {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      background: #0b111a;
      border: 1px solid #223044;
      border-radius: 10px;
      padding: 12px 16px;
      margin-bottom: 14px;
    }
    .brand { font-size: 16px; font-weight: 700; color: #58a6ff; }
    .sub { font-size: 11px; color: #8b949e; }
    .card {
      background: rgba(11, 16, 24, 0.94);
      border: 1px solid #202c3d;
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 14px;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
    }
    .hidden { display: none; }
    label { display: block; font-size: 12px; color: #9fb0c7; margin-bottom: 6px; }
    input, textarea {
      width: 100%;
      background: #05080e;
      color: #7ee787;
      border: 1px solid #2a394e;
      border-radius: 6px;
      padding: 10px;
      font-family: inherit;
      font-size: 13px;
      margin-bottom: 10px;
    }
    button {
      background: #1f883d;
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 10px 14px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    button.secondary {
      background: #1c232d;
      color: #d0d7de;
      border: 1px solid #303b4b;
    }
    button.warn { background: #9a6700; color: #fff; }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .stats {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
      margin-bottom: 12px;
    }
    .stat-box {
      background: #060a11;
      border: 1px solid #1e2a3b;
      border-radius: 8px;
      padding: 10px;
      text-align: center;
    }
    .stat-num { font-size: 18px; font-weight: 700; }
    .stat-lbl { font-size: 11px; color: #8b949e; }
    .pill {
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 999px;
      background: #11231b;
      color: #7ee787;
      border: 1px solid #224536;
    }
    .pill.bad {
      background: #2c1317;
      color: #ff7b72;
      border-color: #5a2229;
    }
    .meta-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: #8b949e;
      margin-bottom: 6px;
      gap: 8px;
      flex-wrap: wrap;
    }
    pre.console {
      background: #05080e;
      border: 1px solid #1d2838;
      border-radius: 8px;
      padding: 12px;
      min-height: 150px;
      max-height: 360px;
      overflow: auto;
      white-space: pre-wrap;
      margin: 12px 0 0;
      font-size: 12px;
      color: #d6dee8;
      line-height: 1.45;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top-banner">
      <div>
        <div class="brand">NEXUS TERMINAL // PAINEL ADM</div>
        <div class="sub">SetupIntent (off_session) • Sem cobrança • Simultâneo: até 5</div>
      </div>
      <div class="row">
        <span id="stripe-pill" class="pill">Checando API...</span>
        <button id="btn-lock" type="button" class="warn hidden">BLOQUEAR ADM</button>
      </div>
    </div>

    <div id="adm-login-card" class="card">
      <div style="font-size:14px;font-weight:700;margin-bottom:10px;">ACESSO ADMINISTRATIVO (ADM)</div>
      <form id="adm-form">
        <label for="adm-user">Usuário ADM</label>
        <input id="adm-user" type="text" placeholder="admin" required />
        <label for="adm-pass">Senha ADM</label>
        <input id="adm-pass" type="password" placeholder="••••••" required />
        <div class="row">
          <button type="submit">ENTRAR COMO ADM</button>
          <button id="btn-direct-open" type="button" class="secondary">ABRIR PAINEL DIRETO</button>
        </div>
      </form>
      <pre id="adm-msg" class="console" style="min-height:60px;">Aguardando login ADM...</pre>
    </div>

    <div id="panel-card" class="card hidden">
      <div class="stats">
        <div class="stat-box">
          <div id="st-total" class="stat-num">0</div>
          <div class="stat-lbl">VERIFICADOS</div>
        </div>
        <div class="stat-box">
          <div id="st-apto" class="stat-num" style="color:#7ee787;">0</div>
          <div class="stat-lbl">APTOS 😊</div>
        </div>
        <div class="stat-box">
          <div id="st-napto" class="stat-num" style="color:#ff7b72;">0</div>
          <div class="stat-lbl">NÃO APTOS 😔</div>
        </div>
      </div>

      <label for="single-input">Verificação unitária (NUMERO|MES|ANO|CVC)</label>
      <div class="row">
        <input id="single-input" type="text" placeholder="4242424242424242|12|2028|123" style="margin-bottom:0;flex:1;min-width:210px;" />
        <button id="btn-single" type="button">VERIFICAR UNIDADE</button>
      </div>

      <hr style="border:none;border-top:1px solid #1f2b3c;margin:16px 0;" />

      <div class="meta-bar">
        <label for="batch-input" style="margin-bottom:0;">Verificação em lote / lista (1 por linha, máx. 50)</label>
        <span id="batch-counter">0 linha(s)</span>
      </div>
      <textarea id="batch-input" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>

      <div class="row">
        <button id="btn-batch" type="button">VERIFICAR VÁRIAS</button>
        <button id="btn-dedup" type="button" class="secondary">TIRAR DUPLICADOS</button>
        <button id="btn-copy-aptas" type="button" class="secondary">COPIAR APTAS 😊</button>
        <button id="btn-copy-all" type="button" class="secondary">COPIAR TUDO</button>
        <button id="btn-clear" type="button" class="secondary">LIMPAR</button>
      </div>

      <pre id="output-box" class="console">Painel ADM pronto. Cole uma linha ou lista para verificar.</pre>
    </div>
  </div>

  <script>
    const stripePill = document.getElementById("stripe-pill");
    const btnLock = document.getElementById("btn-lock");
    const admLoginCard = document.getElementById("adm-login-card");
    const panelCard = document.getElementById("panel-card");
    const admForm = document.getElementById("adm-form");
    const admMsg = document.getElementById("adm-msg");
    const btnDirectOpen = document.getElementById("btn-direct-open");

    const stTotal = document.getElementById("st-total");
    const stApto = document.getElementById("st-apto");
    const stNapto = document.getElementById("st-napto");

    const singleInput = document.getElementById("single-input");
    const btnSingle = document.getElementById("btn-single");
    const batchInput = document.getElementById("batch-input");
    const batchCounter = document.getElementById("batch-counter");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnCopyAptas = document.getElementById("btn-copy-aptas");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const outputBox = document.getElementById("output-box");

    let lastResults = [];

    function setStats(total, aptos, naptos) {
      stTotal.textContent = String(total);
      stApto.textContent = String(aptos);
      stNapto.textContent = String(naptos);
    }

    function unlockPanel(infoText) {
      admLoginCard.classList.add("hidden");
      panelCard.classList.remove("hidden");
      btnLock.classList.remove("hidden");
      if (infoText) outputBox.textContent = infoText;
      updateCounter();
    }

    function lockPanel() {
      panelCard.classList.add("hidden");
      btnLock.classList.add("hidden");
      admLoginCard.classList.remove("hidden");
      admMsg.textContent = "Painel ADM bloqueado.";
    }

    btnDirectOpen.addEventListener("click", () => {
      unlockPanel("Painel ADM aberto (modo direto). Cole uma linha ou lista para verificar.");
    });

    btnLock.addEventListener("click", lockPanel);

    admForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const user = document.getElementById("adm-user").value.trim();
      const pass = document.getElementById("adm-pass").value;
      admMsg.textContent = "Validando credenciais ADM...";
      try {
        const r = await fetch("/api/adm-login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user, pass })
        });
        const data = await r.json().catch(() => null);
        if (r.ok && data && data.ok) {
          unlockPanel("ADM autenticado (" + data.user + "). Pronto para verificar.");
        } else {
          admMsg.textContent = "[FALHA] " + ((data && data.error) || "Credenciais inválidas.");
        }
      } catch (err) {
        admMsg.textContent = "[ERRO] " + err.message;
      }
    });

    function getLines() {
      return batchInput.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }

    function updateCounter() {
      batchCounter.textContent = getLines().length + " linha(s)";
    }

    ["input", "change", "keyup", "paste"].forEach((ev) => {
      batchInput.addEventListener(ev, () => setTimeout(updateCounter, 0));
    });
    setInterval(updateCounter, 600);

    function formatItem(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const cardInfo = item.brand ? item.brand.toUpperCase() + " •••• " + item.last4 : item.raw;
      const msInfo = typeof item.ms === "number" ? " (" + item.ms + "ms)" : "";
      const detail = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
      return (idx + 1) + ". [" + verdict + "] " + cardInfo + msInfo + detail;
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

    async function checkHealth() {
      try {
        const r = await fetch("/api/health");
        const data = await r.json();
        if (data.stripeConfigurada) {
          stripePill.textContent = "Stripe: ATIVA (Sem cobrança)";
          stripePill.classList.remove("bad");
        } else {
          stripePill.textContent = "Stripe: SEM CHAVE (Add STRIPE_SECRET_KEY)";
          stripePill.classList.add("bad");
        }
      } catch {
        stripePill.textContent = "API: SEM CONEXÃO";
        stripePill.classList.add("bad");
      }
    }

    btnSingle.addEventListener("click", async () => {
      const card = singleInput.value.trim();
      if (!card) {
        outputBox.textContent = "[ERRO] Informe uma linha para verificar.";
        return;
      }
      btnSingle.disabled = true;
      outputBox.textContent = "Verificando unidade via SetupIntent (sem cobrança)...";
      try {
        const r = await fetch("/api/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ card })
        });
        const raw = await r.text();
        let data = null;
        try { data = JSON.parse(raw); } catch {}
        if (!data) {
          outputBox.textContent = "[ERRO HTTP " + r.status + "] " + raw.slice(0, 200);
          return;
        }
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha na verificação.");
          return;
        }
        const item = data.result;
        lastResults = [item];
        setStats(1, item.apto ? 1 : 0, item.apto ? 0 : 1);
        outputBox.textContent = formatItem(item, 0);
      } catch (err) {
        outputBox.textContent = "[ERRO] " + err.message;
      } finally {
        btnSingle.disabled = false;
      }
    });

    btnBatch.addEventListener("click", async () => {
      updateCounter();
      const lines = getLines();
      if (!lines.length) {
        outputBox.textContent = "[ERRO] Cole pelo menos uma linha na lista.";
        return;
      }
      btnBatch.disabled = true;
      lastResults = [];
      outputBox.textContent = "Verificando " + lines.length + " item(ns) (até 5 simultâneos, sem cobrança)...";
      try {
        const r = await fetch("/api/verify-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: lines, text: batchInput.value })
        });
        const raw = await r.text();
        let data = null;
        try { data = JSON.parse(raw); } catch {}
        if (!data) {
          outputBox.textContent = "[ERRO HTTP " + r.status + "] " + raw.slice(0, 200);
          return;
        }
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha no lote.");
          return;
        }
        lastResults = Array.isArray(data.results) ? data.results : [];
        const napto = typeof data.notAptCount === "number" ? data.notAptCount : (data.total - data.liveCount);
        setStats(data.total, data.liveCount, napto);
        const linhas = lastResults.map((item, idx) => formatItem(item, idx));
        outputBox.textContent =
          "RESUMO: Total " + data.total + " | APTOS 😊: " + data.liveCount + " | NÃO APTOS 😔: " + napto + "\n\n" +
          linhas.join("\n");
      } catch (err) {
        outputBox.textContent = "[ERRO] " + err.message;
      } finally {
        btnBatch.disabled = false;
      }
    });

    btnDedup.addEventListener("click", () => {
      const lines = getLines();
      const unique = Array.from(new Set(lines));
      const removed = lines.length - unique.length;
      batchInput.value = unique.join("\n");
      updateCounter();
      outputBox.textContent = removed > 0
        ? "Removido(s) " + removed + " duplicado(s). Restam " + unique.length + " linha(s)."
        : "Nenhum duplicado encontrado (" + unique.length + " linha(s)).";
    });

    btnCopyAptas.addEventListener("click", async () => {
      const aptas = lastResults.filter((i) => Boolean(i.apto));
      if (!aptas.length) {
        outputBox.textContent = "[AVISO] Nenhum item APTO 😊 para copiar.";
        return;
      }
      const txt = aptas.map((i, idx) => formatItem(i, idx)).join("\n");
      try {
        await copyText(txt);
        outputBox.textContent = "Copiado(s) " + aptas.length + " APTO(S) 😊:\n\n" + txt;
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnCopyAll.addEventListener("click", async () => {
      const txt = outputBox.textContent || "";
      if (!txt.trim()) {
        outputBox.textContent = "[AVISO] Nada para copiar.";
        return;
      }
      try {
        await copyText(txt);
        outputBox.textContent = txt + "\n\n[COPIADO]";
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnClear.addEventListener("click", () => {
      batchInput.value = "";
      lastResults = [];
      setStats(0, 0, 0);
      updateCounter();
      outputBox.textContent = "Limpo. Pronto para verificar.";
    });

    updateCounter();
    checkHealth();
  </script>
</body>
</html>`;
}

app.get("*", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderTerminalHtml());
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Nexus Terminal ADM rodando na porta ${PORT}`);
  });
}

module.exports = (req, res) => app(req, res);
