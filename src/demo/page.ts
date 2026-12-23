export interface DemoPageConfig {
  evalHooksEnabled: boolean;
  offerTimeoutSeconds: number;
  storageMode: string;
}

export function renderDemoPage(config: DemoPageConfig): string {
  const safeConfig = JSON.stringify(config).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tomato Live — Test Console</title>
  <style>
    :root {
      --bg: #f4f5f8;
      --card: #ffffff;
      --ink: #111827;
      --muted: #6b7280;
      --border: #e5e7eb;
      --brand: #e23744;
      --brand-dark: #c42330;
      --blue: #2563eb;
      --green: #059669;
      --amber: #d97706;
      --purple: #7c3aed;
      --slate: #0f172a;
      --radius: 12px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--ink);
      font-size: 13px;
      line-height: 1.45;
    }
    button, input, select, textarea {
      font: inherit;
      color: inherit;
    }
    .topbar {
      background: var(--slate);
      color: #fff;
      padding: 12px 18px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      position: sticky;
      top: 0;
      z-index: 20;
      box-shadow: 0 2px 10px rgba(0,0,0,0.18);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 15px;
      letter-spacing: -0.01em;
    }
    .brand-dot {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: var(--brand);
      display: grid;
      place-items: center;
      font-size: 15px;
      font-weight: 800;
    }
    .topbar-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: rgba(255,255,255,0.12);
      color: #e2e8f0;
      white-space: nowrap;
    }
    .pill .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #94a3b8;
    }
    .pill.ok .dot { background: #34d399; }
    .pill.warn .dot { background: #fbbf24; }
    .pill.bad .dot { background: #f87171; }
    .topbar-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .btn {
      border: 1px solid var(--border);
      background: #fff;
      color: var(--ink);
      padding: 6px 11px;
      border-radius: 8px;
      font-weight: 600;
      font-size: 12px;
      cursor: pointer;
      transition: background 0.12s, border-color 0.12s, transform 0.05s;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .btn:hover:not(:disabled) { background: #f9fafb; border-color: #d1d5db; }
    .btn:active:not(:disabled) { transform: translateY(1px); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: var(--brand); border-color: var(--brand); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--brand-dark); border-color: var(--brand-dark); }
    .btn-dark { background: #1e293b; border-color: #334155; color: #f8fafc; }
    .btn-dark:hover:not(:disabled) { background: #334155; border-color: #475569; }
    .btn-green { background: var(--green); border-color: var(--green); color: #fff; }
    .btn-green:hover:not(:disabled) { background: #047857; border-color: #047857; }
    .btn-blue { background: var(--blue); border-color: var(--blue); color: #fff; }
    .btn-blue:hover:not(:disabled) { background: #1d4ed8; border-color: #1d4ed8; }
    .btn-amber { background: var(--amber); border-color: var(--amber); color: #fff; }
    .btn-amber:hover:not(:disabled) { background: #b45309; border-color: #b45309; }
    .btn-danger-outline { color: #b91c1c; border-color: #fecaca; background: #fef2f2; }
    .btn-danger-outline:hover:not(:disabled) { background: #fee2e2; border-color: #fca5a5; }
    .btn-sm { padding: 4px 8px; font-size: 11px; border-radius: 6px; }

    .container {
      max-width: 1480px;
      margin: 0 auto;
      padding: 14px 16px 28px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .banner {
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid #fde68a;
      background: #fffbeb;
      color: #92400e;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
    }
    .banner.hidden { display: none; }
    .toast-bar {
      min-height: 20px;
      font-size: 12px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #fff;
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .toast-bar.show { display: flex; }
    .toast-bar.ok { border-color: #a7f3d0; background: #ecfdf5; color: #065f46; }
    .toast-bar.err { border-color: #fecaca; background: #fef2f2; color: #991b1b; }
    .toast-bar.info { border-color: #bfdbfe; background: #eff6ff; color: #1e40af; }

    .context-strip {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 14px;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
      align-items: end;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .field label {
      font-size: 11px;
      font-weight: 600;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    input[type="text"], input[type="number"], select, textarea {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 9px;
      background: #fff;
      font-size: 12px;
      outline: none;
      width: 100%;
    }
    input:focus, select:focus, textarea:focus {
      border-color: var(--blue);
      box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.14);
    }
    .mono { font-family: var(--mono); }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }
    @media (max-width: 1024px) {
      .grid-2 { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .card-header {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: #fafbfc;
    }
    .card-title {
      font-weight: 700;
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .role-tag {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 2px 7px;
      border-radius: 999px;
    }
    .tag-cust { background: #fee2e2; color: #b91c1c; }
    .tag-pay { background: #ede9fe; color: #6d28d9; }
    .tag-rest { background: #fef3c7; color: #92400e; }
    .tag-rider { background: #dbeafe; color: #1d4ed8; }
    .tag-sse { background: #d1fae5; color: #065f46; }
    .card-body {
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .row-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
      gap: 8px;
    }
    .summary-box {
      border: 1px solid var(--border);
      background: #f9fafb;
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
      gap: 6px 10px;
    }
    .kv-label { font-size: 10px; color: var(--muted); text-transform: uppercase; font-weight: 600; }
    .kv-val { font-size: 12px; font-weight: 600; word-break: break-all; }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.02em;
      background: #e5e7eb;
      color: #374151;
    }
    .b-green { background: #d1fae5; color: #065f46; }
    .b-amber { background: #fef3c7; color: #92400e; }
    .b-blue { background: #dbeafe; color: #1e40af; }
    .b-red { background: #fee2e2; color: #991b1b; }
    .b-purple { background: #ede9fe; color: #6d28d9; }

    .stepper {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
    }
    .step {
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      background: #f3f4f6;
      color: #9ca3af;
      border: 1px solid #e5e7eb;
    }
    .step.done { background: #d1fae5; color: #065f46; border-color: #6ee7b7; }
    .step.active { background: var(--brand); color: #fff; border-color: var(--brand); }
    .step.cancelled { background: #fee2e2; color: #991b1b; border-color: #fca5a5; }
    .step-arrow { color: #cbd5e1; font-size: 10px; }

    .offer-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .offer-item {
      border: 1px solid #bfdbfe;
      background: #eff6ff;
      border-radius: 9px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .empty {
      color: var(--muted);
      font-size: 12px;
      padding: 10px;
      border: 1px dashed var(--border);
      border-radius: 8px;
      text-align: center;
      background: #fcfcfd;
    }

    canvas#mapCanvas {
      width: 100%;
      height: 240px;
      display: block;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: #f8fafc;
    }
    .map-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 11px;
      color: var(--muted);
    }
    .legend-dot {
      display: inline-block;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      margin-right: 4px;
      vertical-align: middle;
    }

    .scroll-list {
      max-height: 260px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .sse-item {
      border: 1px solid var(--border);
      border-left: 3px solid var(--green);
      border-radius: 6px;
      padding: 6px 8px;
      background: #fafbfc;
      font-size: 11px;
    }
    .sse-item .sse-head {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      font-weight: 700;
    }
    .sse-item pre {
      margin: 4px 0 0;
      font-family: var(--mono);
      font-size: 10px;
      white-space: pre-wrap;
      word-break: break-word;
      color: #374151;
    }

    .tabs {
      display: flex;
      gap: 4px;
    }
    .tab {
      border: none;
      background: transparent;
      padding: 5px 10px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
    }
    .tab.active {
      background: #e2e8f0;
      color: var(--ink);
    }
    .tab-pane { display: none; flex-direction: column; gap: 10px; }
    .tab-pane.active { display: flex; }

    .log-item {
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 9px;
      background: #fff;
      font-size: 11px;
    }
    .log-head {
      display: flex;
      align-items: center;
      gap: 7px;
      cursor: pointer;
      user-select: none;
      flex-wrap: wrap;
    }
    .log-body {
      display: none;
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 10px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 220px;
      overflow-y: auto;
      background: #f8fafc;
      padding: 7px;
      border-radius: 6px;
    }
    .log-item.open .log-body { display: block; }
    .method {
      font-family: var(--mono);
      font-weight: 700;
      font-size: 10px;
      padding: 1px 5px;
      border-radius: 4px;
      background: #f1f5f9;
      color: #0f172a;
    }
    .status-ok { color: #065f46; background: #d1fae5; padding: 1px 6px; border-radius: 4px; font-weight: 700; font-family: var(--mono); font-size: 10px; }
    .status-err { color: #991b1b; background: #fee2e2; padding: 1px 6px; border-radius: 4px; font-weight: 700; font-family: var(--mono); font-size: 10px; }
    .metric-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
      gap: 8px;
    }
    .metric-box {
      border: 1px solid var(--border);
      background: #f9fafb;
      border-radius: 8px;
      padding: 8px 10px;
    }
    .metric-num { font-size: 18px; font-weight: 800; letter-spacing: -0.02em; }
    .metric-lbl { font-size: 10px; color: var(--muted); font-weight: 600; text-transform: uppercase; }
    .answer-box {
      border: 1px solid #bfdbfe;
      background: #eff6ff;
      border-radius: 9px;
      padding: 10px 12px;
      font-size: 12px;
      white-space: pre-wrap;
    }
    details summary { cursor: pointer; font-weight: 600; font-size: 11px; color: var(--muted); }
    details pre {
      margin: 6px 0 0;
      font-family: var(--mono);
      font-size: 10px;
      background: #f8fafc;
      border: 1px solid var(--border);
      padding: 8px;
      border-radius: 6px;
      max-height: 180px;
      overflow-y: auto;
      white-space: pre-wrap;
    }
    .helper { font-size: 11px; color: var(--muted); }
    a.top-link {
      color: #cbd5e1;
      text-decoration: none;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 8px;
      border-radius: 6px;
    }
    a.top-link:hover { background: rgba(255,255,255,0.1); color: #fff; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <div class="brand-dot">T</div>
      <div>Tomato Live — Test Console</div>
    </div>
    <div class="topbar-meta">
      <span class="pill" id="pillStorage"><span class="dot"></span>mode: ${config.storageMode}</span>
      <span class="pill" id="pillRiders"><span class="dot"></span>riders: —</span>
      <span class="pill" id="pillSurge"><span class="dot"></span>surge: —</span>
      <span class="pill" id="pillInv"><span class="dot"></span>invariants: —</span>
    </div>
    <div class="topbar-actions">
      <a class="top-link" href="/docs" target="_blank" rel="noopener">Swagger /docs</a>
      <button class="btn btn-primary" id="btnSeed">Seed Actors</button>
      <button class="btn btn-dark" id="btnQuickFlow" disabled title="Seed -> Order -> Pay -> Accept -> Ready">Quick Flow to Dispatch</button>
      <button class="btn btn-dark" id="btnRefreshAll">Refresh</button>
    </div>
  </header>

  <main class="container">
    <div class="banner hidden" id="evalDisabledBanner">
      <span><strong>Eval hooks are disabled.</strong> Set <code>ENABLE_EVAL_HOOKS=true</code> to enable one-click actor seeding, webhook HMAC signing, and admin metrics in this console.</span>
    </div>

    <div class="toast-bar" id="toastBar">
      <span id="toastText"></span>
      <button class="btn btn-sm" id="toastClose" type="button">Dismiss</button>
    </div>

    <section class="context-strip">
      <div class="field">
        <label>Customer</label>
        <select id="selCustomer"><option value="">— Click Seed Actors —</option></select>
      </div>
      <div class="field">
        <label>Restaurant</label>
        <select id="selRestaurant"><option value="">— Click Seed Actors —</option></select>
      </div>
      <div class="field">
        <label>Rider</label>
        <select id="selRider"><option value="">— Click Seed Actors —</option></select>
      </div>
      <div class="field">
        <label>Active Order</label>
        <select id="selOrder"><option value="">— No orders yet —</option></select>
      </div>
    </section>

    <div class="grid-2">
      <!-- CUSTOMER & ORDER -->
      <section class="card">
        <div class="card-header">
          <div class="card-title"><span class="role-tag tag-cust">Customer</span> Create & Track Order</div>
          <button class="btn btn-sm" id="btnOrderRefresh" disabled>Reload Order</button>
        </div>
        <div class="card-body">
          <div class="row-grid">
            <div class="field" style="grid-column: span 2;">
              <label>Item Name</label>
              <input type="text" id="inItemName" value="Butter Chicken Bowl" />
            </div>
            <div class="field">
              <label>Qty</label>
              <input type="number" id="inItemQty" min="1" value="1" />
            </div>
            <div class="field">
              <label>Price</label>
              <input type="number" id="inItemPrice" min="1" step="1" value="299" />
            </div>
          </div>
          <div class="row-grid">
            <div class="field">
              <label>Dropoff Lat</label>
              <input type="number" id="inDropLat" step="0.0005" value="12.9765" />
            </div>
            <div class="field">
              <label>Dropoff Lng</label>
              <input type="number" id="inDropLng" step="0.0005" value="77.5995" />
            </div>
            <div class="field" style="grid-column: span 2;">
              <label>Idempotency-Key</label>
              <div class="row" style="flex-wrap:nowrap;">
                <input type="text" id="inIdempKey" class="mono" placeholder="auto-generated" />
                <button class="btn btn-sm" id="btnNewIdempKey" type="button" title="Generate new key">New</button>
              </div>
            </div>
          </div>
          <div class="row">
            <label class="helper" style="display:flex;align-items:center;gap:5px;cursor:pointer;">
              <input type="checkbox" id="chkApplySurge" /> Apply surge pricing
            </label>
            <button class="btn btn-primary" id="btnCreateOrder" disabled>Place Order</button>
            <button class="btn btn-sm" id="btnReplayOrder" disabled title="Re-send exact same Idempotency-Key">Replay Same Key</button>
            <button class="btn btn-sm btn-danger-outline" id="btnCancelAsCustomer" disabled>Cancel Order</button>
          </div>

          <div class="summary-box" id="orderSummary">
            <div class="empty">Place an order (or click <strong>Quick Flow to Dispatch</strong>) to see its live state machine here.</div>
          </div>
        </div>
      </section>

      <!-- PAYMENTS & WEBHOOK -->
      <section class="card">
        <div class="card-header">
          <div class="card-title"><span class="role-tag tag-pay">Payments</span> HMAC Webhook Simulator</div>
          <span class="helper">Uses real <code class="mono">/api/payments/webhook</code></span>
        </div>
        <div class="card-body">
          <div class="row-grid">
            <div class="field" style="grid-column: span 2;">
              <label>Webhook Event ID</label>
              <div class="row" style="flex-wrap:nowrap;">
                <input type="text" id="inEventId" class="mono" placeholder="auto-filled from order" />
                <button class="btn btn-sm" id="btnNewEventId" type="button">New</button>
              </div>
            </div>
            <div class="field">
              <label>Amount</label>
              <input type="number" id="inPayAmount" step="0.01" placeholder="order total" />
            </div>
          </div>
          <div class="row">
            <button class="btn btn-green" id="btnPayValid" disabled>Pay (Valid HMAC)</button>
            <button class="btn btn-sm" id="btnPayDup" disabled title="Re-send same Event ID">Replay Duplicate</button>
            <button class="btn btn-sm btn-amber" id="btnPayFail" disabled>Send Failed</button>
          </div>
          <div class="row">
            <span class="helper" style="font-weight:600;">Negative tests:</span>
            <button class="btn btn-sm btn-danger-outline" id="btnPayBadSig" disabled>Bad Signature (401)</button>
            <button class="btn btn-sm btn-danger-outline" id="btnPayExpired" disabled>Expired Timestamp (401)</button>
            <button class="btn btn-sm btn-danger-outline" id="btnPayWrongAmt" disabled>Wrong Amount (400)</button>
          </div>
          <div class="summary-box" id="paySummary">
            <div class="helper">Payment secret never leaves the server — the console asks <code class="mono">/api/eval/sign-webhook</code> to sign the exact raw body, then posts to <code class="mono">/api/payments/webhook</code>.</div>
          </div>
        </div>
      </section>

      <!-- RESTAURANT -->
      <section class="card">
        <div class="card-header">
          <div class="card-title"><span class="role-tag tag-rest">Restaurant</span> Order Prep & Dispatch Trigger</div>
          <div class="row" style="gap:6px;">
            <span class="badge" id="restSseBadge">Stream Off</span>
            <button class="btn btn-sm" id="btnRestListOrders" disabled>List Orders</button>
          </div>
        </div>
        <div class="card-body">
          <div class="helper">Streams live incoming orders via <code class="mono">/api/restaurants/:id/stream</code>. Try clicking <strong>Accept</strong> before paying to verify the payment gate.</div>
          <div class="row">
            <button class="btn btn-amber" id="btnRestAccept" disabled>Accept (ACCEPTED)</button>
            <button class="btn btn-green" id="btnRestReady" disabled>Mark Ready (READY → Dispatch)</button>
            <button class="btn btn-sm btn-danger-outline" id="btnRestCancel" disabled>Cancel</button>
          </div>
          <div class="summary-box" id="restSummary">
            <div class="empty">No restaurant order selected yet.</div>
          </div>
          <div>
            <div class="row" style="justify-content:space-between;margin-bottom:5px;">
              <span class="helper" style="font-weight:700;text-transform:uppercase;">Live Restaurant Queue (selected restaurant)</span>
              <span class="helper" id="restOrderCountBadge">0 orders</span>
            </div>
            <div class="scroll-list" id="restOrderList" style="max-height:200px;">
              <div class="empty">Seed actors or create orders to see all incoming restaurant orders live.</div>
            </div>
          </div>
        </div>
      </section>

      <!-- RIDER & DISPATCH -->
      <section class="card">
        <div class="card-header">
          <div class="card-title"><span class="role-tag tag-rider">Rider</span> Offers, GPS Pings & Delivery</div>
          <div class="row" style="gap:6px;">
            <label class="helper" style="display:flex;align-items:center;gap:4px;cursor:pointer;">
              <input type="checkbox" id="chkAutoPoll" checked /> Auto-poll offers
            </label>
            <button class="btn btn-sm" id="btnPollOffers" disabled>Poll Now</button>
          </div>
        </div>
        <div class="card-body">
          <div class="row-grid">
            <div class="field">
              <label>Rider Lat</label>
              <input type="number" id="inRiderLat" step="0.0005" value="12.9720" />
            </div>
            <div class="field">
              <label>Rider Lng</label>
              <input type="number" id="inRiderLng" step="0.0005" value="77.5950" />
            </div>
            <div class="field">
              <label>Speed km/h</label>
              <input type="number" id="inRiderSpeed" min="0" max="150" value="28" />
            </div>
          </div>
          <div class="row">
            <button class="btn btn-blue btn-sm" id="btnSendPing" disabled>Send GPS Ping</button>
            <button class="btn btn-sm" id="btnAutoMove" disabled>Start Auto-Move</button>
            <button class="btn btn-sm btn-amber" id="btnRiderPickup" disabled>Pick Up</button>
            <button class="btn btn-sm btn-green" id="btnRiderDeliver" disabled>Deliver</button>
          </div>
          <div>
            <div class="row" style="justify-content:space-between;margin-bottom:5px;">
              <span class="helper" style="font-weight:700;text-transform:uppercase;">Live Pending Offers (all seeded riders)</span>
              <span class="helper" id="offerCountBadge">0 pending</span>
            </div>
            <div class="offer-list" id="offerList">
              <div class="empty">Mark an order <strong>READY</strong> — the async dispatch worker will send an offer here automatically.</div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- BOTTOM: LIVE MAP + SSE | SUPPORT / OPS / API LOG -->
    <div class="grid-2">
      <section class="card">
        <div class="card-header">
          <div class="card-title"><span class="role-tag tag-sse">Live SSE</span> Map & Tracking Stream</div>
          <span class="badge" id="sseStatusBadge">Disconnected</span>
        </div>
        <div class="card-body">
          <canvas id="mapCanvas" width="640" height="240"></canvas>
          <div class="map-legend">
            <span><span class="legend-dot" style="background:#f59e0b"></span>Restaurant</span>
            <span><span class="legend-dot" style="background:#10b981"></span>Dropoff</span>
            <span><span class="legend-dot" style="background:#3b82f6"></span>Online Rider</span>
            <span><span class="legend-dot" style="background:#e23744"></span>Assigned Rider</span>
            <span class="mono" id="etaReadout" style="margin-left:auto;font-weight:700;color:var(--ink);">ETA: —</span>
          </div>
          <div class="row" style="justify-content:space-between;">
            <span class="helper" style="font-weight:700;text-transform:uppercase;">SSE Event Stream</span>
            <button class="btn btn-sm" id="btnClearSse">Clear</button>
          </div>
          <div class="scroll-list" id="sseLog">
            <div class="empty">Select or create an order to connect <code class="mono">GET /api/orders/:id/track</code>.</div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <div class="tabs">
            <button class="tab active" data-tab="log">API Activity Log <span id="logCount" class="badge">0</span></button>
            <button class="tab" data-tab="support">AI Support</button>
            <button class="tab" data-tab="ops">Ops & Invariants</button>
          </div>
          <button class="btn btn-sm" id="btnClearLog">Clear Log</button>
        </div>
        <div class="card-body">
          <div class="tab-pane active" id="pane-log">
            <div class="scroll-list" id="apiLog" style="max-height:420px;">
              <div class="empty">Every request sent from this console appears here with status, latency, role, and full JSON response.</div>
            </div>
          </div>

          <div class="tab-pane" id="pane-support">
            <div class="row">
              <button class="btn btn-sm" data-q="Where is my order?">Where is my order?</button>
              <button class="btn btn-sm" data-q="Why is my order delayed?">Why is it delayed?</button>
              <button class="btn btn-sm" data-q="Who is my assigned rider and what is the ETA?">Rider & ETA</button>
            </div>
            <div class="row" style="flex-wrap:nowrap;">
              <input type="text" id="inSupportQ" value="Where is my order?" placeholder="Ask about the active order..." />
              <button class="btn btn-primary" id="btnAskSupport" disabled>Ask</button>
            </div>
            <div id="supportOutput"><div class="empty">Ask a question grounded in real order, dispatch, and telemetry tool calls.</div></div>
          </div>

          <div class="tab-pane" id="pane-ops">
            <div class="row" style="justify-content:space-between;">
              <span class="helper">Live metrics from <code class="mono">/ready</code>, <code class="mono">/api/ops/metrics</code> & <code class="mono">/api/ops/delays</code></span>
              <button class="btn btn-sm" id="btnRefreshOps">Refresh Metrics</button>
            </div>
            <div class="metric-grid" id="opsMetricsGrid"></div>
            <details open>
              <summary>Surge & Delay Breakdown JSON</summary>
              <pre id="opsJson">—</pre>
            </details>
          </div>
        </div>
      </section>
    </div>
  </main>

  <script>
    const DEMO_CONFIG = ${safeConfig};
    const CENTER = { lat: 12.9716, lng: 77.5946 };

    const state = {
      customers: [],   // { id, token, label }
      restaurants: [], // { id, token, name, location }
      riders: [],      // { id, token, capacity, label, online, active_load, last_location }
      orders: new Map(), // id -> order
      adminToken: null,
      activeOrderId: null,
      offers: [],      // flattened offers with riderId/riderToken/riderLabel
      sse: null,
      sseOrderId: null,
      restSse: null,
      restSseId: null,
      pollTimer: null,
      moveTimer: null,
      lastCreatePayload: null,
      lastEventPayload: null,
      apiLogCount: 0,
    };

    const $ = (id) => document.getElementById(id);

    function esc(v) {
      return String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
    }

    function shortId(id) {
      return id ? String(id).slice(0, 8) : '—';
    }

    function randId(prefix) {
      const s = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(16).slice(2)).slice(0, 8);
      return prefix + '-' + s;
    }

    let toastTimeout = null;
    function toast(msg, kind = 'info') {
      const bar = $('toastBar');
      bar.className = 'toast-bar show ' + kind;
      $('toastText').textContent = msg;
      clearTimeout(toastTimeout);
      toastTimeout = setTimeout(() => { bar.classList.remove('show'); }, 6000);
    }

    $('toastClose').onclick = () => $('toastBar').classList.remove('show');

    if (!DEMO_CONFIG.evalHooksEnabled) {
      $('evalDisabledBanner').classList.remove('hidden');
      $('btnSeed').disabled = true;
    }

    // Tabs
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $('pane-' + btn.dataset.tab).classList.add('active');
        if (btn.dataset.tab === 'ops') refreshOps();
      });
    });

    async function apiCall(method, path, { token, role, body, rawBody, headers, silentLog } = {}) {
      const t0 = performance.now();
      const hdrs = { ...(headers || {}) };
      let payload;
      if (rawBody !== undefined) {
        payload = rawBody;
        if (!hdrs['Content-Type']) hdrs['Content-Type'] = 'application/json';
      } else if (body !== undefined) {
        payload = JSON.stringify(body);
        if (!hdrs['Content-Type']) hdrs['Content-Type'] = 'application/json';
      }
      if (token) hdrs['Authorization'] = 'Bearer ' + token;

      const res = await fetch(path, { method, headers: hdrs, body: payload });
      const ms = Math.round(performance.now() - t0);
      let data = null;
      const text = await res.text();
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
      const replayed = res.headers.get('x-idempotency-replayed') === 'true';

      if (!silentLog) {
        appendApiLog({ method, path, status: res.status, ms, role: role || 'public', replayed, data });
      }
      return { ok: res.ok, status: res.status, data, replayed, headers: res.headers };
    }

    function appendApiLog(entry) {
      const list = $('apiLog');
      if (state.apiLogCount === 0) list.innerHTML = '';
      state.apiLogCount++;
      $('logCount').textContent = String(state.apiLogCount);

      const el = document.createElement('div');
      el.className = 'log-item';
      const stCls = entry.status >= 200 && entry.status < 300 ? 'status-ok' : 'status-err';
      const timeStr = new Date().toLocaleTimeString();
      el.innerHTML =
        '<div class="log-head">' +
          '<span class="method">' + esc(entry.method) + '</span>' +
          '<span class="' + stCls + '">' + entry.status + '</span>' +
          '<span class="mono" style="font-weight:600;">' + esc(entry.path) + '</span>' +
          (entry.replayed ? '<span class="badge b-purple">REPLAYED</span>' : '') +
          '<span class="badge">' + esc(entry.role) + '</span>' +
          '<span class="helper" style="margin-left:auto;">' + entry.ms + 'ms · ' + timeStr + '</span>' +
        '</div>' +
        '<div class="log-body">' + esc(JSON.stringify(entry.data, null, 2)) + '</div>';
      el.querySelector('.log-head').addEventListener('click', () => el.classList.toggle('open'));
      list.prepend(el);
      while (list.children.length > 60) list.removeChild(list.lastChild);
    }

    function appendSseEvent(eventName, payload) {
      const list = $('sseLog');
      if (list.querySelector('.empty')) list.innerHTML = '';
      const el = document.createElement('div');
      el.className = 'sse-item';
      const colorMap = {
        'snapshot': '#6366f1',
        'payment.succeeded': '#059669',
        'payment.failed': '#dc2626',
        'order.status': '#d97706',
        'rider.assigned': '#2563eb',
        'rider.location': '#e23744',
        'order.delivered': '#059669',
        'order.cancelled': '#dc2626',
        'offer.expired': '#6b7280',
      };
      el.style.borderLeftColor = colorMap[eventName] || '#059669';
      el.innerHTML =
        '<div class="sse-head">' +
          '<span>' + esc(eventName) + '</span>' +
          '<span class="helper">' + new Date().toLocaleTimeString() + '</span>' +
        '</div>' +
        '<pre>' + esc(JSON.stringify(payload.data ?? payload, null, 2)) + '</pre>';
      list.prepend(el);
      while (list.children.length > 50) list.removeChild(list.lastChild);
    }

    function getSelectedCustomer() {
      return state.customers.find((c) => c.id === $('selCustomer').value) || null;
    }
    function getSelectedRestaurant() {
      return state.restaurants.find((r) => r.id === $('selRestaurant').value) || null;
    }
    function getSelectedRider() {
      return state.riders.find((r) => r.id === $('selRider').value) || null;
    }
    function getActiveOrder() {
      return state.activeOrderId ? (state.orders.get(state.activeOrderId) || null) : null;
    }

    function syncButtons() {
      const hasCust = Boolean(getSelectedCustomer());
      const hasRest = Boolean(getSelectedRestaurant());
      const hasRider = Boolean(getSelectedRider());
      const order = getActiveOrder();
      const hasOrder = Boolean(order);

      $('btnQuickFlow').disabled = !DEMO_CONFIG.evalHooksEnabled;
      $('btnCreateOrder').disabled = !(hasCust && hasRest);
      $('btnReplayOrder').disabled = !state.lastCreatePayload;
      $('btnOrderRefresh').disabled = !hasOrder;
      $('btnCancelAsCustomer').disabled = !hasOrder;

      const payReady = hasOrder && DEMO_CONFIG.evalHooksEnabled;
      $('btnPayValid').disabled = !payReady;
      $('btnPayDup').disabled = !(payReady && state.lastEventPayload);
      $('btnPayFail').disabled = !payReady;
      $('btnPayBadSig').disabled = !hasOrder;
      $('btnPayExpired').disabled = !payReady;
      $('btnPayWrongAmt').disabled = !payReady;

      $('btnRestListOrders').disabled = !hasRest;
      $('btnRestAccept').disabled = !(hasOrder && hasRest);
      $('btnRestReady').disabled = !(hasOrder && hasRest);
      $('btnRestCancel').disabled = !(hasOrder && hasRest);

      $('btnPollOffers').disabled = state.riders.length === 0;
      $('btnSendPing').disabled = !hasRider;
      $('btnAutoMove').disabled = !hasRider;
      $('btnRiderPickup').disabled = !(hasOrder && (order.rider_id || hasRider));
      $('btnRiderDeliver').disabled = !(hasOrder && (order.rider_id || hasRider));

      $('btnAskSupport').disabled = !(hasCust && hasOrder);
    }

    function populateSelectors() {
      const prevC = $('selCustomer').value;
      $('selCustomer').innerHTML = state.customers.length
        ? state.customers.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.label) + ' (' + shortId(c.id) + ')</option>').join('')
        : '<option value="">— Click Seed Actors —</option>';
      if (state.customers.some((c) => c.id === prevC)) $('selCustomer').value = prevC;

      const prevR = $('selRestaurant').value;
      $('selRestaurant').innerHTML = state.restaurants.length
        ? state.restaurants.map((r) => '<option value="' + esc(r.id) + '">' + esc(r.name) + ' (' + shortId(r.id) + ')</option>').join('')
        : '<option value="">— Click Seed Actors —</option>';
      if (state.restaurants.some((r) => r.id === prevR)) $('selRestaurant').value = prevR;

      const prevRd = $('selRider').value;
      $('selRider').innerHTML = state.riders.length
        ? state.riders.map((r) =>
            '<option value="' + esc(r.id) + '">' + esc(r.label) + ' · load ' + (r.active_load ?? 0) + '/' + r.capacity + (r.online === false ? ' [OFFLINE]' : '') + '</option>'
          ).join('')
        : '<option value="">— Click Seed Actors —</option>';
      if (state.riders.some((r) => r.id === prevRd)) $('selRider').value = prevRd;

      const orderArr = Array.from(state.orders.values()).reverse();
      $('selOrder').innerHTML = orderArr.length
        ? orderArr.map((o) => '<option value="' + esc(o.id) + '">#' + shortId(o.id) + ' · ' + esc(o.status) + ' · ' + esc(o.payment_status) + ' · ₹' + o.total + '</option>').join('')
        : '<option value="">— No orders yet —</option>';
      if (state.activeOrderId && state.orders.has(state.activeOrderId)) {
        $('selOrder').value = state.activeOrderId;
      }

      syncRiderInputsFromSelected();
      syncButtons();
    }

    function syncRiderInputsFromSelected() {
      const rider = getSelectedRider();
      if (rider && rider.last_location) {
        $('inRiderLat').value = rider.last_location.lat.toFixed(5);
        $('inRiderLng').value = rider.last_location.lng.toFixed(5);
      }
    }

    function renderOrderSummary() {
      const order = getActiveOrder();
      if (!order) {
        $('orderSummary').innerHTML = '<div class="empty">Place an order (or click <strong>Quick Flow to Dispatch</strong>) to see its live state machine here.</div>';
        $('restSummary').innerHTML = '<div class="empty">No restaurant order selected yet.</div>';
        $('etaReadout').textContent = 'ETA: —';
        drawMap();
        return;
      }

      const steps = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
      const curIdx = steps.indexOf(order.status);
      let stepperHtml = '<div class="stepper">';
      steps.forEach((st, idx) => {
        const cls = order.status === 'CANCELLED'
          ? 'step cancelled'
          : idx < curIdx ? 'step done' : idx === curIdx ? 'step active' : 'step';
        stepperHtml += '<span class="' + cls + '">' + st + '</span>';
        if (idx < steps.length - 1) stepperHtml += '<span class="step-arrow">→</span>';
      });
      if (order.status === 'CANCELLED') {
        stepperHtml += '<span class="step-arrow">→</span><span class="step cancelled">CANCELLED</span>';
      }
      stepperHtml += '</div>';

      const payCls = order.payment_status === 'PAID' ? 'b-green' : order.payment_status === 'FAILED' ? 'b-red' : 'b-amber';
      const etaText = order.eta_seconds != null ? Math.round(order.eta_seconds) + 's (' + (order.eta_seconds / 60).toFixed(1) + ' min)' : '—';
      $('etaReadout').textContent = 'ETA: ' + etaText + (order.distance_remaining_km != null ? ' · ' + order.distance_remaining_km + ' km' : '');

      $('orderSummary').innerHTML =
        stepperHtml +
        '<div class="kv-grid">' +
          '<div><div class="kv-label">Order ID</div><div class="kv-val mono">' + esc(order.id) + '</div></div>' +
          '<div><div class="kv-label">Payment</div><div class="kv-val"><span class="badge ' + payCls + '">' + esc(order.payment_status) + '</span></div></div>' +
          '<div><div class="kv-label">Total</div><div class="kv-val">₹' + esc(order.total) + '</div></div>' +
          '<div><div class="kv-label">Rider</div><div class="kv-val mono">' + (order.rider_id ? shortId(order.rider_id) : 'Unassigned') + '</div></div>' +
          '<div><div class="kv-label">ETA</div><div class="kv-val">' + esc(etaText) + '</div></div>' +
          '<div><div class="kv-label">Distance</div><div class="kv-val">' + (order.distance_remaining_km != null ? esc(order.distance_remaining_km) + ' km' : '—') + '</div></div>' +
          (order.batch_id ? '<div><div class="kv-label">Batch</div><div class="kv-val mono">' + shortId(order.batch_id) + '</div></div>' : '') +
        '</div>';

      $('restSummary').innerHTML =
        '<div class="kv-grid">' +
          '<div><div class="kv-label">Order</div><div class="kv-val mono">' + shortId(order.id) + '</div></div>' +
          '<div><div class="kv-label">Status</div><div class="kv-val"><span class="badge b-blue">' + esc(order.status) + '</span></div></div>' +
          '<div><div class="kv-label">Payment</div><div class="kv-val"><span class="badge ' + payCls + '">' + esc(order.payment_status) + '</span></div></div>' +
          '<div><div class="kv-label">Assigned Rider</div><div class="kv-val mono">' + (order.rider_id ? shortId(order.rider_id) : 'Waiting') + '</div></div>' +
        '</div>';

      if (!$('inPayAmount').value || $('inPayAmount').dataset.orderId !== order.id) {
        $('inPayAmount').value = order.total;
        $('inPayAmount').dataset.orderId = order.id;
      }
      if (!$('inEventId').value || $('inEventId').dataset.orderId !== order.id) {
        $('inEventId').value = 'evt_' + shortId(order.id) + '_' + Math.random().toString(36).slice(2, 6);
        $('inEventId').dataset.orderId = order.id;
      }
      drawMap();
    }

    function upsertOrder(order) {
      if (!order || !order.id) return;
      const existing = state.orders.get(order.id) || {};
      const merged = { ...existing, ...order };
      state.orders.set(order.id, merged);
      if (!state.activeOrderId) state.activeOrderId = order.id;
      populateSelectors();
      renderRestaurantOrders();
      if (state.activeOrderId === order.id) renderOrderSummary();
    }

    function renderRestaurantOrders() {
      const rest = getSelectedRestaurant();
      const list = $('restOrderList');
      const badge = $('restOrderCountBadge');
      if (!rest) {
        badge.textContent = '0 orders';
        list.innerHTML = '<div class="empty">Seed actors or select a restaurant to stream its incoming orders.</div>';
        return;
      }
      const orders = Array.from(state.orders.values())
        .filter((o) => o.restaurant_id === rest.id)
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      badge.textContent = orders.length + (orders.length === 1 ? ' order' : ' orders');
      if (!orders.length) {
        list.innerHTML = '<div class="empty">No orders for ' + esc(rest.name) + ' yet.</div>';
        return;
      }

      list.innerHTML = orders.map((o) => {
        const payCls = o.payment_status === 'PAID' ? 'b-green' : o.payment_status === 'FAILED' ? 'b-red' : 'b-amber';
        const isTerminal = o.status === 'DELIVERED' || o.status === 'CANCELLED';
        const isActive = state.activeOrderId === o.id;
        return (
          '<div class="offer-item" style="background:' + (isActive ? '#fffbeb' : '#fafbfc') + ';border-color:' + (isActive ? '#f59e0b' : 'var(--border)') + ';">' +
            '<div class="row" style="justify-content:space-between;">' +
              '<span class="mono" style="font-weight:700;">#' + shortId(o.id) + ' · ₹' + esc(o.total) + '</span>' +
              '<span class="row" style="gap:4px;">' +
                '<span class="badge b-blue">' + esc(o.status) + '</span>' +
                '<span class="badge ' + payCls + '">' + esc(o.payment_status) + '</span>' +
              '</span>' +
            '</div>' +
            '<div class="helper">' +
              'Rider: <span class="mono">' + (o.rider_id ? shortId(o.rider_id) : 'Unassigned') + '</span>' +
            '</div>' +
            '<div class="row">' +
              '<button class="btn btn-sm" data-rest-act="focus" data-oid="' + esc(o.id) + '">Focus</button>' +
              (o.status === 'PLACED' ? '<button class="btn btn-amber btn-sm" data-rest-act="ACCEPTED" data-oid="' + esc(o.id) + '">Accept</button>' : '') +
              (o.status === 'ACCEPTED' ? '<button class="btn btn-green btn-sm" data-rest-act="READY" data-oid="' + esc(o.id) + '">Mark Ready</button>' : '') +
              (!isTerminal ? '<button class="btn btn-danger-outline btn-sm" data-rest-act="CANCELLED" data-oid="' + esc(o.id) + '">Cancel</button>' : '') +
            '</div>' +
          '</div>'
        );
      }).join('');

      list.querySelectorAll('button[data-rest-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.restAct;
          const oid = btn.dataset.oid;
          if (!oid) return;
          if (act === 'focus') {
            selectActiveOrder(oid);
            return;
          }
          await transitionOrder(act, 'restaurant', oid);
        });
      });
    }

    function disconnectRestaurantSse() {
      if (state.restSse) {
        state.restSse.close();
        state.restSse = null;
      }
      state.restSseId = null;
      $('restSseBadge').className = 'badge';
      $('restSseBadge').textContent = 'Stream Off';
    }

    function connectRestaurantSse() {
      const rest = getSelectedRestaurant();
      if (!rest) {
        disconnectRestaurantSse();
        renderRestaurantOrders();
        return;
      }
      if (state.restSse && state.restSseId === rest.id) return;
      disconnectRestaurantSse();
      state.restSseId = rest.id;

      const url = '/api/restaurants/' + encodeURIComponent(rest.id) + '/stream?token=' + encodeURIComponent(rest.token);
      const es = new EventSource(url);
      state.restSse = es;
      $('restSseBadge').className = 'badge b-amber';
      $('restSseBadge').textContent = 'Connecting...';

      es.onopen = () => {
        $('restSseBadge').className = 'badge b-green';
        $('restSseBadge').textContent = 'Live';
      };
      es.onerror = () => {
        $('restSseBadge').className = 'badge b-red';
        $('restSseBadge').textContent = 'Reconnecting...';
      };

      const restEvents = ['snapshot', 'order.created', 'payment.succeeded', 'payment.failed', 'order.status', 'rider.assigned', 'order.delivered', 'order.cancelled'];
      restEvents.forEach((evName) => {
        es.addEventListener(evName, (ev) => {
          let parsed = null;
          try { parsed = JSON.parse(ev.data); } catch { return; }
          const d = parsed?.data;
          if (!d) return;
          if (evName === 'snapshot' && Array.isArray(d.orders)) {
            d.orders.forEach((o) => upsertOrder(o));
            renderRestaurantOrders();
          } else if (d.order) {
            upsertOrder(d.order);
          }
        });
      });
    }

    function selectActiveOrder(orderId) {
      state.activeOrderId = orderId || null;
      $('selOrder').value = orderId || '';
      renderOrderSummary();
      renderRestaurantOrders();
      syncButtons();
      if (orderId) connectSse(orderId);
      else disconnectSse();
    }

    function disconnectSse() {
      if (state.sse) {
        state.sse.close();
        state.sse = null;
      }
      state.sseOrderId = null;
      $('sseStatusBadge').className = 'badge';
      $('sseStatusBadge').textContent = 'Disconnected';
    }

    function connectSse(orderId) {
      const cust = getSelectedCustomer();
      if (!cust || !orderId) return;
      if (state.sse && state.sseOrderId === orderId) return;
      disconnectSse();
      state.sseOrderId = orderId;
      $('sseLog').innerHTML = '';

      const url = '/api/orders/' + encodeURIComponent(orderId) + '/track?token=' + encodeURIComponent(cust.token);
      const es = new EventSource(url);
      state.sse = es;
      $('sseStatusBadge').className = 'badge b-amber';
      $('sseStatusBadge').textContent = 'Connecting...';

      es.onopen = () => {
        $('sseStatusBadge').className = 'badge b-green';
        $('sseStatusBadge').textContent = 'Live #' + shortId(orderId);
      };
      es.onerror = () => {
        $('sseStatusBadge').className = 'badge b-red';
        $('sseStatusBadge').textContent = 'Stream reconnecting...';
      };

      const events = ['snapshot', 'payment.succeeded', 'payment.failed', 'order.status', 'rider.assigned', 'rider.location', 'order.delivered', 'order.cancelled', 'offer.expired'];
      events.forEach((evName) => {
        es.addEventListener(evName, (ev) => {
          let parsed = null;
          try { parsed = JSON.parse(ev.data); } catch { parsed = { raw: ev.data }; }
          appendSseEvent(evName, parsed);

          const order = state.orders.get(orderId);
          if (parsed && parsed.data) {
            const d = parsed.data;
            if (evName === 'snapshot') {
              upsertOrder(d);
            } else if (evName === 'order.status' && order) {
              upsertOrder({ ...order, status: d.to || d.status || order.status });
            } else if ((evName === 'payment.succeeded' || evName === 'payment.failed') && order) {
              upsertOrder({ ...order, payment_status: d.payment_status || (evName === 'payment.succeeded' ? 'PAID' : 'FAILED') });
            } else if (evName === 'rider.assigned' && order) {
              upsertOrder({ ...order, rider_id: d.rider_id, eta_seconds: d.eta_seconds, distance_remaining_km: d.distance_remaining_km, batch_id: d.batch_id });
              refreshRidersMeta(true);
            } else if (evName === 'rider.location' && order) {
              upsertOrder({
                ...order,
                rider_location: d.location || { lat: d.lat, lng: d.lng },
                eta_seconds: d.eta_seconds ?? order.eta_seconds,
                distance_remaining_km: d.distance_remaining_km ?? order.distance_remaining_km,
              });
              const r = state.riders.find((x) => x.id === (d.rider_id || order.rider_id));
              if (r && (d.location || (d.lat != null && d.lng != null))) {
                r.last_location = d.location || { lat: d.lat, lng: d.lng };
              }
              drawMap();
            } else if (evName === 'order.delivered' && order) {
              upsertOrder({ ...order, status: 'DELIVERED', eta_seconds: 0, distance_remaining_km: 0 });
              stopAutoMove();
              refreshRidersMeta(true);
            } else if (evName === 'order.cancelled' && order) {
              upsertOrder({ ...order, status: 'CANCELLED' });
              stopAutoMove();
            }
          }
        });
      });
    }

    function drawMap() {
      const canvas = $('mapCanvas');
      const ctx = canvas.getContext('2d');
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      // Grid background
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      for (let x = 0; x < w; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
      for (let y = 0; y < h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

      const pts = [];
      const order = getActiveOrder();
      const rest = getSelectedRestaurant();
      if (order?.pickup_location) pts.push(order.pickup_location);
      else if (rest?.location) pts.push(rest.location);
      if (order?.dropoff_location) pts.push(order.dropoff_location);
      if (order?.rider_location) pts.push(order.rider_location);
      state.riders.forEach((r) => { if (r.last_location) pts.push(r.last_location); });
      state.restaurants.forEach((r) => { if (r.location) pts.push(r.location); });
      if (pts.length === 0) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '13px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Seed actors to plot restaurants, riders, and live delivery route', w / 2, h / 2);
        return;
      }

      let minLat = Math.min(...pts.map((p) => p.lat));
      let maxLat = Math.max(...pts.map((p) => p.lat));
      let minLng = Math.min(...pts.map((p) => p.lng));
      let maxLng = Math.max(...pts.map((p) => p.lng));
      const padLat = Math.max((maxLat - minLat) * 0.25, 0.004);
      const padLng = Math.max((maxLng - minLng) * 0.25, 0.004);
      minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;

      const toXY = (p) => ({
        x: 28 + ((p.lng - minLng) / (maxLng - minLng || 1)) * (w - 56),
        y: h - 28 - ((p.lat - minLat) / (maxLat - minLat || 1)) * (h - 56),
      });

      // Route line for active order
      if (order?.pickup_location && order?.dropoff_location) {
        const p1 = toXY(order.pickup_location);
        const p2 = toXY(order.dropoff_location);
        ctx.save();
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
        ctx.restore();
      }
      if (order?.rider_location && (order.status === 'READY' || order.status === 'PICKED_UP' || order.status === 'ACCEPTED')) {
        const target = order.status === 'PICKED_UP' ? order.dropoff_location : order.pickup_location;
        if (target) {
          const rp = toXY(order.rider_location);
          const tp = toXY(target);
          ctx.strokeStyle = '#e23744';
          ctx.lineWidth = 2.5;
          ctx.beginPath(); ctx.moveTo(rp.x, rp.y); ctx.lineTo(tp.x, tp.y); ctx.stroke();
        }
      }

      // Draw restaurants
      state.restaurants.forEach((r) => {
        if (!r.location) return;
        const { x, y } = toXY(r.location);
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = '#78350f';
        ctx.font = 'bold 10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(r.name.replace('Eval ', ''), x, y - 11);
      });

      // Draw dropoff
      if (order?.dropoff_location) {
        const { x, y } = toXY(order.dropoff_location);
        ctx.fillStyle = '#10b981';
        ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = '#065f46';
        ctx.font = 'bold 10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Dropoff', x, y + 19);
      }

      // Draw riders
      state.riders.forEach((r) => {
        const loc = (order?.rider_id === r.id && order?.rider_location) ? order.rider_location : r.last_location;
        if (!loc) return;
        const isAssigned = order?.rider_id === r.id;
        const { x, y } = toXY(loc);
        ctx.fillStyle = isAssigned ? '#e23744' : '#3b82f6';
        ctx.beginPath(); ctx.arc(x, y, isAssigned ? 9 : 6, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = isAssigned ? '#991b1b' : '#1e3a8a';
        ctx.font = 'bold 10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(r.label, x, y - (isAssigned ? 13 : 10));
      });
    }

    async function refreshStatusBar() {
      const r = await apiCall('GET', '/ready', { silentLog: true });
      if (!r.ok || !r.data) return;
      const d = r.data;
      $('pillStorage').className = 'pill ok';
      $('pillStorage').innerHTML = '<span class="dot"></span>mode: ' + esc(d.storage_mode);
      $('pillRiders').className = 'pill ' + (d.online_geo_riders > 0 ? 'ok' : 'warn');
      $('pillRiders').innerHTML = '<span class="dot"></span>online riders: ' + d.online_geo_riders;
      const surgeMult = d.surge?.surge_multiplier ?? 1;
      $('pillSurge').className = 'pill ' + (surgeMult > 1 ? 'warn' : 'ok');
      $('pillSurge').innerHTML = '<span class="dot"></span>surge: ' + surgeMult + 'x';
      $('pillInv').className = 'pill ' + (d.invariants_ok ? 'ok' : 'bad');
      $('pillInv').innerHTML = '<span class="dot"></span>invariants: ' + (d.invariants_ok ? 'OK' : 'BROKEN');
      return d;
    }

    async function refreshRidersMeta(silent = true) {
      if (!state.riders.length) return;
      await Promise.all(state.riders.map(async (rider) => {
        const res = await apiCall('GET', '/api/riders/' + rider.id, { token: rider.token, role: 'rider', silentLog: silent });
        if (res.ok && res.data) {
          rider.online = res.data.online;
          rider.active_load = res.data.active_load;
          rider.capacity = res.data.capacity;
          if (res.data.last_location) rider.last_location = res.data.last_location;
        }
      }));
      const prev = $('selRider').value;
      $('selRider').innerHTML = state.riders.map((r) =>
        '<option value="' + esc(r.id) + '">' + esc(r.label) + ' · load ' + (r.active_load ?? 0) + '/' + r.capacity + (r.online === false ? ' [OFFLINE]' : '') + '</option>'
      ).join('');
      if (state.riders.some((r) => r.id === prev)) $('selRider').value = prev;
      drawMap();
    }

    async function seedActors() {
      const res = await apiCall('POST', '/api/eval/actors', {
        role: 'eval',
        body: { riders: 3, restaurants: 2, customers: 2, near: CENTER, rider_capacity: 2 },
      });
      if (!res.ok) {
        toast('Failed to seed actors: ' + (res.data?.error?.message || res.status), 'err');
        return false;
      }

      const restRes = await apiCall('GET', '/api/restaurants', { silentLog: true });
      const restMap = new Map((restRes.data?.restaurants || []).map((x) => [x.id, x]));

      state.customers = res.data.customers.map((c, i) => ({ ...c, label: 'Customer ' + (i + 1) }));
      state.restaurants = res.data.restaurants.map((r, i) => {
        const meta = restMap.get(r.id);
        return { ...r, name: meta?.name || ('Restaurant ' + (i + 1)), location: meta?.location || CENTER };
      });
      state.riders = res.data.riders.map((r, i) => ({ ...r, label: 'Rider ' + (i + 1), active_load: 0, online: true, last_location: null }));

      if (DEMO_CONFIG.evalHooksEnabled && !state.adminToken) {
        const adm = await apiCall('POST', '/api/eval/admin-token', { role: 'eval', silentLog: true });
        if (adm.ok) state.adminToken = adm.data.token;
      }

      $('inIdempKey').value = randId('ord');
      populateSelectors();
      await refreshRidersMeta(true);
      syncRiderInputsFromSelected();
      await refreshStatusBar();
      connectRestaurantSse();
      renderRestaurantOrders();
      startOfferPolling();
      toast('Seeded 3 riders, 2 restaurants, and 2 customers — ready to test!', 'ok');
      return true;
    }

    async function createOrder(useLastPayload = false) {
      const cust = getSelectedCustomer();
      const rest = getSelectedRestaurant();
      if (!cust || !rest) return null;

      let key = $('inIdempKey').value.trim();
      if (!key) {
        key = randId('ord');
        $('inIdempKey').value = key;
      }

      const body = useLastPayload && state.lastCreatePayload
        ? state.lastCreatePayload.body
        : {
            restaurant_id: rest.id,
            items: [{
              name: $('inItemName').value.trim() || 'Butter Chicken Bowl',
              quantity: Math.max(1, Number($('inItemQty').value) || 1),
              price: Math.max(1, Number($('inItemPrice').value) || 299),
            }],
            dropoff: {
              lat: Number($('inDropLat').value) || 12.9765,
              lng: Number($('inDropLng').value) || 77.5995,
            },
            apply_surge: $('chkApplySurge').checked,
          };

      const usedKey = useLastPayload && state.lastCreatePayload ? state.lastCreatePayload.key : key;
      if (!useLastPayload) {
        state.lastCreatePayload = { key: usedKey, body };
      }

      const res = await apiCall('POST', '/api/orders', {
        token: cust.token,
        role: 'customer',
        headers: { 'Idempotency-Key': usedKey },
        body,
      });

      if (!res.ok) {
        toast('Order failed (' + res.status + '): ' + (res.data?.error?.code || '') + ' ' + (res.data?.error?.message || ''), 'err');
        return null;
      }

      upsertOrder(res.data);
      selectActiveOrder(res.data.id);
      if (res.replayed) {
        toast('Idempotent replay confirmed (200 X-Idempotency-Replayed: true)', 'info');
      } else {
        toast('Order #' + shortId(res.data.id) + ' created (total ₹' + res.data.total + ')', 'ok');
        $('inIdempKey').value = randId('ord');
      }
      refreshStatusBar();
      return res.data;
    }

    async function sendWebhook({ type, eventId, amount, mode }) {
      const order = getActiveOrder();
      if (!order) return;
      const eid = eventId || $('inEventId').value.trim() || ('evt_' + shortId(order.id));
      const amt = amount !== undefined ? amount : Number($('inPayAmount').value || order.total);
      const rawBody = JSON.stringify({
        id: eid,
        type,
        data: { order_id: order.id, amount: amt },
      });

      let sigHeader = '';
      if (mode === 'bad_sig') {
        sigHeader = 't=' + Math.floor(Date.now() / 1000) + ',v1=' + '0'.repeat(64);
      } else {
        const ts = mode === 'expired' ? Math.floor(Date.now() / 1000) - 600 : undefined;
        const signRes = await apiCall('POST', '/api/eval/sign-webhook', {
          role: 'eval',
          body: { raw_body: rawBody, ...(ts ? { timestamp: ts } : {}) },
          silentLog: true,
        });
        if (!signRes.ok) {
          toast('Could not sign webhook: ' + (signRes.data?.error?.message || signRes.status), 'err');
          return;
        }
        sigHeader = signRes.data.signature;
      }

      if (mode === 'valid') {
        state.lastEventPayload = { eventId: eid, amount: amt, type };
      }

      const res = await apiCall('POST', '/api/payments/webhook', {
        role: 'webhook',
        headers: { 'X-Signature': sigHeader, 'Content-Type': 'application/json' },
        rawBody,
      });

      $('paySummary').innerHTML =
        '<div class="kv-grid">' +
          '<div><div class="kv-label">HTTP Status</div><div class="kv-val">' + res.status + '</div></div>' +
          '<div><div class="kv-label">Result</div><div class="kv-val">' + esc(res.ok ? (res.data.duplicate ? 'DUPLICATE (idempotent)' : res.data.payment_status) : (res.data?.error?.code || 'ERROR')) + '</div></div>' +
          '<div><div class="kv-label">Event ID</div><div class="kv-val mono">' + esc(eid) + '</div></div>' +
        '</div>';

      if (res.ok) {
        toast('Webhook ' + (res.data.duplicate ? 'deduplicated (duplicate: true)' : 'processed → ' + res.data.payment_status), res.data.duplicate ? 'info' : 'ok');
        await refreshActiveOrder(true);
      } else {
        toast('Webhook rejected (' + res.status + '): ' + (res.data?.error?.code || ''), 'err');
      }
      syncButtons();
    }

    async function transitionOrder(status, role, targetOrderId) {
      const order = targetOrderId ? state.orders.get(targetOrderId) : getActiveOrder();
      if (!order) return;
      let token = null;
      if (role === 'customer') token = getSelectedCustomer()?.token;
      else if (role === 'restaurant') token = getSelectedRestaurant()?.token;
      else if (role === 'rider') {
        const assigned = state.riders.find((r) => r.id === order.rider_id);
        token = (assigned || getSelectedRider())?.token;
      }
      if (!token) {
        toast('No matching ' + role + ' token selected', 'err');
        return;
      }

      const res = await apiCall('POST', '/api/orders/' + order.id + '/status', {
        token,
        role,
        body: { status },
      });
      if (!res.ok) {
        toast('Transition blocked (' + res.status + '): ' + (res.data?.error?.code || '') + ' — ' + (res.data?.error?.message || ''), 'err');
        return null;
      }
      upsertOrder(res.data);
      toast('Order #' + shortId(order.id) + ' → ' + res.data.status, 'ok');
      if (status === 'READY') {
        setTimeout(() => pollAllOffers(true), 250);
        setTimeout(() => pollAllOffers(true), 900);
      }
      refreshStatusBar();
      refreshRidersMeta(true);
      return res.data;
    }

    async function refreshActiveOrder(silent = false) {
      const order = getActiveOrder();
      const cust = getSelectedCustomer();
      if (!order || !cust) return;
      const res = await apiCall('GET', '/api/orders/' + order.id, { token: cust.token, role: 'customer', silentLog: silent });
      if (res.ok) upsertOrder(res.data);
    }

    async function pollAllOffers(silent = true) {
      if (!state.riders.length) return;
      const collected = [];
      await Promise.all(state.riders.map(async (r) => {
        const res = await apiCall('GET', '/api/riders/' + r.id + '/offers', { token: r.token, role: 'rider', silentLog: silent });
        if (res.ok && Array.isArray(res.data?.offers)) {
          res.data.offers.forEach((off) => collected.push({ ...off, rider: r }));
        }
      }));
      state.offers = collected;
      renderOffers();
    }

    function renderOffers() {
      const list = $('offerList');
      $('offerCountBadge').textContent = state.offers.length + ' pending';
      if (!state.offers.length) {
        list.innerHTML = '<div class="empty">No pending offers right now. Mark an order <strong>READY</strong> to trigger async dispatch.</div>';
        return;
      }
      list.innerHTML = state.offers.map((off) =>
        '<div class="offer-item">' +
          '<div class="row" style="justify-content:space-between;">' +
            '<strong>' + esc(off.rider.label) + ' ← Order #' + shortId(off.order_id) + '</strong>' +
            '<span class="badge b-blue">' + esc(off.distance_km) + ' km · TTL ' + esc(off.ttl_seconds) + 's</span>' +
          '</div>' +
          '<div class="helper mono">offer ' + shortId(off.offer_id) + (off.is_batched ? ' · BATCHED' : '') + '</div>' +
          '<div class="row">' +
            '<button class="btn btn-green btn-sm" data-act="accept" data-rid="' + esc(off.rider.id) + '" data-oid="' + esc(off.offer_id) + '">Accept</button>' +
            '<button class="btn btn-danger-outline btn-sm" data-act="reject" data-rid="' + esc(off.rider.id) + '" data-oid="' + esc(off.offer_id) + '">Reject (re-dispatch)</button>' +
            '<button class="btn btn-sm" data-act="race" data-oid="' + esc(off.offer_id) + '" title="Fire concurrent accept requests to verify atomic lock">Race Test (3x)</button>' +
          '</div>' +
        '</div>'
      ).join('');

      list.querySelectorAll('button[data-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.act;
          const offerId = btn.dataset.oid;
          if (act === 'race') {
            const target = state.offers.find((o) => o.offer_id === offerId);
            if (!target) return;
            const results = await Promise.all([1, 2, 3].map(() =>
              apiCall('POST', '/api/riders/' + target.rider.id + '/offers/' + offerId + '/accept', { token: target.rider.token, role: 'rider-race' })
            ));
            const wins = results.filter((x) => x.ok).length;
            const conflicts = results.filter((x) => x.status === 409).length;
            toast('Race result: ' + wins + ' winner (200), ' + conflicts + ' safe conflicts (409)', wins === 1 ? 'ok' : 'err');
            await Promise.all([refreshActiveOrder(true), refreshRidersMeta(true), pollAllOffers(true), refreshStatusBar()]);
            return;
          }
          const rider = state.riders.find((r) => r.id === btn.dataset.rid);
          if (!rider) return;
          const res = await apiCall('POST', '/api/riders/' + rider.id + '/offers/' + offerId + '/' + act, { token: rider.token, role: 'rider' });
          if (res.ok) {
            toast(rider.label + ' ' + act + 'ed offer #' + shortId(offerId), 'ok');
            $('selRider').value = rider.id;
            await Promise.all([refreshActiveOrder(true), refreshRidersMeta(true), pollAllOffers(true), refreshStatusBar()]);
          } else {
            toast('Offer ' + act + ' failed (' + res.status + '): ' + (res.data?.error?.code || ''), 'err');
            pollAllOffers(true);
          }
        });
      });
    }

    function startOfferPolling() {
      clearInterval(state.pollTimer);
      state.pollTimer = setInterval(() => {
        if ($('chkAutoPoll').checked && state.riders.length > 0) {
          pollAllOffers(true);
        }
      }, 1500);
    }

    async function sendRiderPing(lat, lng, speed) {
      const rider = getSelectedRider();
      if (!rider) return;
      const body = {
        lat: lat !== undefined ? lat : Number($('inRiderLat').value),
        lng: lng !== undefined ? lng : Number($('inRiderLng').value),
        speed_kmh: speed !== undefined ? speed : (Number($('inRiderSpeed').value) || 28),
      };
      const res = await apiCall('POST', '/api/riders/' + rider.id + '/location', { token: rider.token, role: 'rider', body });
      if (res.ok) {
        rider.last_location = { lat: body.lat, lng: body.lng };
        rider.online = true;
        $('inRiderLat').value = body.lat.toFixed(5);
        $('inRiderLng').value = body.lng.toFixed(5);
        drawMap();
      }
    }

    function stopAutoMove() {
      if (state.moveTimer) {
        clearInterval(state.moveTimer);
        state.moveTimer = null;
        $('btnAutoMove').textContent = 'Start Auto-Move';
        $('btnAutoMove').classList.remove('btn-amber');
      }
    }

    function toggleAutoMove() {
      if (state.moveTimer) { stopAutoMove(); return; }
      const rider = getSelectedRider();
      if (!rider) return;
      $('btnAutoMove').textContent = 'Stop Auto-Move';
      $('btnAutoMove').classList.add('btn-amber');
      state.moveTimer = setInterval(async () => {
        const order = getActiveOrder();
        const r = (order?.rider_id && state.riders.find((x) => x.id === order.rider_id)) || getSelectedRider();
        if (!r) { stopAutoMove(); return; }
        $('selRider').value = r.id;
        const cur = r.last_location || { lat: Number($('inRiderLat').value), lng: Number($('inRiderLng').value) };
        const target = (order?.status === 'PICKED_UP' && order?.dropoff_location)
          ? order.dropoff_location
          : (order?.pickup_location || { lat: cur.lat + 0.002, lng: cur.lng + 0.002 });
        const dLat = target.lat - cur.lat;
        const dLng = target.lng - cur.lng;
        const dist = Math.hypot(dLat, dLng);
        const step = 0.0012;
        const nextLat = dist <= step ? target.lat : cur.lat + (dLat / dist) * step;
        const nextLng = dist <= step ? target.lng : cur.lng + (dLng / dist) * step;
        await sendRiderPing(nextLat, nextLng, 28);
      }, 2200);
    }

    async function askSupport() {
      const cust = getSelectedCustomer();
      const order = getActiveOrder();
      const question = $('inSupportQ').value.trim();
      if (!cust || !question) return;
      $('supportOutput').innerHTML = '<div class="helper">Running grounded tool calls...</div>';
      const res = await apiCall('POST', '/api/support/ask', {
        token: cust.token,
        role: 'customer',
        body: { ...(order ? { order_id: order.id } : {}), question },
      });
      if (!res.ok) {
        $('supportOutput').innerHTML = '<div class="empty">Error ' + res.status + ': ' + esc(res.data?.error?.message || 'failed') + '</div>';
        return;
      }
      const d = res.data;
      const cls = d.delay_classification?.category || d.delay_classification?.reason || d.delay_reason || '';
      $('supportOutput').innerHTML =
        '<div class="answer-box">' +
          (cls ? '<div style="margin-bottom:6px;"><span class="badge b-purple">' + esc(cls) + '</span></div>' : '') +
          '<div>' + esc(d.answer || JSON.stringify(d)) + '</div>' +
        '</div>' +
        '<details style="margin-top:8px;"><summary>Inspect tool calls & grounding payload</summary><pre>' + esc(JSON.stringify(d, null, 2)) + '</pre></details>';
    }

    async function refreshOps() {
      const ready = await refreshStatusBar();
      let metrics = null;
      let delays = null;
      if (state.adminToken) {
        const [mRes, dRes] = await Promise.all([
          apiCall('GET', '/api/ops/metrics', { token: state.adminToken, role: 'admin', silentLog: true }),
          apiCall('GET', '/api/ops/delays', { token: state.adminToken, role: 'admin', silentLog: true }),
        ]);
        if (mRes.ok) metrics = mRes.data;
        if (dRes.ok) delays = dRes.data;
      }
      const stats = metrics?.stats || ready?.stats || {};
      const surge = metrics?.surge || ready?.surge || {};
      $('opsMetricsGrid').innerHTML =
        '<div class="metric-box"><div class="metric-num">' + (stats.total_orders ?? '—') + '</div><div class="metric-lbl">Total Orders</div></div>' +
        '<div class="metric-box"><div class="metric-num" style="color:' + (stats.double_assigned_orders ? '#dc2626' : '#059669') + '">' + (stats.double_assigned_orders ?? 0) + '</div><div class="metric-lbl">Double Assigned</div></div>' +
        '<div class="metric-box"><div class="metric-num" style="color:' + (stats.capacity_overflow_riders ? '#dc2626' : '#059669') + '">' + (stats.capacity_overflow_riders ?? 0) + '</div><div class="metric-lbl">Cap Overflows</div></div>' +
        '<div class="metric-box"><div class="metric-num">' + (ready?.queue_depth ?? 0) + '</div><div class="metric-lbl">Queue Depth</div></div>' +
        '<div class="metric-box"><div class="metric-num">' + (surge.surge_multiplier ?? 1) + 'x</div><div class="metric-lbl">Surge</div></div>';
      $('opsJson').textContent = JSON.stringify({ surge, delays: delays || '(admin token required)' }, null, 2);
    }

    async function runQuickFlow() {
      if (!state.customers.length || !state.restaurants.length || !state.riders.length) {
        const ok = await seedActors();
        if (!ok) return;
      }
      const order = await createOrder(false);
      if (!order) return;
      await sendWebhook({ type: 'payment.succeeded', eventId: 'evt_quick_' + shortId(order.id), amount: order.total, mode: 'valid' });
      await transitionOrder('ACCEPTED', 'restaurant');
      await transitionOrder('READY', 'restaurant');
      toast('Quick flow done! Check the Rider panel for the live dispatch offer.', 'ok');
    }

    // Event bindings
    $('btnSeed').onclick = seedActors;
    $('btnQuickFlow').onclick = runQuickFlow;
    $('btnRefreshAll').onclick = () => { refreshStatusBar(); refreshRidersMeta(true); refreshActiveOrder(true); pollAllOffers(true); refreshOps(); };
    $('btnNewIdempKey').onclick = () => { $('inIdempKey').value = randId('ord'); };
    $('btnNewEventId').onclick = () => { $('inEventId').value = randId('evt'); };
    $('btnCreateOrder').onclick = () => createOrder(false);
    $('btnReplayOrder').onclick = () => createOrder(true);
    $('btnOrderRefresh').onclick = () => refreshActiveOrder(false);
    $('btnCancelAsCustomer').onclick = () => transitionOrder('CANCELLED', 'customer');

    $('btnPayValid').onclick = () => sendWebhook({ type: 'payment.succeeded', mode: 'valid' });
    $('btnPayDup').onclick = () => state.lastEventPayload && sendWebhook({ ...state.lastEventPayload, mode: 'valid' });
    $('btnPayFail').onclick = () => sendWebhook({ type: 'payment.failed', eventId: randId('evt_fail'), mode: 'valid' });
    $('btnPayBadSig').onclick = () => sendWebhook({ type: 'payment.succeeded', eventId: randId('evt_bad'), mode: 'bad_sig' });
    $('btnPayExpired').onclick = () => sendWebhook({ type: 'payment.succeeded', eventId: randId('evt_exp'), mode: 'expired' });
    $('btnPayWrongAmt').onclick = () => {
      const order = getActiveOrder();
      if (order) sendWebhook({ type: 'payment.succeeded', eventId: randId('evt_amt'), amount: Number(order.total) + 99, mode: 'valid' });
    };

    $('btnRestAccept').onclick = () => transitionOrder('ACCEPTED', 'restaurant');
    $('btnRestReady').onclick = () => transitionOrder('READY', 'restaurant');
    $('btnRestCancel').onclick = () => transitionOrder('CANCELLED', 'restaurant');
    $('btnRestListOrders').onclick = async () => {
      const rest = getSelectedRestaurant();
      if (!rest) return;
      const res = await apiCall('GET', '/api/orders', { token: rest.token, role: 'restaurant' });
      if (res.ok && Array.isArray(res.data?.orders)) {
        res.data.orders.forEach((o) => upsertOrder(o));
        toast('Loaded ' + res.data.orders.length + ' restaurant order(s)', 'info');
      }
    };

    $('btnPollOffers').onclick = () => pollAllOffers(false);
    $('btnSendPing').onclick = () => sendRiderPing();
    $('btnAutoMove').onclick = toggleAutoMove;
    $('btnRiderPickup').onclick = () => transitionOrder('PICKED_UP', 'rider');
    $('btnRiderDeliver').onclick = () => transitionOrder('DELIVERED', 'rider');

    $('selCustomer').onchange = () => { syncButtons(); if (state.activeOrderId) { disconnectSse(); connectSse(state.activeOrderId); } };
    $('selRestaurant').onchange = () => { syncButtons(); connectRestaurantSse(); renderRestaurantOrders(); drawMap(); };
    $('selRider').onchange = () => { syncRiderInputsFromSelected(); syncButtons(); drawMap(); };
    $('selOrder').onchange = () => selectActiveOrder($('selOrder').value);

    $('btnAskSupport').onclick = askSupport;
    document.querySelectorAll('button[data-q]').forEach((b) => {
      b.onclick = () => { $('inSupportQ').value = b.dataset.q; askSupport(); };
    });
    $('btnRefreshOps').onclick = refreshOps;
    $('btnClearLog').onclick = () => {
      state.apiLogCount = 0;
      $('logCount').textContent = '0';
      $('apiLog').innerHTML = '<div class="empty">Log cleared.</div>';
    };
    $('btnClearSse').onclick = () => { $('sseLog').innerHTML = '<div class="empty">Waiting for live SSE events...</div>'; };

    // Init
    $('inIdempKey').value = randId('ord');
    refreshStatusBar();
    drawMap();
    setInterval(refreshStatusBar, 5000);
  </script>
</body>
</html>`;
}
