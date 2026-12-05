const express = require("express");
const Stripe = require("stripe");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

const CONCURRENCY_LIMIT = 5;

function parseCardLine(line) {
  const cleaned = String(line || "").trim();
  if (!cleaned) {
    return { valid: false, error: "Linha vazia" };
  }

  const parts = cleaned
    .split(/[|/:;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length < 4) {
    return { valid: false, error: "Formato esperado: NUMERO|MES|ANO|CVC" };
  }

  const number = parts[0].replace(/\D/g, "");
  const expMonth = Number(parts[1].replace(/\D/g, ""));
  let expYear = Number(parts[2].replace(/\D/g, ""));
  const cvc = parts[3].replace(/\D/g, "");

  if (number.length < 12 || number.length > 19) {
    return { valid: false, number, error: "Número de cartão inválido" };
  }
  if (!expMonth || expMonth < 1 || expMonth > 12) {
    return { valid: false, number, error: "Mês inválido" };
  }
  if (expYear > 0 && expYear < 100) {
    expYear += 2000;
  }
  if (!expYear || expYear < 2024 || expYear > 2045) {
    return { valid: false, number, error: "Ano inválido" };
  }
  if (cvc.length < 3 || cvc.length > 4) {
    return { valid: false, number, error: "CVC inválido" };
  }

  return { valid: true, number, expMonth, expYear, cvc };
}

// Sem cobrança: PaymentMethod + Customer + SetupIntent (off_session)
async function verifySingleCard(rawLine) {
  const parsed = parseCardLine(rawLine);
  if (!parsed.valid) {
    return {
      raw: rawLine,
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      message: parsed.error
    };
  }

  if (!stripe) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      message: "STRIPE_SECRET_KEY não configurada na Vercel."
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
        app: "nexus-terminal",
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
      setupIntentId: setupIntent.id
    };
  } catch (err) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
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
  for (let i = 0; i < workersCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return output;
}

app.get(["/api/health", "/health"], (req, res) => {
  res.json({
    ok: true,
    service: "nexus-terminal",
    chargesEnabled: false,
    concurrentWorkers: CONCURRENCY_LIMIT,
    stripeConfigurada: Boolean(STRIPE_SECRET_KEY)
  });
});

app.post(["/api/verify", "/verify"], async (req, res) => {
  const line = String(req.body?.card || req.body?.line || "").trim();
  if (!line) {
    return res.status(400).json({ ok: false, error: "Informe os dados do cartão." });
  }
  const result = await verifySingleCard(line);
  return res.json({ ok: true, charged: false, result });
});

