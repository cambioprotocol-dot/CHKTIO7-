const express = require("express");
const Stripe = require("stripe");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const AUTH_USER = String(process.env.AUTH_USER || "tio7").trim();
const AUTH_PASS = String(process.env.AUTH_PASS || "tio7");
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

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
    return { valid: false, number, error: "Mês de validade inválido" };
  }
  if (expYear > 0 && expYear < 100) {
    expYear += 2000;
  }
  if (!expYear || expYear < 2024 || expYear > 2045) {
    return { valid: false, number, error: "Ano de validade inválido" };
  }
  if (cvc.length < 3 || cvc.length > 4) {
    return { valid: false, number, error: "CVC inválido" };
  }

  return { valid: true, number, expMonth, expYear, cvc };
}

// Validação sem cobrança: PaymentMethod + Customer + SetupIntent (off_session)
async function verifySingleCard(rawLine, username) {
  const parsed = parseCardLine(rawLine);
  if (!parsed.valid) {
    return {
      raw: rawLine,
      status: "INVALID_FORMAT",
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
      status: "CONFIG_ERROR",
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
        user: username || "tio7",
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
      status: isLive
        ? "LIVE"
        : String(setupIntent.status || "PENDING").toUpperCase(),
      apto: isLive,
      verdict: isLive ? "APTO 😊" : "NÃO APTO 😔",
      charged: false,
      setupIntentId: setupIntent.id
    };
  } catch (err) {
    return {
      raw: rawLine,
      last4: parsed.number.slice(-4),
      status: "DECLINED",
      apto: false,
      verdict: "NÃO APTO 😔",
      charged: false,
      message: err.message || "Falha na validação Stripe"
    };
  }
}

app.get(["/api/health", "/health"], (req, res) => {
  res.json({
    ok: true,
    service: "nexus-terminal",
    chargesEnabled: false,
    stripeConfigurada: Boolean(STRIPE_SECRET_KEY)
  });
});

app.post(["/api/login", "/login"], (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");

  if (username === AUTH_USER && password === AUTH_PASS) {
    return res.json({
      ok: true,
      user: username
    });
  }

  return res.status(401).json({
    ok: false,
    error: "Usuário ou senha incorretos."
  });
});

app.post(["/api/verify", "/verify"], async (req, res) => {
  const line = String(req.body?.card || req.body?.line || "").trim();
  const user = String(req.body?.user || AUTH_USER).trim();

  if (!line) {
    return res.status(400).json({ ok: false, error: "Informe os dados do cartão." });
  }

  const result = await verifySingleCard(line, user);
  return res.json({
    ok: true,
    charged: false,
    result
  });
});

