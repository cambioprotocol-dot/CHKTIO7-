# ZERO AUTH // NEXUS TERMINAL (V5 - PRONTO)

- Login padrão configurado como **tio7** / **tio7**.
- Armazenamento de usuários com divisão automática em chunks no metadata da Stripe para não estourar o limite de caracteres.
- Validação de cartão para assinatura via `SetupIntent` (`usage: 'off_session'`).
- Estrutura configurada para a Vercel (`api/index.js` + `app.js` + `vercel.json`).
