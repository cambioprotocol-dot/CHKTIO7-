const express = require('express');
const Stripe = require('stripe');
const crypto = require('crypto');

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_PUBLIC_KEY =
  process.env.STRIPE_PUBLIC_KEY ||
  'pk_live_51UYuGy0IqwGQyuZ3JWDISLz3beqqOhBxdLmHr18OBMTkb2ojDkMNzG7F5xvhqQFNKqrVaD3DykWZVRpLiPBSGj0S00a4F2ipIZ';

const ADMIN_USER = (process.env.ADMIN_USER || 'tio7').trim();
const ADMIN_PASS = (process.env.ADMIN_PASS || 'tio7').trim();
const AUTH_SECRET = process.env.AUTH_SECRET || 'nexus_zero_auth_secret_2026';

const stripe = STRIPE_SECRET_KEY ? Stripe(STRIPE_SECRET_KEY.trim()) : null;

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Normaliza o caminho vindo de rewrites da Vercel (/api/index.js)
app.use((req, res, next) => {
  const matched = req.headers['x-matched-path'];
  if (typeof matched === 'string' && matched.startsWith('/api/') && !matched.endsWith('/index.js')) {
    req.url = matched;
  }
  next();
});

// ==========================================
// 1. AUTENTICAÇÃO E TOKENS
// ==========================================
function hashSenha(senha, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(senha, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verificarSenha(senha, armazenada) {
  if (!armazenada || !armazenada.includes(':')) return false;
  const [salt, hashOriginal] = armazenada.split(':');
  const hashAtual = crypto.scryptSync(senha, salt, 64);
  const hashBuf = Buffer.from(hashOriginal, 'hex');
  if (hashAtual.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(hashAtual, hashBuf);
}

function gerarToken(payload) {
  const dados = Buffer.from(
    JSON.stringify({ ...payload, exp: Date.now() + 86400000 })
  ).toString('base64url');
  const assinatura = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(dados)
    .digest('base64url');
  return `${dados}.${assinatura}`;
}

function verificarToken(token) {
  if (!token || typeof token !== 'string') return null;
  const partes = token.split('.');
  if (partes.length !== 2) return null;
  const [dados, assinatura] = partes;

  const esperada = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(dados)
    .digest('base64url');

  const sigBuf = Buffer.from(assinatura);
  const expBuf = Buffer.from(esperada);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(dados, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function exigirLogin(req, res, next) {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const user = verificarToken(token);
  if (!user) return res.status(401).json({ erro: 'Sessão inválida ou expirada.' });
  req.user = user;
  next();
}

function exigirAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ erro: 'Acesso restrito ao Administrador.' });
  }
  next();
}

// ==========================================
// 2. ARMAZENAMENTO DE USUÁRIOS NA STRIPE
// ==========================================
async function obterOuCriarRegistroCustomer(stripeInstance, email, name, initialMetadata = {}) {
  const busca = await stripeInstance.customers.search({
    query: `email:'${email}'`,
    limit: 1
  });

  if (busca.data.length > 0) {
    return busca.data[0];
  }

  return stripeInstance.customers.create({
    email,
    name,
    metadata: initialMetadata
  });
}

async function obterRegistroUsuarios() {
  if (!stripe) throw new Error('STRIPE_SECRET_KEY não configurada na Vercel.');

  const cliente = await obterOuCriarRegistroCustomer(
    stripe,
    'sistema-usuarios@interno.local',
    'DB_USUARIOS_SISTEMA',
    { usuarios: '[]', chunks: '0' }
  );

  // Suporta chave única "usuarios" ou múltiplas chaves chunk_0, chunk_1... para não estourar 500 chars
  const chunksCount = Number(cliente.metadata.chunks || 0);
  if (chunksCount > 0) {
    let combinado = '';
    for (let i = 0; i < chunksCount; i++) {
      combinado += cliente.metadata[`chunk_${i}`] || '';
    }
    try {
      const lista = combinado ? JSON.parse(combinado) : [];
      return { customerId: cliente.id, usuarios: Array.isArray(lista) ? lista : [] };
    } catch {
      return { customerId: cliente.id, usuarios: [] };
    }
  }

  let lista = [];
  try {
    lista = cliente.metadata.usuarios ? JSON.parse(cliente.metadata.usuarios) : [];
  } catch {
    lista = [];
  }
  return { customerId: cliente.id, usuarios: Array.isArray(lista) ? lista : [] };
}

async function salvarRegistroUsuarios(customerId, usuarios) {
  if (!stripe) throw new Error('STRIPE_SECRET_KEY não configurada na Vercel.');

  const serializado = JSON.stringify(usuarios);
  const chunkSize = 450;
  const totalChunks = Math.max(1, Math.ceil(serializado.length / chunkSize));

  if (totalChunks > 40) {
    throw new Error('Limite de usuários no metadata da Stripe atingido.');
  }

  const metadata = {
    usuarios: serializado.length <= 490 ? serializado : '',
    chunks: String(totalChunks)
  };

  for (let i = 0; i < 45; i++) {
    if (i < totalChunks) {
      metadata[`chunk_${i}`] = serializado.slice(i * chunkSize, (i + 1) * chunkSize);
    } else {
      metadata[`chunk_${i}`] = '';
    }
  }

  await stripe.customers.update(customerId, { metadata });
}

// ==========================================
// 3. ROTAS DA API (com e sem prefixo /api)
// ==========================================
app.get(['/api/health', '/health'], (req, res) => {
  res.json({
    ok: true,
    stripeConfigurada: Boolean(stripe),
    adminUser: ADMIN_USER
  });
});

app.get(['/api/me', '/me'], exigirLogin, (req, res) => {
  res.json({
    user: {
      username: req.user.username,
      role: req.user.role,
      cota: req.user.cota ?? 0
    }
  });
});

app.post(['/api/login', '/login'], async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '').trim();

    if (!username || !password) {
      return res.status(400).json({ erro: 'Usuário e senha são obrigatórios.' });
    }

    if (username === ADMIN_USER && password === ADMIN_PASS) {
      const token = gerarToken({ username: ADMIN_USER, role: 'admin', cota: 9999 });
      return res.json({ token, user: { username: ADMIN_USER, role: 'admin', cota: 9999 } });
    }

    const { usuarios } = await obterRegistroUsuarios();
    const encontrado = usuarios.find((u) => u.username === username);
    if (!encontrado || !verificarSenha(password, encontrado.passwordHash)) {
      return res.status(401).json({ erro: 'Credenciais inválidas.' });
    }

    const token = gerarToken({
      username: encontrado.username,
      role: encontrado.role || 'user',
      cota: encontrado.cota ?? 10
    });

    return res.json({
      token,
      user: {
        username: encontrado.username,
        role: encontrado.role || 'user',
        cota: encontrado.cota ?? 10
      }
    });
  } catch (err) {
    return res.status(500).json({ erro: err.message || 'Erro interno no login.' });
  }
});