app.post(["/api/verify-batch", "/verify-batch"], async (req, res) => {
  const rawList = Array.isArray(req.body?.items)
    ? req.body.items.map((l) => String(l || "").trim()).filter(Boolean)
    : String(req.body?.text || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

  if (!rawList.length) {
    return res.status(400).json({ ok: false, error: "Lista vazia para verificar." });
  }
  if (rawList.length > 50) {
    return res.status(400).json({ ok: false, error: "Máximo de 50 itens por lote." });
  }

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
});

function renderTerminalHtml() {
  return `<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>NEXUS TERMINAL</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: radial-gradient(circle at top, #0d1b2a 0%, #05080f 70%);
      color: #e6edf3;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      padding: 20px;
    }
    .wrap { max-width: 780px; margin: 0 auto; }
    .header { text-align: center; margin-bottom: 20px; }
    .badge { color: #58a6ff; font-size: 12px; letter-spacing: 2px; }
    .title { font-size: 24px; font-weight: 700; margin: 6px 0 0; }
    .subtitle { font-size: 12px; color: #8b949e; margin-top: 6px; }
    .card {
      background: rgba(13, 17, 23, 0.92);
      border: 1px solid #212c3d;
      border-radius: 10px;
      padding: 18px;
      margin-bottom: 16px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    }
    label { display: block; font-size: 12px; color: #8b949e; margin-bottom: 6px; }
    input, textarea {
      width: 100%;
      background: #06090f;
      color: #7ee787;
      border: 1px solid #2b384c;
      border-radius: 6px;
      padding: 10px;
      font-family: inherit;
      font-size: 13px;
      margin-bottom: 12px;
    }
    button {
      background: #1f883d;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 10px 16px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
    }
    button.secondary {
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    .meta-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: #8b949e;
      margin-bottom: 8px;
      gap: 8px;
      flex-wrap: wrap;
    }
    .status-pill {
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      background: #12261e;
      color: #7ee787;
      border: 1px solid #234737;
    }
    pre.console {
      background: #06090f;
      border: 1px solid #1e293b;
      border-radius: 8px;
      padding: 12px;
      min-height: 120px;
      max-height: 340px;
      overflow: auto;
      white-space: pre-wrap;
      margin: 12px 0 0;
      font-size: 12px;
      color: #c9d1d9;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div class="badge">NEXUS TERMINAL</div>
      <h1 class="title">PAINEL DE VERIFICAÇÃO</h1>
      <div class="subtitle">SetupIntent (off_session) • Sem cobrança</div>
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:14px;">
        <span id="stripe-status" class="status-pill">Verificando Stripe...</span>
        <span class="status-pill">Sem cobrança</span>
        <span class="status-pill">Simultâneo: até 5</span>
      </div>

      <label for="single-input">Verificação unitária (NUMERO|MES|ANO|CVC)</label>
      <div class="row">
        <input id="single-input" type="text" placeholder="4242424242424242|12|2028|123" style="margin-bottom:0;flex:1;min-width:220px;" />
        <button id="btn-single" type="button">VERIFICAR UNIDADE</button>
      </div>

      <hr style="border:none;border-top:1px solid #212c3d;margin:18px 0;" />

      <div class="meta-bar">
        <label for="batch-input" style="margin-bottom:0;">Verificação em lote / lista (1 item por linha, máx. 50)</label>
        <span id="batch-counter">0 linha(s) na lista</span>
      </div>
      <textarea id="batch-input" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>

      <div class="row">
        <button id="btn-batch" type="button">VERIFICAR VÁRIAS</button>
        <button id="btn-dedup" type="button" class="secondary">TIRAR DUPLICADOS</button>
        <button id="btn-copy-aptas" type="button" class="secondary">COPIAR APTAS 😊</button>
        <button id="btn-copy-all" type="button" class="secondary">COPIAR TUDO</button>
        <button id="btn-clear" type="button" class="secondary">LIMPAR</button>
      </div>

      <pre id="output-box" class="console">Pronto para verificar.</pre>
    </div>
  </div>

  <script>
    const stripeStatus = document.getElementById("stripe-status");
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

    let lastBatchResults = [];

    function getBatchLines() {
      return batchInput.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }

    function updateBatchCounter() {
      batchCounter.textContent = getBatchLines().length + " linha(s) na lista";
    }

    ["input", "change", "keyup", "paste"].forEach((ev) => {
      batchInput.addEventListener(ev, () => setTimeout(updateBatchCounter, 0));
    });
    setInterval(updateBatchCounter, 600);

    function formatCardLabel(item) {
      return item.brand ? item.brand.toUpperCase() + " •••• " + item.last4 : item.raw;
    }

    function formatResultLine(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const extra = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
      return (idx + 1) + ". [" + verdict + "] " + formatCardLabel(item) + extra;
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
        stripeStatus.textContent = data.stripeConfigurada ? "Stripe: CONFIGURADA" : "Stripe: SEM CHAVE";
      } catch {
        stripeStatus.textContent = "Stripe: SEM CONEXÃO";
      }
    }

    async function runSingleVerification() {
      const card = singleInput.value.trim();
      if (!card) {
        outputBox.textContent = "[ERRO] Informe uma linha para verificar.";
        return;
      }
      btnSingle.disabled = true;
      outputBox.textContent = "Enviando verificação unitária (sem cobrança)...";
      try {
        const r = await fetch("/api/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ card })
        });
        const rawText = await r.text();
        let data = null;
        try { data = JSON.parse(rawText); } catch {}
        if (!data) {
          outputBox.textContent = "[ERRO HTTP " + r.status + "] " + rawText.slice(0, 180);
          return;
        }
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha na verificação.");
          return;
        }
        const item = data.result;
        const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
        const extra = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
        outputBox.textContent = "[" + verdict + "] " + formatCardLabel(item) + extra;
      } catch (err) {
        outputBox.textContent = "[ERRO DE REDE] " + err.message;
      } finally {
        btnSingle.disabled = false;
      }
    }

    btnSingle.addEventListener("click", runSingleVerification);

    btnDedup.addEventListener("click", () => {
      const lines = getBatchLines();
      const unique = Array.from(new Set(lines));
      const removed = lines.length - unique.length;
      batchInput.value = unique.join("\n");
      updateBatchCounter();
      outputBox.textContent = removed > 0
        ? "Removido(s) " + removed + " duplicado(s). Restam " + unique.length + " linha(s)."
        : "Nenhum duplicado encontrado (" + unique.length + " linha(s)).";
    });

    btnCopyAptas.addEventListener("click", async () => {
      const aptas = lastBatchResults.filter((item) => Boolean(item.apto));
      if (!aptas.length) {
        outputBox.textContent = "[AVISO] Nenhuma APTO 😊 para copiar.";
        return;
      }
      const textoAptas = aptas.map((item, idx) => formatResultLine(item, idx)).join("\n");
      try {
        await copyText(textoAptas);
        outputBox.textContent = "Copiado(s) " + aptas.length + " item(ns) APTO 😊:\n\n" + textoAptas;
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnCopyAll.addEventListener("click", async () => {
      const txt = outputBox.textContent || "";
      if (!txt.trim() || txt === "Pronto para verificar.") {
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
      lastBatchResults = [];
      updateBatchCounter();
      outputBox.textContent = "Pronto para verificar.";
    });

    async function runBatchVerification() {
      updateBatchCounter();
      const lines = getBatchLines();
      if (!lines.length) {
        outputBox.textContent = "[ERRO] Cole pelo menos uma linha na caixa de lista.";
        return;
      }
      btnBatch.disabled = true;
      lastBatchResults = [];
      outputBox.textContent = "Enviando " + lines.length + " item(ns) para verificação simultânea (sem cobrança)...";
      try {
        const r = await fetch("/api/verify-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: lines, text: batchInput.value })
        });
        const rawText = await r.text();
        let data = null;
        try { data = JSON.parse(rawText); } catch {}
        if (!data) {
          outputBox.textContent = "[ERRO HTTP " + r.status + "] " + rawText.slice(0, 180);
          return;
        }
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha ao processar lote.");
          return;
        }
        lastBatchResults = Array.isArray(data.results) ? data.results : [];
        const linhas = lastBatchResults.map((item, idx) => formatResultLine(item, idx));
        const naoAptos = typeof data.notAptCount === "number" ? data.notAptCount : (data.total - data.liveCount);
        outputBox.textContent =
          "Concluído: " + data.liveCount + " aptos 😊 | " + naoAptos + " não aptos 😔 (Total: " + data.total + ")\n\n" +
          linhas.join("\n");
      } catch (err) {
        outputBox.textContent = "[ERRO DE REDE] " + err.message;
      } finally {
        btnBatch.disabled = false;
      }
    }

    btnBatch.addEventListener("click", runBatchVerification);

    updateBatchCounter();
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
    console.log(`Nexus Terminal rodando na porta ${PORT}`);
  });
}

module.exports = app;ById("btn-single");
    const batchInput = document.getElementById("batch-input");
    const batchCounter = document.getElementById("batch-counter");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnCopyAptas = document.getElementById("btn-copy-aptas");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const outputBox = document.getElementById("output-box");

    let lastBatchResults = [];

    function getBatchLines() {
      return batchInput.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }

    function updateBatchCounter() {
      batchCounter.textContent = getBatchLines().length + " linha(s) na lista";
    }

    batchInput.addEventListener("input", updateBatchCounter);

    function formatCardLabel(item) {
      return item.brand ? item.brand.toUpperCase() + " •••• " + item.last4 : item.raw;
    }

    function formatResultLine(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const extra = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
      return (idx + 1) + ". [" + verdict + "] " + formatCardLabel(item) + extra;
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
        stripeStatus.textContent = data.stripeConfigurada ? "Stripe: CONFIGURADA" : "Stripe: SEM CHAVE";
      } catch {
        stripeStatus.textContent = "Stripe: SEM CONEXÃO";
      }
    }

    btnSingle.addEventListener("click", async () => {
      const card = singleInput.value.trim();
      if (!card) {
        outputBox.textContent = "[ERRO] Informe uma linha para verificar.";
        return;
      }
      btnSingle.disabled = true;
      outputBox.textContent = "Verificando unidade (sem cobrança)...";
      try {
        const r = await fetch("/api/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ card })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha na verificação.");
          return;
        }
        const item = data.result;
        const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
        const extra = item.message ? " -> " + item.message : item.setupIntentId ? " -> " + item.setupIntentId : "";
        outputBox.textContent = "[" + verdict + "] " + formatCardLabel(item) + extra;
      } catch (err) {
        outputBox.textContent = "[ERRO] " + err.message;
      } finally {
        btnSingle.disabled = false;
      }
    });

    btnDedup.addEventListener("click", () => {
      const lines = getBatchLines();
      const unique = Array.from(new Set(lines));
      const removed = lines.length - unique.length;
      batchInput.value = unique.join("\n");
      updateBatchCounter();
      outputBox.textContent = removed > 0
        ? "Removido(s) " + removed + " duplicado(s). Restam " + unique.length + " linha(s)."
        : "Nenhum duplicado encontrado (" + unique.length + " linha(s)).";
    });

    btnCopyAptas.addEventListener("click", async () => {
      const aptas = lastBatchResults.filter((item) => Boolean(item.apto));
      if (!aptas.length) {
        outputBox.textContent = "[AVISO] Nenhuma APTO 😊 para copiar.";
        return;
      }
      const textoAptas = aptas.map((item, idx) => formatResultLine(item, idx)).join("\n");
      try {
        await copyText(textoAptas);
        outputBox.textContent = "Copiado(s) " + aptas.length + " item(ns) APTO 😊:\n\n" + textoAptas;
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnCopyAll.addEventListener("click", async () => {
      const txt = outputBox.textContent || "";
      if (!txt.trim() || txt === "Pronto para verificar.") {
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
      lastBatchResults = [];
      updateBatchCounter();
      outputBox.textContent = "Pronto para verificar.";
    });

    async function runBatchVerification() {
      const lines = getBatchLines();
      if (!lines.length) {
        outputBox.textContent = "[ERRO] Cole pelo menos uma linha para verificar várias ao mesmo tempo.";
        return;
      }
      btnBatch.disabled = true;
      lastBatchResults = [];
      outputBox.textContent = "Verificando " + lines.length + " item(ns) em paralelo (até 5 simultâneos, sem cobrança)...";
      try {
        const r = await fetch("/api/verify-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: lines })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha ao processar lote.");
          return;
        }
        lastBatchResults = Array.isArray(data.results) ? data.results : [];
        const linhas = lastBatchResults.map((item, idx) => formatResultLine(item, idx));
        const naoAptos = typeof data.notAptCount === "number" ? data.notAptCount : (data.total - data.liveCount);
        outputBox.textContent =
          "Concluído: " + data.liveCount + " aptos 😊 | " + naoAptos + " não aptos 😔 (Total: " + data.total + ")\n\n" +
          linhas.join("\n");
      } catch (err) {
        outputBox.textContent = "[ERRO] " + err.message;
      } finally {
        btnBatch.disabled = false;
      }
    }

    btnBatch.addEventListener("click", runBatchVerification);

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
    console.log(`Nexus Terminal rodando na porta ${PORT}`);
  });
}

module.exports = app;
