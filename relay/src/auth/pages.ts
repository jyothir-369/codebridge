export function renderLoginPage(error?: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>CodeBridge Owner Login</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; padding: 2rem; border-radius: 8px; width: 100%; max-width: 400px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
    h2 { margin-top: 0; color: #38bdf8; }
    label { display: block; margin-bottom: 0.5rem; font-size: 0.875rem; color: #94a3b8; }
    input[type="password"] { width: 100%; padding: 0.75rem; border: 1px solid #334155; border-radius: 4px; background: #0f172a; color: #fff; box-sizing: border-box; margin-bottom: 1rem; }
    button { width: 100%; padding: 0.75rem; background: #3b82f6; color: white; border: none; border-radius: 4px; font-weight: bold; cursor: pointer; }
    button:hover { background: #2563eb; }
    .error { background: #7f1d1d; color: #fca5a5; padding: 0.75rem; border-radius: 4px; margin-bottom: 1rem; font-size: 0.875rem; }
  </style>
</head>
<body>
  <div class="card">
    <h2>CodeBridge Authentication</h2>
    <p style="font-size: 0.875rem; color: #94a3b8;">Enter your owner master passphrase to continue.</p>
    ${error ? `<div class="error">${error}</div>` : ''}
    <form method="POST">
      <input type="hidden" name="action" value="login">
      <label for="passphrase">Master Passphrase</label>
      <input type="password" id="passphrase" name="passphrase" required autofocus>
      <button type="submit">Sign In</button>
    </form>
  </div>
</body>
</html>`;
}

export function renderConsentPage(
  clientName: string,
  projects: string[],
  clientId: string,
  redirectUri: string,
  codeChallenge: string,
  state: string,
  resource: string
): string {
  const projectListHtml = projects.length > 0
    ? projects.map(p => `<li>${p}</li>`).join('')
    : '<li>All allowlisted local projects</li>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>CodeBridge Authorization Consent</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; padding: 2rem; border-radius: 8px; width: 100%; max-width: 450px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
    h2 { margin-top: 0; color: #38bdf8; }
    ul { background: #0f172a; padding: 1rem 1rem 1rem 2rem; border-radius: 4px; border: 1px solid #334155; max-height: 150px; overflow-y: auto; }
    li { font-size: 0.875rem; color: #cbd5e1; margin-bottom: 0.25rem; }
    .actions { display: flex; gap: 1rem; margin-top: 1.5rem; }
    button { flex: 1; padding: 0.75rem; border: none; border-radius: 4px; font-weight: bold; cursor: pointer; }
    .btn-allow { background: #22c55e; color: white; }
    .btn-allow:hover { background: #16a34a; }
    .btn-deny { background: #64748b; color: white; }
    .btn-deny:hover { background: #475569; }
    .app-name { color: #f43f5e; font-weight: bold; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Authorize Application</h2>
    <p style="font-size: 0.875rem; color: #94a3b8;">
      The AI client <span class="app-name">${clientName || 'External AI Tool'}</span> is requesting access to your CodeBridge relay.
    </p>
    <p style="font-size: 0.875rem; color: #94a3b8; margin-bottom: 0.5rem;">It will have access to read allowlisted projects:</p>
    <ul>
      ${projectListHtml}
    </ul>
    <form method="POST">
      <input type="hidden" name="action" value="consent">
      <input type="hidden" name="client_id" value="${clientId}">
      <input type="hidden" name="redirect_uri" value="${redirectUri}">
      <input type="hidden" name="code_challenge" value="${codeChallenge}">
      <input type="hidden" name="state" value="${state}">
      <input type="hidden" name="resource" value="${resource}">
      <div class="actions">
        <button type="submit" name="consent" value="deny" class="btn-deny">Deny</button>
        <button type="submit" name="consent" value="allow" class="btn-allow">Allow Access</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