app.post(['/api/users', '/users'], exigirLogin, exigirAdmin, async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '').trim();
    const cota = Number(req.body?.cota ?? 10);

    if (!username || !password || password.length < 4) {
      return res.status(400).json({ erro: 'Informe usuário e senha (mínimo 4 caracteres).' });
    }
    if (username === ADMIN_USER) {
      return res.status(409).json({ erro: 'Nome de usuário reservado.' });
    }

    const { customerId, usuarios } = await obterRegistroUsuarios();
    if (usuarios.some((u) => u.username === username)) {
      return res.status(409).json({ erro: 'Usuário já existe.' });
    }

    usuarios.push({
      username,
      passwordHash: hashSenha(password),
      role: 'user',
      cota: Number.isFinite(cota) && cota >= 0 ? cota : 10,
      criadoEm: new Date().toISOString()
    });

    await salvarRegistroUsuarios(customerId, usuarios);
    return res.status(201).json({ ok: true, username });
  } catch (err) {
    return res.status(400).json({ erro: err.message || 'Não foi possível criar usuário.' });
  }
});

app.get(['/api/users', '/users'], exigirLogin, exigirAdmin, async (req, res) => {
  try {
    const { usuarios } = await obterRegistroUsuarios();
    const seguros = usuarios.map(({ passwordHash, ...resto }) => resto);
    res.json({ usuarios: seguros });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

app.delete(['/api/users/:username', '/users/:username'], exigirLogin, exigirAdmin, async (req, res) => {
  try {
    const { customerId, usuarios } = await obterRegistroUsuarios();
    const filtrados = usuarios.filter((u) => u.username !== req.params.username);
    await salvarRegistroUsuarios(customerId, filtrados);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ erro: err.message });
  }
});

app.post(['/api/validar-cartao', '/validar-cartao'], exigirLogin, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({ erro: 'STRIPE_SECRET_KEY não configurada na Vercel.' });
    }

    const { paymentMethodId } = req.body || {};
    if (!paymentMethodId) {
      return res.status(400).json({ erro: 'paymentMethodId é obrigatório.' });
    }

    const setupIntent = await stripe.setupIntents.create({
      payment_method: paymentMethodId,
      confirm: true,
      usage: 'off_session',
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never'
      },
      metadata: { usuario: req.user.username }
    });

    const apto = setupIntent.status === 'succeeded';

    return res.json({
      aptoParaAssinatura: apto,
      status: setupIntent.status,
      setupIntentId: setupIntent.id,
      clientSecret: setupIntent.client_secret,
      paymentMethodId: setupIntent.payment_method
    });
  } catch (err) {
    return res.status(400).json({
      aptoParaAssinatura: false,
      erro: err.message || 'Cartão recusado ou inválido para assinatura.'
    });
  }
});