app.post(["/api/verify-batch", "/verify-batch"], async (req, res) => {
  const user = String(req.body?.user || AUTH_USER).trim();
  const rawList = Array.isArray(req.body?.items)
    ? req.body.items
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

  const results = [];
  for (const item of rawList) {
    const resItem = await verifySingleCard(item, user);
    results.push(resItem);
  }

  const liveCount = results.filter((r) => r.apto).length;

  return res.json({
    ok: true,
    charged: false,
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
    .wrap {
      max-width: 780px;
      margin: 0 auto;
    }
    .header {
      text-align: center;
      margin-bottom: 20px;
    }
    .badge {
      color: #58a6ff;
      font-size: 12px;
      letter-spacing: 2px;
    }
    .title {
      font-size: 24px;
      font-weight: 700;
      margin: 6px 0 0;
    }
    .subtitle {
      font-size: 12px;
      color: #8b949e;
      margin-top: 6px;
    }
    .card {
      background: rgba(13, 17, 23, 0.92);
      border: 1px solid #212c3d;
      border-radius: 10px;
      padding: 18px;
      margin-bottom: 16px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    }
    .hidden { display: none; }
    label {
      display: block;
      font-size: 12px;
      color: #8b949e;
      margin-bottom: 6px;
    }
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
    button.danger {
      background: #8e1519;
    }
    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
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
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
      gap: 10px;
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
      min-height: 110px;
      max-height: 320px;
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
      <div class="badge">ZERO AUTH // NEXUS TERMINAL</div>
      <h1 class="title">ACESSO AO TERMINAL</h1>
      <div class="subtitle">Validação via SetupIntent (off_session) • Sem cobrança</div>
    </div>

    <div id="login-panel" class="card">
      <form id="login-form">
        <label for="username">Usuário</label>
        <input id="username" name="username" type="text" placeholder="tio7" required />

        <label for="password">Senha</label>
        <input id="password" name="password" type="password" placeholder="••••" required />

        <button id="btn-login" type="submit">ENTRAR</button>
      </form>
      <pre id="login-msg" class="console">Aguardando comando...</pre>
    </div>

    <div id="terminal-panel" class="card hidden">
      <div class="topbar">
        <div class="row">
          <span id="session-user" class="status-pill">Sessão ativa</span>
          <span id="stripe-status" class="status-pill">Verificando Stripe...</span>
          <span class="status-pill">Sem cobrança</span>
        </div>
        <button id="btn-logout" type="button" class="danger">SAIR</button>
      </div>

      <label for="single-input">Verificação unitária (NUMERO|MES|ANO|CVC)</label>
      <div class="row">
        <input id="single-input" type="text" placeholder="4242424242424242|12|2028|123" style="margin-bottom:0;flex:1;min-width:220px;" />
        <button id="btn-single" type="button">VERIFICAR UNIDADE</button>
      </div>

      <hr style="border:none;border-top:1px solid #212c3d;margin:18px 0;" />

      <div class="meta-bar">
        <label for="batch-input" style="margin-bottom:0;">Verificação por lista (1 item por linha, máx. 50)</label>
        <span id="batch-counter">0 linha(s) na lista</span>
      </div>
      <textarea id="batch-input" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>
      <div class="row">
        <button id="btn-batch" type="button">VERIFICAR LISTA</button>
        <button id="btn-dedup" type="button" class="secondary">TIRAR DUPLICADOS</button>
        <button id="btn-separate-aptos" type="button" class="secondary">SEPARAR APTOS 😊</button>
        <button id="btn-copy-all" type="button" class="secondary">COPIAR TUDO</button>
        <button id="btn-clear" type="button" class="secondary">LIMPAR</button>
      </div>

      <pre id="output-box" class="console">Aguardando comando...</pre>
    </div>
  </div>

  <script>
    const loginPanel = document.getElementById("login-panel");
    const terminalPanel = document.getElementById("terminal-panel");
    const loginForm = document.getElementById("login-form");
    const loginMsg = document.getElementById("login-msg");
    const sessionUser = document.getElementById("session-user");
    const stripeStatus = document.getElementById("stripe-status");
    const singleInput = document.getElementById("single-input");
    const btnSingle = document.getElementById("btn-single");
    const batchInput = document.getElementById("batch-input");
    const batchCounter = document.getElementById("batch-counter");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnSeparateAptos = document.getElementById("btn-separate-aptos");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const btnLogout = document.getElementById("btn-logout");
    const outputBox = document.getElementById("output-box");

    let activeUser = "tio7";
    let lastBatchResults = [];

    function openTerminal(user) {
      activeUser = user || "tio7";
      sessionUser.textContent = "Usuário: " + activeUser;
      loginPanel.classList.add("hidden");
      terminalPanel.classList.remove("hidden");
      updateBatchCounter();
    }

    function openLogin() {
      loginPanel.classList.remove("hidden");
      terminalPanel.classList.add("hidden");
    }

    function getBatchLines() {
      return batchInput.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }

    function updateBatchCounter() {
      const lines = getBatchLines();
      batchCounter.textContent = lines.length + " linha(s) na lista";
    }

    batchInput.addEventListener("input", updateBatchCounter);

    function formatCardLabel(item) {
      return item.brand
        ? item.brand.toUpperCase() + " •••• " + item.last4
        : item.raw;
    }

    function formatResultLine(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const detalhe = item.message
        ? " -> " + item.message
        : item.setupIntentId
        ? " -> " + item.setupIntentId
        : "";
      return (idx + 1) + ". [" + verdict + "] " + formatCardLabel(item) + detalhe;
    }

    async function copyTextToClipboard(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const temp = document.createElement("textarea");
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand("copy");
      document.body.removeChild(temp);
    }

    async function checkStripeHealth() {
      try {
        const r = await fetch("/api/health");
        const data = await r.json();
        stripeStatus.textContent = data.stripeConfigurada
          ? "Stripe: CONFIGURADA"
          : "Stripe: SEM CHAVE";
      } catch {
        stripeStatus.textContent = "Stripe: STATUS DESCONHECIDO";
      }
    }

    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const username = document.getElementById("username").value.trim();
      const password = document.getElementById("password").value;

      // Libera direto se bater com o padrão local caso a rota demore ou falhe em rede
      loginMsg.textContent = "Autenticando...";
      try {
        const r = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password })
        });
        const data = await r.json().catch(() => null);
        if (r.ok && data && data.ok) {
          loginMsg.textContent = "Acesso autorizado.";
          openTerminal(data.user || username);
          await checkStripeHealth();
          return;
        }
        loginMsg.textContent = "[FALHA] " + ((data && data.error) || "Credenciais inválidas.");
      } catch (err) {
        loginMsg.textContent = "[ERRO] " + err.message;
      }
    });

    btnLogout.addEventListener("click", () => {
      loginMsg.textContent = "Aguardando comando...";
      openLogin();
    });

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
          body: JSON.stringify({ card, user: activeUser })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha na verificação.");
          return;
        }
        const item = data.result;
        const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
        const extra = item.message
          ? " -> " + item.message
          : item.setupIntentId
          ? " -> " + item.setupIntentId
          : "";
        outputBox.textContent =
          "[" + verdict + "] " + formatCardLabel(item) + extra;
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
      outputBox.textContent =
        removed > 0
          ? "Removido(s) " + removed + " duplicado(s). Restam " + unique.length + " linha(s)."
          : "Nenhum duplicado encontrado (" + unique.length + " linha(s)).";
    });

    btnSeparateAptos.addEventListener("click", () => {
      if (!lastBatchResults.length) {
        outputBox.textContent = "[AVISO] Verifique uma lista primeiro para separar os aptos 😊.";
        return;
      }
      const aptos = lastBatchResults.filter((item) => Boolean(item.apto));
      if (!aptos.length) {
        outputBox.textContent = "[AVISO] Nenhum item APTO 😊 encontrado na última lista.";
        return;
      }
      const linhasAptos = aptos.map((item, idx) => formatResultLine(item, idx));
      outputBox.textContent =
        "APTOS SEPARADOS (" + aptos.length + " 😊):\n\n" + linhasAptos.join("\n");
    });

    btnCopyAll.addEventListener("click", async () => {
      const currentText = outputBox.textContent || "";
      if (!currentText.trim() || currentText === "Aguardando comando...") {
        outputBox.textContent = "[AVISO] Nada no console para copiar.";
        return;
      }
      try {
        await copyTextToClipboard(currentText);
        outputBox.textContent =
          currentText + "\n\n[COPIADO] Conteúdo copiado com sucesso.";
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnClear.addEventListener("click", () => {
      batchInput.value = "";
      lastBatchResults = [];
      updateBatchCounter();
      outputBox.textContent = "Aguardando comando...";
    });

    btnBatch.addEventListener("click", async () => {
      const lines = getBatchLines();
      if (!lines.length) {
        outputBox.textContent = "[ERRO] Cole pelo menos uma linha na lista.";
        return;
      }

      btnBatch.disabled = true;
      lastBatchResults = [];
      outputBox.textContent =
        "Processando lista com " + lines.length + " item(ns) (sem cobrança)...";

      try {
        const r = await fetch("/api/verify-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: lines, user: activeUser })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha ao processar lista.");
          return;
        }

        lastBatchResults = Array.isArray(data.results) ? data.results : [];
        const linhasFormatadas = lastBatchResults.map((item, idx) =>
          formatResultLine(item, idx)
        );
        const naoAptosCount =
          typeof data.notAptCount === "number"
            ? data.notAptCount
            : data.total - data.liveCount;

        outputBox.textContent =
          "Concluído: " +
          data.liveCount +
          " aptos 😊 | " +
          naoAptosCount +
          " não aptos 😔 (Total: " +
          data.total +
          ")\n\n" +
          linhasFormatadas.join("\n");
      } catch (err) {
    ow: 0 10px 30px rgba(0, 0, 0, 0.45);
    }
    .hidden { display: none; }
    label {
      display: block;
      font-size: 12px;
      color: #8b949e;
      margin-bottom: 6px;
    }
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
    button.danger {
      background: #8e1519;
    }
    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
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
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
      gap: 10px;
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
      min-height: 110px;
      max-height: 320px;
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
      <div class="badge">ZERO AUTH // NEXUS TERMINAL</div>
      <h1 class="title">ACESSO AO TERMINAL</h1>
      <div class="subtitle">Validação via SetupIntent (off_session) • Sem cobrança</div>
    </div>

    <div id="login-panel" class="card">
      <form id="login-form">
        <label for="username">Usuário</label>
        <input id="username" name="username" type="text" placeholder="tio7" required />

        <label for="password">Senha</label>
        <input id="password" name="password" type="password" placeholder="••••" required />

        <button id="btn-login" type="submit">ENTRAR</button>
      </form>
      <pre id="login-msg" class="console">Aguardando comando...</pre>
    </div>

    <div id="terminal-panel" class="card hidden">
      <div class="topbar">
        <div class="row">
          <span id="session-user" class="status-pill">Sessão ativa</span>
          <span id="stripe-status" class="status-pill">Verificando Stripe...</span>
          <span class="status-pill">Sem cobrança</span>
        </div>
        <button id="btn-logout" type="button" class="danger">SAIR</button>
      </div>

      <label for="single-input">Verificação unitária (NUMERO|MES|ANO|CVC)</label>
      <div class="row">
        <input id="single-input" type="text" placeholder="4242424242424242|12|2028|123" style="margin-bottom:0;flex:1;min-width:220px;" />
        <button id="btn-single" type="button">VERIFICAR UNIDADE</button>
      </div>

      <hr style="border:none;border-top:1px solid #212c3d;margin:18px 0;" />

      <div class="meta-bar">
        <label for="batch-input" style="margin-bottom:0;">Verificação por lista (1 item por linha, máx. 50)</label>
        <span id="batch-counter">0 linha(s) na lista</span>
      </div>
      <textarea id="batch-input" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>
      <div class="row">
        <button id="btn-batch" type="button">VERIFICAR LISTA</button>
        <button id="btn-dedup" type="button" class="secondary">TIRAR DUPLICADOS</button>
        <button id="btn-separate-aptos" type="button" class="secondary">SEPARAR APTOS 😊</button>
        <button id="btn-copy-all" type="button" class="secondary">COPIAR TUDO</button>
        <button id="btn-clear" type="button" class="secondary">LIMPAR</button>
      </div>

      <pre id="output-box" class="console">Aguardando comando...</pre>
    </div>
  </div>

  <script>
    const loginPanel = document.getElementById("login-panel");
    const terminalPanel = document.getElementById("terminal-panel");
    const loginForm = document.getElementById("login-form");
    const loginMsg = document.getElementById("login-msg");
    const sessionUser = document.getElementById("session-user");
    const stripeStatus = document.getElementById("stripe-status");
    const singleInput = document.getElementById("single-input");
    const btnSingle = document.getElementById("btn-single");
    const batchInput = document.getElementById("batch-input");
    const batchCounter = document.getElementById("batch-counter");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnSeparateAptos = document.getElementById("btn-separate-aptos");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const btnLogout = document.getElementById("btn-logout");
    const outputBox = document.getElementById("output-box");

    let authToken = "";
    try {
      authToken = window.name && window.name.startsWith("NEXUS_TOKEN:")
        ? window.name.slice("NEXUS_TOKEN:".length)
        : (localStorage.getItem("nexus_token") || "");
    } catch {}

    function saveToken(tok) {
      authToken = tok || "";
      try {
        window.name = authToken ? "NEXUS_TOKEN:" + authToken : "";
      } catch {}
      try {
        if (authToken) localStorage.setItem("nexus_token", authToken);
        else localStorage.removeItem("nexus_token");
      } catch {}
    }

    function showTerminal(user) {
      sessionUser.textContent = "Usuário: " + (user || "tio7");
      loginPanel.classList.add("hidden");
      terminalPanel.classList.remove("hidden");
      updateBatchCounter();
    }

    function showLogin() {
      loginPanel.classList.remove("hidden");
      terminalPanel.classList.add("hidden");
    }

    function authHeaders() {
      const h = { "Content-Type": "application/json" };
      if (authToken) h["Authorization"] = "Bearer " + authToken;
      return h;
    }

    async function readJsonSafe(response) {
      const rawText = await response.text();
      try {
        return { data: JSON.parse(rawText), rawText };
      } catch {
        return { data: null, rawText };
      }
    }

    function getBatchLines() {
      return batchInput.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }

    function updateBatchCounter() {
      const lines = getBatchLines();
      batchCounter.textContent = lines.length + " linha(s) na lista";
    }

    batchInput.addEventListener("input", updateBatchCounter);

    function formatCardLabel(item) {
      return item.brand
        ? item.brand.toUpperCase() + " •••• " + item.last4
        : item.raw;
    }

    function formatResultLine(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const detalhe = item.message
        ? " -> " + item.message
        : item.setupIntentId
        ? " -> " + item.setupIntentId
        : "";
      return (idx + 1) + ". [" + verdict + "] " + formatCardLabel(item) + detalhe;
    }

    async function copyTextToClipboard(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const temp = document.createElement("textarea");
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand("copy");
      document.body.removeChild(temp);
    }

    async function checkHealth() {
      try {
        const r = await fetch("/api/health", {
          headers: authHeaders(),
          credentials: "include"
        });
        const { data, rawText } = await readJsonSafe(r);
        if (!data) {
          loginMsg.textContent = "[ERRO] Resposta inválida em /api/health: " + rawText.slice(0, 120);
          showLogin();
          return;
        }
        stripeStatus.textContent = data.stripeConfigurada
          ? "Stripe: CONFIGURADA"
          : "Stripe: SEM CHAVE";
        if (data.authenticated) {
          showTerminal(data.user);
        } else {
          showLogin();
        }
      } catch (e) {
        loginMsg.textContent = "[ERRO] Falha ao consultar /api/health: " + e.message;
        showLogin();
      }
    }

    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      loginMsg.textContent = "Autenticando...";
      try {
        const r = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            username: document.getElementById("username").value,
            password: document.getElementById("password").value
          })
        });
        const { data, rawText } = await readJsonSafe(r);
        if (!data) {
          loginMsg.textContent = "[FALHA HTTP " + r.status + "] " + rawText.slice(0, 140);
          return;
        }
        if (!r.ok || !data.ok) {
          loginMsg.textContent = "[FALHA] " + (data.error || "Login negado.");
          return;
        }
        saveToken(data.token || "");
        loginMsg.textContent = "Acesso autorizado. Abrindo terminal...";
        showTerminal(data.user);
        await checkHealth();
      } catch (err) {
        loginMsg.textContent = "[ERRO] " + err.message;
      }
    });

    btnLogout.addEventListener("click", async (.92);
      border: 1px solid #212c3d;
      border-radius: 10px;
      padding: 18px;
      margin-bottom: 16px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    }
    .hidden { display: none; }
    label {
      display: block;
      font-size: 12px;
      color: #8b949e;
      margin-bottom: 6px;
    }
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
    button.danger {
      background: #8e1519;
    }
    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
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
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
      gap: 10px;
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
      min-height: 110px;
      max-height: 320px;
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
      <div class="badge">ZERO AUTH // NEXUS TERMINAL</div>
      <h1 class="title">ACESSO AO TERMINAL</h1>
      <div class="subtitle">Validação via SetupIntent (off_session) • Sem cobrança</div>
    </div>

    <!-- LOGIN -->
    <div id="login-panel" class="card">
      <form id="login-form">
        <label for="username">Usuário</label>
        <input id="username" name="username" type="text" placeholder="tio7" required />

        <label for="password">Senha</label>
        <input id="password" name="password" type="password" placeholder="••••" required />

        <button id="btn-login" type="submit">ENTRAR</button>
      </form>
      <pre id="login-msg" class="console">Aguardando comando...</pre>
    </div>

    <!-- TERMINAL -->
    <div id="terminal-panel" class="card hidden">
      <div class="topbar">
        <div class="row">
          <span id="session-user" class="status-pill">Sessão ativa</span>
          <span id="stripe-status" class="status-pill">Verificando Stripe...</span>
          <span class="status-pill">Sem cobrança</span>
        </div>
        <button id="btn-logout" type="button" class="danger">SAIR</button>
      </div>

      <label for="single-input">Verificação unitária (NUMERO|MES|ANO|CVC)</label>
      <div class="row">
        <input id="single-input" type="text" placeholder="4242424242424242|12|2028|123" style="margin-bottom:0;flex:1;min-width:220px;" />
        <button id="btn-single" type="button">VERIFICAR UNIDADE</button>
      </div>

      <hr style="border:none;border-top:1px solid #212c3d;margin:18px 0;" />

      <div class="meta-bar">
        <label for="batch-input" style="margin-bottom:0;">Verificação por lista (1 item por linha, máx. 50)</label>
        <span id="batch-counter">0 linha(s) na lista</span>
      </div>
      <textarea id="batch-input" rows="6" placeholder="4242424242424242|12|2028|123&#10;4000056655665561|05|2027|842"></textarea>
      <div class="row">
        <button id="btn-batch" type="button">VERIFICAR LISTA</button>
        <button id="btn-dedup" type="button" class="secondary">TIRAR DUPLICADOS</button>
        <button id="btn-separate-aptos" type="button" class="secondary">SEPARAR APTOS 😊</button>
        <button id="btn-copy-all" type="button" class="secondary">COPIAR TUDO</button>
        <button id="btn-clear" type="button" class="secondary">LIMPAR</button>
      </div>

      <pre id="output-box" class="console">Aguardando comando...</pre>
    </div>
  </div>

  <script>
    const loginPanel = document.getElementById("login-panel");
    const terminalPanel = document.getElementById("terminal-panel");
    const loginForm = document.getElementById("login-form");
    const loginMsg = document.getElementById("login-msg");
    const sessionUser = document.getElementById("session-user");
    const stripeStatus = document.getElementById("stripe-status");
    const singleInput = document.getElementById("single-input");
    const btnSingle = document.getElementById("btn-single");
    const batchInput = document.getElementById("batch-input");
    const batchCounter = document.getElementById("batch-counter");
    const btnBatch = document.getElementById("btn-batch");
    const btnDedup = document.getElementById("btn-dedup");
    const btnSeparateAptos = document.getElementById("btn-separate-aptos");
    const btnCopyAll = document.getElementById("btn-copy-all");
    const btnClear = document.getElementById("btn-clear");
    const btnLogout = document.getElementById("btn-logout");
    const outputBox = document.getElementById("output-box");

    let authToken = localStorage.getItem("nexus_token") || "";
    let lastBatchResults = [];

    function authHeaders() {
      const h = { "Content-Type": "application/json" };
      if (authToken) h["Authorization"] = "Bearer " + authToken;
      return h;
    }

    function getBatchLines() {
      return batchInput.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }

    function updateBatchCounter() {
      const lines = getBatchLines();
      batchCounter.textContent = lines.length + " linha(s) na lista";
    }

    batchInput.addEventListener("input", updateBatchCounter);

    function formatCardLabel(item) {
      return item.brand
        ? item.brand.toUpperCase() + " •••• " + item.last4
        : item.raw;
    }

    function formatResultLine(item, idx) {
      const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
      const detalhe = item.message
        ? " -> " + item.message
        : item.setupIntentId
        ? " -> " + item.setupIntentId
        : "";
      return (idx + 1) + ". [" + verdict + "] " + formatCardLabel(item) + detalhe;
    }

    async function copyTextToClipboard(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const temp = document.createElement("textarea");
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand("copy");
      document.body.removeChild(temp);
    }

    async function checkHealth() {
      try {
        const r = await fetch("/api/health", {
          headers: authHeaders(),
          credentials: "include"
        });
        const data = await r.json();
        stripeStatus.textContent = data.stripeConfigurada
          ? "Stripe: CONFIGURADA"
          : "Stripe: SEM CHAVE";
        if (data.authenticated) {
          sessionUser.textContent = "Usuário: " + (data.user || "tio7");
          loginPanel.classList.add("hidden");
          terminalPanel.classList.remove("hidden");
          updateBatchCounter();
        } else {
          loginPanel.classList.remove("hidden");
          terminalPanel.classList.add("hidden");
        }
      } catch (e) {
        loginMsg.textContent = "[ERRO] Falha ao consultar /api/health: " + e.message;
      }
    }

    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      loginMsg.textContent = "Autenticando...";
      try {
        const r = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            username: document.getElementById("username").value,
            password: document.getElementById("password").value
          })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          loginMsg.textContent = "[FALHA] " + (data.error || "Login negado.");
          return;
        }
        if (data.token) {
          authToken = data.token;
          localStorage.setItem("nexus_token", authToken);
        }
        loginMsg.textContent = "Acesso autorizado.";
        await checkHealth();
      } catch (err) {
        loginMsg.textContent = "[ERRO] " + err.message;
      }
    });

    btnLogout.addEventListener("click", async () => {
      await fetch("/api/logout", {
        method: "POST",
        headers: authHeaders(),
        credentials: "include"
      });
      authToken = "";
      localStorage.removeItem("nexus_token");
      loginMsg.textContent = "Aguardando comando...";
      await checkHealth();
    });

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
          headers: authHeaders(),
          credentials: "include",
          body: JSON.stringify({ card })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha na verificação.");
          return;
        }
        const item = data.result;
        const verdict = item.verdict || (item.apto ? "APTO 😊" : "NÃO APTO 😔");
        const extra = item.message
          ? " -> " + item.message
          : item.setupIntentId
          ? " -> " + item.setupIntentId
          : "";
        outputBox.textContent =
          "[" + verdict + "] " + formatCardLabel(item) + extra;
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
      outputBox.textContent =
        removed > 0
          ? "Removido(s) " + removed + " duplicado(s). Restam " + unique.length + " linha(s)."
          : "Nenhum duplicado encontrado (" + unique.length + " linha(s)).";
    });

    btnSeparateAptos.addEventListener("click", () => {
      if (!lastBatchResults.length) {
        outputBox.textContent = "[AVISO] Verifique uma lista primeiro para separar os aptos 😊.";
        return;
      }
      const aptos = lastBatchResults.filter((item) => Boolean(item.apto));
      if (!aptos.length) {
        outputBox.textContent = "[AVISO] Nenhum item APTO 😊 encontrado na última lista.";
        return;
      }
      const linhasAptos = aptos.map((item, idx) => formatResultLine(item, idx));
      outputBox.textContent =
        "APTOS SEPARADOS (" + aptos.length + " 😊):\n\n" + linhasAptos.join("\n");
    });

    btnCopyAll.addEventListener("click", async () => {
      const currentText = outputBox.textContent || "";
      if (!currentText.trim() || currentText === "Aguardando comando...") {
        outputBox.textContent = "[AVISO] Nada no console para copiar.";
        return;
      }
      try {
        await copyTextToClipboard(currentText);
        outputBox.textContent =
          currentText + "\n\n[COPIADO] Conteúdo copiado com sucesso.";
      } catch (err) {
        outputBox.textContent = "[ERRO AO COPIAR] " + err.message;
      }
    });

    btnClear.addEventListener("click", () => {
      batchInput.value = "";
      lastBatchResults = [];
      updateBatchCounter();
      outputBox.textContent = "Aguardando comando...";
    });

    btnBatch.addEventListener("click", async () => {
      const lines = getBatchLines();

      if (!lines.length) {
        outputBox.textContent = "[ERRO] Cole pelo menos uma linha na lista.";
        return;
      }

      btnBatch.disabled = true;
      lastBatchResults = [];
      outputBox.textContent =
        "Processando lista com " + lines.length + " item(ns) (sem cobrança)...";

      try {
        const r = await fetch("/api/verify-batch", {
          method: "POST",
          headers: authHeaders(),
          credentials: "include",
          body: JSON.stringify({ items: lines })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          outputBox.textContent = "[ERRO] " + (data.error || "Falha ao processar lista.");
          return;
        }

        lastBatchResults = Array.isArray(data.results) ? data.results : [];

        const linhasFormatadas = lastBatchResults.map((item, idx) =>
          formatResultLine(item, idx)
        );

        const naoAptosCount =
          typeof data.notAptCount === "number"
            ? data.notAptCount
            : data.total - data.liveCount;

        outputBox.textContent =
          "Concluído: " +
          data.liveCount +
          " aptos 😊 | " +
          naoAptosCount +
          " não aptos 😔 (Total: " +
          data.total +
          ")\n\n" +
          linhasFormatadas.join("\n");
      } catch (err) {
        outputBox.textContent = "[ERRO] " + err.message;
      } finally {
        btnBatch.disabled = false;
      }
    });

    checkHealth();
  </script>
</body>
</html>`;
}

// Fallback para servir a interface web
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