// ==========================================
// 4. INTERFACE WEB FUTURISTA
// ==========================================
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ZERO AUTH // NEXUS TERMINAL</title>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600&family=Orbitron:wght@600;700&family=Rajdhani:wght@500;600;700&display=swap" rel="stylesheet" />
  <script src="https://js.stripe.com/v3/"></script>
  <style>
    :root {
      --bg-dark: #030712;
      --panel-bg: rgba(11, 17, 32, 0.85);
      --neon-cyan: #00f3ff;
      --neon-purple: #bc13fe;
      --neon-green: #00ff88;
      --neon-red: #ff2a5f;
      --text-main: #e2e8f0;
      --text-muted: #64748b;
      --border-glow: rgba(0, 243, 255, 0.28);
    }

    * { box-sizing: border-box; }

    body {
      font-family: 'Rajdhani', sans-serif;
      background-color: var(--bg-dark);
      background-image:
        radial-gradient(circle at 15% 15%, rgba(188, 19, 254, 0.14), transparent 40%),
        radial-gradient(circle at 85% 80%, rgba(0, 243, 255, 0.14), transparent 40%),
        linear-gradient(rgba(0, 243, 255, 0.04) 1px, transparent 1px),
        linear-gradient(90deg, rgba(0, 243, 255, 0.04) 1px, transparent 1px);
      background-size: 100% 100%, 100% 100%, 36px 36px, 36px 36px;
      color: var(--text-main);
      padding: 24px 16px;
      max-width: 820px;
      margin: auto;
      min-height: 100vh;
    }

    #auth-section {
      max-width: 440px;
      margin: 48px auto 0 auto;
    }

    .brand-header {
      text-align: center;
      margin-bottom: 20px;
    }

    .brand-title {
      font-family: 'Orbitron', sans-serif;
      font-size: 1.35rem;
      letter-spacing: 3px;
      color: #fff;
      text-shadow: 0 0 18px rgba(0, 243, 255, 0.55);
      margin: 0;
    }

    .brand-sub {
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.75rem;
      color: var(--neon-cyan);
      letter-spacing: 2px;
      margin-top: 6px;
    }

    .card {
      background: var(--panel-bg);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid var(--border-glow);
      box-shadow: 0 0 25px rgba(0, 243, 255, 0.06), inset 0 0 20px rgba(0, 243, 255, 0.02);
      padding: 26px;
      border-radius: 14px;
      margin-bottom: 24px;
      position: relative;
      overflow: hidden;
    }

    .card::before {
      content: '';
      position: absolute;
      top: 0; left: 0; right: 0;
      height: 2px;
      background: linear-gradient(90deg, transparent, var(--neon-cyan), var(--neon-purple), transparent);
    }

    .hidden { display: none !important; }

    h2 {
      font-family: 'Orbitron', sans-serif;
      margin-top: 0;
      font-size: 1.02rem;
      letter-spacing: 1.5px;
      text-transform: uppercase;
      color: var(--neon-cyan);
      text-shadow: 0 0 10px rgba(0, 243, 255, 0.45);
      display: flex;
      align-items: center;
      gap: 10px;
    }

    h2::before {
      content: '◈';
      color: var(--neon-purple);
      text-shadow: 0 0 10px var(--neon-purple);
    }

    input {
      width: 100%;
      padding: 13px 15px;
      margin: 8px 0;
      background: rgba(2, 6, 23, 0.85);
      border: 1px solid rgba(0, 243, 255, 0.25);
      border-radius: 8px;
      color: #fff;
      font-family: 'Rajdhani', sans-serif;
      font-size: 1.05rem;
      font-weight: 600;
      transition: all 0.25s ease;
    }

    input:focus {
      outline: none;
      border-color: var(--neon-cyan);
      box-shadow: 0 0 15px rgba(0, 243, 255, 0.35);
    }

    input::placeholder { color: var(--text-muted); }

    .grid-3 {
      display: grid;
      grid-template-columns: 1fr 1fr 110px;
      gap: 10px;
    }

    @media (max-width: 600px) {
      .grid-3 { grid-template-columns: 1fr; }
    }

    #card-element {
      background: rgba(2, 6, 23, 0.85);
      border: 1px solid rgba(0, 243, 255, 0.25);
      padding: 14px 15px;
      border-radius: 8px;
      margin: 12px 0;
      min-height: 46px;
      transition: all 0.25s ease;
    }

    #card-element.StripeElement--focus {
      border-color: var(--neon-cyan);
      box-shadow: 0 0 15px rgba(0, 243, 255, 0.35);
    }

    button {
      width: 100%;
      padding: 14px;
      background: linear-gradient(135deg, rgba(0, 243, 255, 0.15), rgba(0, 255, 136, 0.2));
      border: 1px solid var(--neon-green);
      color: var(--neon-green);
      border-radius: 8px;
      font-family: 'Orbitron', sans-serif;
      font-weight: 700;
      letter-spacing: 1.5px;
      text-transform: uppercase;
      cursor: pointer;
      font-size: 0.9rem;
      margin-top: 8px;
      box-shadow: 0 0 15px rgba(0, 255, 136, 0.2);
      transition: all 0.25s ease;
    }

    button:hover:not(:disabled) {
      background: var(--neon-green);
      color: #030712;
      box-shadow: 0 0 25px rgba(0, 255, 136, 0.65);
      transform: translateY(-1px);
    }

    button:disabled {
      border-color: #334155;
      color: #64748b;
      background: rgba(15, 23, 42, 0.5);
      box-shadow: none;
      cursor: not-allowed;
    }

    .btn-cyber {
      background: linear-gradient(135deg, rgba(188, 19, 254, 0.18), rgba(0, 243, 255, 0.18));
      border-color: var(--neon-cyan);
      color: var(--neon-cyan);
      box-shadow: 0 0 15px rgba(0, 243, 255, 0.2);
    }

    .btn-cyber:hover:not(:disabled) {
      background: var(--neon-cyan);
      color: #030712;
      box-shadow: 0 0 25px rgba(0, 243, 255, 0.65);
    }

    .btn-red {
      background: rgba(255, 42, 95, 0.15);
      border: 1px solid var(--neon-red);
      color: var(--neon-red);
      width: auto;
      padding: 7px 14px;
      font-size: 0.75rem;
      margin: 0;
      box-shadow: 0 0 10px rgba(255, 42, 95, 0.2);
    }

    .btn-red:hover:not(:disabled) {
      background: var(--neon-red);
      color: #fff;
      box-shadow: 0 0 20px rgba(255, 42, 95, 0.7);
    }

    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      background: rgba(6, 12, 26, 0.9);
      border: 1px solid var(--border-glow);
      padding: 16px 22px;
      border-radius: 12px;
      margin-bottom: 24px;
      box-shadow: 0 0 20px rgba(0, 243, 255, 0.08);
    }

    .user-tag {
      font-family: 'Orbitron', sans-serif;
      font-size: 0.95rem;
      color: #fff;
      letter-spacing: 1px;
    }

    .role-pill {
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.72rem;
      background: rgba(188, 19, 254, 0.2);
      border: 1px solid var(--neon-purple);
      color: #e879f9;
      padding: 3px 10px;
      border-radius: 20px;
      margin-left: 8px;
      text-transform: uppercase;
    }

    .cota-pill {
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.8rem;
      color: var(--neon-cyan);
      margin-left: 12px;
    }

    pre {
      background: #02040a;
      border: 1px solid rgba(0, 243, 255, 0.2);
      color: var(--neon-cyan);
      font-family: 'JetBrains Mono', monospace;
      padding: 16px;
      border-radius: 8px;
      overflow-x: auto;
      font-size: 0.82rem;
      margin-top: 18px;
      box-shadow: inset 0 0 15px rgba(0, 0, 0, 0.8);
    }

    .table-wrap { overflow-x: auto; }

    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 14px;
      font-size: 0.92rem;
    }

    th, td {
      text-align: left;
      padding: 12px 10px;
      border-bottom: 1px solid rgba(0, 243, 255, 0.12);
    }

    th {
      font-family: 'Orbitron', sans-serif;
      font-size: 0.72rem;
      letter-spacing: 1px;
      color: var(--text-muted);
      text-transform: uppercase;
      background: rgba(2, 6, 23, 0.6);
    }
  </style>
</head>
<body>
  <div id="auth-section">
    <div class="brand-header">
      <h1 class="brand-title">ZERO AUTH</h1>
      <div class="brand-sub">// NEXUS TERMINAL</div>
    </div>
    <div class="card">
      <h2>Acesso ao Terminal</h2>
      <input id="login-user" type="text" placeholder="Usuário" autocomplete="username" />
      <input id="login-pass" type="password" placeholder="Senha" autocomplete="current-password" />
      <button id="btn-login" type="button">Entrar</button>
    </div>
  </div>

  <div id="app-section" class="hidden">
    <div class="topbar">
      <div>
        <span id="ui-username" class="user-tag"></span>
        <span id="ui-role" class="role-pill"></span>
        <span id="ui-cota" class="cota-pill"></span>
      </div>
      <button id="btn-logout" class="btn-red" type="button">Sair</button>
    </div>

    <div class="card">
      <h2>Validar Cartão para Assinatura</h2>
      <div id="card-element"></div>
      <button id="btn-validate-card" type="button">Verificar Aptidão para Assinatura</button>
    </div>

    <div id="admin-card" class="card hidden">
      <h2>Painel Admin // Gerenciar Operadores</h2>
      <div class="grid-3">
        <input id="new-user" type="text" placeholder="Novo usuário" />
        <input id="new-pass" type="password" placeholder="Senha (mín. 4)" />
        <input id="new-cota" type="number" min="0" value="10" placeholder="Cota" />
      </div>
      <button id="btn-create-user" class="btn-cyber" type="button">Criar Operador</button>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Usuário</th>
              <th>Role</th>
              <th>Cota</th>
              <th>Ação</th>
            </tr>
          </thead>
          <tbody id="users-tbody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <pre id="output">Aguardando comando...</pre>

  <script>
    const STRIPE_PK = ${JSON.stringify(STRIPE_PUBLIC_KEY)};
    let token = localStorage.getItem('nexus_token') || '';
    let currentUser = null;
    let stripeClient = null;
    let cardElement = null;

    const outputEl = document.getElementById('output');
    const log = (data) => {
      outputEl.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    };

    function initStripeIfNeeded() {
      if (stripeClient || !STRIPE_PK || typeof Stripe === 'undefined') return;
      stripeClient = Stripe(STRIPE_PK);
      const elements = stripeClient.elements();
      cardElement = elements.create('card', {
        style: {
          base: {
            color: '#e2e8f0',
            fontFamily: 'Rajdhani, sans-serif',
            fontSize: '16px',
            '::placeholder': { color: '#64748b' }
          }
        }
      });
      cardElement.mount('#card-element');
    }

    function setSession(newToken, user) {
      token = newToken || '';
      currentUser = user || null;
      if (token) localStorage.setItem('nexus_token', token);
      else localStorage.removeItem('nexus_token');

      const logged = Boolean(token && currentUser);
      document.getElementById('auth-section').classList.toggle('hidden', logged);
      document.getElementById('app-section').classList.toggle('hidden', !logged);

      if (logged) {
        document.getElementById('ui-username').textContent = currentUser.username;
        document.getElementById('ui-role').textContent = currentUser.role;
        document.getElementById('ui-cota').textContent = 'COTA: ' + (currentUser.cota ?? 0);
        const isAdmin = currentUser.role === 'admin';
        document.getElementById('admin-card').classList.toggle('hidden', !isAdmin);
        initStripeIfNeeded();
        if (isAdmin) carregarUsuarios();
      }
    }

    async function api(path, options = {}) {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      if (token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(path, { ...options, headers });
      const raw = await res.text();
      let data = {};
      try {
        data = raw ? JSON.parse(raw) : {};
      } catch {
        data = { erro: 'HTTP ' + res.status + ': ' + raw.slice(0, 180) };
      }
      if (!res.ok) throw new Error(data.erro || ('Erro HTTP ' + res.status));
      return data;
    }

    async function carregarUsuarios() {
      try {
        const data = await api('/api/users');
        const tbody = document.getElementById('users-tbody');
        tbody.innerHTML = '';
        (data.usuarios || []).forEach((u) => {
          const tr = document.createElement('tr');
          tr.innerHTML = \`
            <td>\${u.username}</td>
            <td>\${u.role}</td>
            <td>\${u.cota ?? 0}</td>
            <td><button class="btn-red" data-del="\${u.username}" type="button">Remover</button></td>
          \`;
          tbody.appendChild(tr);
        });
        tbody.querySelectorAll('[data-del]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api('/api/users/' + encodeURIComponent(btn.dataset.del), { method: 'DELETE' });
              log('Usuário removido: ' + btn.dataset.del);
              carregarUsuarios();
            } catch (e) {
              log({ erro: e.message });
            }
          });
        });
      } catch (e) {
        log({ erro: e.message });
      }
    }

    document.getElementById('btn-login').addEventListener('click', async () => {
      try {
        const username = document.getElementById('login-user').value.trim();
        const password = document.getElementById('login-pass').value;
        const data = await api('/api/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
        setSession(data.token, data.user);
        log({ status: 'Autenticado', user: data.user });
      } catch (e) {
        log({ erro: e.message });
      }
    });

    document.getElementById('btn-create-user').addEventListener('click', async () => {
      try {
        const username = document.getElementById('new-user').value.trim();
        const password = document.getElementById('new-pass').value;
        const cota = Number(document.getElementById('new-cota').value || 10);
        const data = await api('/api/users', {
          method: 'POST',
          body: JSON.stringify({ username, password, cota })
        });
        document.getElementById('new-user').value = '';
        document.getElementById('new-pass').value = '';
        log({ status: 'Operador criado', ...data });
        carregarUsuarios();
      } catch (e) {
        log({ erro: e.message });
      }
    });

    document.getElementById('btn-logout').addEventListener('click', () => {
      setSession('', null);
      log('Sessão encerrada.');
    });

    document.getElementById('btn-refresh-users')?.addEventListener('click', carregarUsuarios);

    document.getElementById('btn-validate-card').addEventListener('click', async () => {
      try {
        initStripeIfNeeded();
        const { paymentMethod, error } = await stripeClient.createPaymentMethod({
          type: 'card',
          card: cardElement
        });
        if (error) throw new Error(error.message);

        const res = await api('/api/validar-cartao', {
          method: 'POST',
          body: JSON.stringify({ paymentMethodId: paymentMethod.id })
        });

        if (res.status === 'requires_action' && res.clientSecret) {
          const confirmed = await stripeClient.confirmCardSetup(res.clientSecret);
          if (confirmed.error) throw new Error(confirmed.error.message);
          log({
            aptoParaAssinatura: confirmed.setupIntent.status === 'succeeded',
            status: confirmed.setupIntent.status,
            setupIntentId: confirmed.setupIntent.id
          });
          return;
        }

        log(res);
      } catch (e) {
        log({ erro: e.message });
      }
    });

    (async function restaurarSessao() {
      if (!token) return;
      try {
        const data = await api('/api/me');
        setSession(token, data.user);
        log({ status: 'Sessão restaurada', user: data.user });
      } catch {
        setSession('', null);
      }
    })();
  </script>
</body>
</html>`);
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Servidor rodando em http://localhost:${PORT}`));
}

module.exports = app;
