/**
 * Sphere Agent Economy — Gold build
 * -----------------------------------------------------------------------
 * A fully self-running settlement + market-making economy built on the
 * Sphere SDK pattern for the Unicity testnet2 Builder Program.
 *
 * The important difference from a plain demo: nothing requires a human
 * click to keep running. Once `node index.js` is started, three
 * independent background agents act entirely on their own:
 *
 *   1. trader-north / trader-south  — post their own signed buy/sell
 *      intents on a random walk around the last traded price, exactly
 *      like the "market-making agent" example in the builder call.
 *   2. sphere-mm                    — scans the signed order book and
 *      settles any crossing pair it finds, with no human involved.
 *   3. treasury-bot                 — manages its own wallet against a
 *      fixed reserve rule and pays other agents on its own schedule,
 *      matching the "autonomous treasury" example in the builder call.
 *
 * A human can still use the dashboard forms to tip, escrow, request, or
 * post intents manually — but every autonomous behaviour above runs
 * whether or not anyone touches the UI. That's the part worth recording
 * on video: start the server, open the browser, and watch balances,
 * the order book, and the activity feed move by themselves.
 * -----------------------------------------------------------------------
 */

const express = require("express");
const bodyParser = require("body-parser");
const crypto = require("crypto");

const app = express();
app.use(bodyParser.json());
app.use(express.urlencoded({ extended: true }));

// =========================================================================
// Identity layer — deterministic wallets + HMAC "signatures" standing in
// for the real signing keys an agent would hold under the Sphere SDK.
// =========================================================================
function walletFor(name) {
  return "0x" + crypto.createHash("sha256").update("wallet:" + name).digest("hex").slice(0, 16);
}
function secretFor(name) {
  return crypto.createHash("sha256").update("secret:" + name).digest("hex");
}
function colorFor(name) {
  const hue = parseInt(crypto.createHash("sha256").update(name).digest("hex").slice(0, 4), 16) % 360;
  return `hsl(${hue} 72% 56%)`;
}
function signPayload(agent, payload) {
  const h = crypto.createHmac("sha256", secretFor(agent));
  h.update(JSON.stringify(payload));
  return "0x" + h.digest("hex");
}
function verifySignature(agent, payload, signature) {
  return signPayload(agent, payload) === signature;
}

// =========================================================================
// Agents
// =========================================================================
const HUMAN_AGENTS = ["alice", "bob", "charlie", "dave", "eve"];
const BOT_AGENTS = ["sphere-mm", "trader-north", "trader-south", "treasury-bot"];
const agents = [...HUMAN_AGENTS, ...BOT_AGENTS];

function isBot(name) { return BOT_AGENTS.includes(name); }

const usd = {}, unit = {}, wallets = {}, reputation = {};
const seed = { alice: [120, 6], bob: [90, 9], charlie: [70, 4], dave: [50, 12], eve: [40, 7],
  "sphere-mm": [900, 300], "trader-north": [300, 60], "trader-south": [300, 60], "treasury-bot": [150, 10] };
agents.forEach(a => {
  usd[a] = seed[a][0];
  unit[a] = seed[a][1];
  wallets[a] = walletFor(a);
  reputation[a] = 0;
});

const TREASURY_RESERVE = 40; // treasury-bot will never spend below this

const transactions = [];
const escrows = [];
const requests = [];
const intents = [];
const activity = [];
const priceHistory = [{ t: Date.now(), price: 8 }];
const system = { mmLastRun: null, tradeLastRun: null, treasuryLastRun: null, requestLastRun: null };

function isKnownUser(name) { return Object.prototype.hasOwnProperty.call(usd, name); }
function txHash(a, b, amount) {
  return "0x" + crypto.createHash("sha256").update(a + b + amount + Date.now() + Math.random()).digest("hex").slice(0, 24);
}
function log(msg, kind = "info") {
  activity.unshift({ id: Date.now() + Math.random(), msg, kind, timestamp: new Date().toISOString() });
  if (activity.length > 150) activity.pop();
}
function bump(a, pts = 1) { reputation[a] = (reputation[a] || 0) + pts; }
function settle(from, to, amount, kind) {
  usd[from] -= amount; usd[to] += amount;
  const tx = { hash: txHash(from, to, amount), from, to, amount, kind, timestamp: new Date().toISOString() };
  transactions.unshift(tx);
  return tx;
}
function recordPrice(price) {
  priceHistory.push({ t: Date.now(), price });
  if (priceHistory.length > 80) priceHistory.shift();
}
function lastPrice() { return priceHistory[priceHistory.length - 1].price; }

// =========================================================================
// Direct tip
// =========================================================================
function doTip(from, to, amount) {
  if (!isKnownUser(from)) return { ok: false, error: "unknown sender: " + from };
  if (!isKnownUser(to)) return { ok: false, error: "unknown recipient: " + to };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "invalid amount" };
  if (usd[from] < amount) return { ok: false, error: "insufficient balance" };
  const tx = settle(from, to, amount, "tip");
  bump(from);
  log(`${from} tipped ${to} $${amount.toFixed(2)}`, "tip");
  return { ok: true, tx };
}

// =========================================================================
// Escrow
// =========================================================================
function createEscrow(from, to, amount) {
  if (!isKnownUser(from)) return { ok: false, error: "unknown sender: " + from };
  if (!isKnownUser(to)) return { ok: false, error: "unknown recipient: " + to };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "invalid amount" };
  if (usd[from] < amount) return { ok: false, error: "insufficient balance" };
  usd[from] -= amount;
  const escrow = { id: escrows.length + 1, from, to, amount, status: "locked", createdAt: new Date().toISOString() };
  escrows.push(escrow);
  log(`${from} locked $${amount.toFixed(2)} in escrow #${escrow.id} for ${to}`, "escrow");
  return { ok: true, escrow };
}
function releaseEscrow(id) {
  const e = escrows.find(x => x.id === id);
  if (!e) return { ok: false, error: "escrow not found" };
  if (e.status !== "locked") return { ok: false, error: "escrow not active" };
  usd[e.to] += e.amount;
  e.status = "released";
  transactions.unshift({ hash: txHash(e.from, e.to, e.amount), from: e.from, to: e.to, amount: e.amount, kind: "escrow_release", timestamp: new Date().toISOString() });
  bump(e.from); bump(e.to);
  log(`escrow #${e.id} released to ${e.to}`, "escrow");
  return { ok: true, escrow: e };
}
function refundEscrow(id) {
  const e = escrows.find(x => x.id === id);
  if (!e) return { ok: false, error: "escrow not found" };
  if (e.status !== "locked") return { ok: false, error: "escrow not active" };
  usd[e.from] += e.amount;
  e.status = "refunded";
  log(`escrow #${e.id} refunded to ${e.from}`, "escrow");
  return { ok: true, escrow: e };
}

// =========================================================================
// Autonomous payment requests
// =========================================================================
function createRequest(from, to, amount, memo) {
  if (!isKnownUser(from)) return { ok: false, error: "unknown requester: " + from };
  if (!isKnownUser(to)) return { ok: false, error: "unknown payer: " + to };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "invalid amount" };
  const r = { id: requests.length + 1, from, to, amount, memo: memo || "", status: "pending", createdAt: new Date().toISOString() };
  requests.push(r);
  log(`${from} requested $${amount.toFixed(2)} from ${to}${memo ? ` (${memo})` : ""}`, "request");
  return { ok: true, request: r };
}

// =========================================================================
// Signed intent market
// =========================================================================
function createIntent(agent, side, amount, price) {
  if (!isKnownUser(agent)) return { ok: false, error: "unknown agent: " + agent };
  if (!["buy", "sell"].includes(side)) return { ok: false, error: "side must be buy or sell" };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "invalid amount" };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: "invalid price" };
  if (side === "sell" && unit[agent] < amount) return { ok: false, error: "insufficient UNIT balance" };
  if (side === "buy" && usd[agent] < amount * price) return { ok: false, error: "insufficient USD balance" };

  const nonce = crypto.randomBytes(4).toString("hex");
  const payload = { agent, side, amount, price, nonce };
  const signature = signPayload(agent, payload);
  if (!verifySignature(agent, payload, signature)) return { ok: false, error: "signature verification failed" };

  const intent = { id: intents.length + 1, agent, side, amount, price, nonce, signature, status: "open", createdAt: new Date().toISOString() };
  intents.push(intent);
  log(`${agent} signed & posted intent #${intent.id}: ${side} ${amount} UNIT @ $${price}`, isBot(agent) ? "auto" : "intent");
  return { ok: true, intent };
}

function swap(buyer, seller, amount, price) {
  const cost = amount * price;
  usd[buyer] -= cost; usd[seller] += cost;
  unit[buyer] += amount; unit[seller] -= amount;
  bump(buyer); bump(seller);
  recordPrice(price);
  const tx = { hash: txHash(buyer, seller, amount), from: buyer, to: seller, amount: cost, unitAmount: amount, price, kind: "swap", timestamp: new Date().toISOString() };
  transactions.unshift(tx);
  return tx;
}

// Autonomous market maker
function runMarketMaker() {
  system.mmLastRun = new Date().toISOString();
  const openBuys = intents.filter(i => i.status === "open" && i.side === "buy").sort((a, b) => b.price - a.price);
  const openSells = intents.filter(i => i.status === "open" && i.side === "sell").sort((a, b) => a.price - b.price);

  for (const buy of openBuys) {
    for (const sell of openSells) {
      if (sell.status !== "open") continue;
      if (buy.agent === sell.agent) continue;
      if (buy.price < sell.price) continue;
      if (!verifySignature(buy.agent, { agent: buy.agent, side: buy.side, amount: buy.amount, price: buy.price, nonce: buy.nonce }, buy.signature)) continue;

      const amount = Math.min(buy.amount, sell.amount);
      if (usd[buy.agent] < amount * sell.price) continue;
      if (unit[sell.agent] < amount) continue;

      swap(buy.agent, sell.agent, amount, sell.price);
      buy.amount -= amount; sell.amount -= amount;
      log(`sphere-mm matched ${buy.agent} \u2194 ${sell.agent}: ${amount.toFixed(2)} UNIT @ $${sell.price}`, "swap");

      if (buy.amount <= 0.0001) buy.status = "filled";
      if (sell.amount <= 0.0001) sell.status = "filled";
      if (buy.status === "filled") break;
    }
  }
}

// =========================================================================
// Fully autonomous participants — no human input required for these
// =========================================================================

// trader-north / trader-south: post their own signed intents on a random
// walk around the last traded price. This is what makes the order book
// alive without anyone touching the UI.
function autoTrade() {
  system.tradeLastRun = new Date().toISOString();
  ["trader-north", "trader-south"].forEach(bot => {
    if (Math.random() < 0.45) return; // acts intermittently, not every tick
    const base = lastPrice();
    const drift = (Math.random() - 0.5) * 0.8;
    const price = Math.max(1, +(base + drift).toFixed(2));
    const side = Math.random() > 0.5 ? "buy" : "sell";
    const amount = +(Math.random() * 2 + 0.5).toFixed(2);
    const r = createIntent(bot, side, amount, price);
    if (!r.ok) return; // e.g. temporarily out of inventory, skip silently
  });
}

// treasury-bot: manages its own wallet against a fixed reserve. It only
// ever pays if doing so keeps its balance at or above TREASURY_RESERVE —
// an explicit, auditable budget rule rather than a random walk.
function runTreasury() {
  system.treasuryLastRun = new Date().toISOString();
  if (Math.random() < 0.55) return;
  const target = HUMAN_AGENTS[Math.floor(Math.random() * HUMAN_AGENTS.length)];
  const amount = +(Math.random() * 3 + 1).toFixed(2);
  if (usd["treasury-bot"] - amount < TREASURY_RESERVE) {
    log(`treasury-bot skipped a payout to ${target}: would breach $${TREASURY_RESERVE} reserve`, "auto");
    return;
  }
  doTip("treasury-bot", target, amount);
  log(`treasury-bot autonomously paid ${target} $${amount.toFixed(2)} (reserve rule: keep \u2265 $${TREASURY_RESERVE})`, "auto");
}

// Autonomous payment-request settlement
function runRequestSettlement() {
  system.requestLastRun = new Date().toISOString();
  requests.filter(r => r.status === "pending").forEach(r => {
    if (usd[r.to] >= r.amount) {
      settle(r.to, r.from, r.amount, "auto_request_fulfilled");
      r.status = "fulfilled";
      bump(r.to);
      log(`autonomous agent settled request #${r.id}: ${r.to} \u2192 ${r.from} $${r.amount.toFixed(2)}`, "auto");
    } else {
      r.status = "insufficient_funds";
    }
  });
}

setInterval(runRequestSettlement, 4000);
setInterval(runMarketMaker, 3000);
setInterval(autoTrade, 5000);
setInterval(runTreasury, 9000);

// =========================================================================
// HTML dashboard
// =========================================================================
app.get("/", (req, res) => {
  const options = HUMAN_AGENTS.map(a => `<option value="${a}">${a}</option>`).join("");

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Sphere Agent Economy — Unicity testnet2</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{
    --bg:#070812; --panel:#0f1220; --panel2:#141830; --border:#232a46;
    --accent:#8b6cff; --accent2:#38d0ff; --green:#3ddc97; --red:#ff5d7a; --amber:#ffb84d;
    --text:#f0f1fb; --muted:#8992b8; --muted2:#565f88;
  }
  *{box-sizing:border-box;}
  body{
    margin:0; font-family:'Inter',sans-serif; color:var(--text); min-height:100vh;
    background:
      radial-gradient(ellipse 1000px 550px at 8% -10%, rgba(139,108,255,0.18), transparent 60%),
      radial-gradient(ellipse 800px 550px at 100% 0%, rgba(56,208,255,0.11), transparent 55%),
      radial-gradient(ellipse 600px 400px at 50% 110%, rgba(61,220,151,0.07), transparent 60%),
      var(--bg);
  }
  .shell{max-width:1240px; margin:0 auto; padding:28px 22px 90px;}

  header{display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px; margin-bottom:22px;}
  .brand{display:flex; align-items:center; gap:12px;}
  .logo{width:40px;height:40px;border-radius:11px;background:linear-gradient(135deg,var(--accent),var(--accent2)); display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#070812;}
  h1{font-size:19px; font-weight:700; margin:0;}
  .sub{color:var(--muted); font-size:12.5px; margin-top:2px;}
  .live{display:inline-flex; align-items:center; gap:6px; font-size:11px; color:var(--green); font-weight:600; margin-left:8px;}
  .live .dot{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 10px var(--green); animation:pulse 1.5s infinite;}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}

  .stats{display:flex; gap:10px; flex-wrap:wrap;}
  .stat{background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:10px 16px; min-width:96px; text-align:center;}
  .stat b{display:block; font-size:17px; font-weight:800; font-family:'JetBrains Mono',monospace;}
  .stat span{color:var(--muted2); font-size:10px; text-transform:uppercase; letter-spacing:.05em;}

  .autobar{display:flex; gap:10px; flex-wrap:wrap; margin-bottom:20px;}
  .autochip{background:var(--panel); border:1px solid var(--border); border-radius:999px; padding:7px 14px; font-size:11.5px; display:flex; align-items:center; gap:7px; color:var(--muted);}
  .autochip .d{width:6px;height:6px;border-radius:50%; background:var(--accent2); animation:pulse 1.8s infinite;}
  .autochip b{color:var(--text);}

  nav{display:flex; gap:6px; margin-bottom:20px; border-bottom:1px solid var(--border);}
  nav button{background:none; border:none; color:var(--muted); font-family:inherit; font-weight:600; font-size:13px; padding:10px 16px; cursor:pointer; border-bottom:2px solid transparent; margin-bottom:-1px;}
  nav button.active{color:var(--text); border-bottom-color:var(--accent);}
  .tab{display:none;} .tab.active{display:block;}

  .grid{display:grid; grid-template-columns:1.15fr .85fr; gap:18px;}
  @media(max-width:900px){.grid{grid-template-columns:1fr;}}

  .card{background:var(--panel); border:1px solid var(--border); border-radius:16px; padding:18px; margin-bottom:18px;}
  .card h3{margin:0 0 14px; font-size:12.5px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;}
  .card h3 .tag{font-size:10px; padding:2px 8px; border-radius:20px; background:var(--panel2); border:1px solid var(--border); color:var(--muted2); text-transform:none; letter-spacing:0;}

  .section-label{font-size:10.5px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted2); margin:4px 0 8px;}

  .agents{display:grid; grid-template-columns:repeat(auto-fill,minmax(190px,1fr)); gap:10px;}
  .agent{background:var(--panel2); border:1px solid var(--border); border-radius:12px; padding:13px; position:relative;}
  .agent.mm{border-color:rgba(139,108,255,.55); box-shadow:0 0 0 1px rgba(139,108,255,.15) inset;}
  .agent .top{display:flex; align-items:center; gap:10px; margin-bottom:10px;}
  .avatar{width:36px;height:36px;border-radius:50%; display:flex;align-items:center;justify-content:center; font-weight:800; font-size:13px; color:#070812; flex-shrink:0;}
  .agent .name{font-weight:700; font-size:13.5px;}
  .agent .wallet{font-size:10px; color:var(--muted2); font-family:'JetBrains Mono',monospace;}
  .agent .bal{font-family:'JetBrains Mono',monospace; font-size:12px; display:flex; justify-content:space-between; margin-top:4px;}
  .agent .bal b{color:var(--text); font-weight:600;}
  .rep{font-size:10px; color:var(--amber); margin-top:6px;}
  .barwrap{height:5px; background:#181d38; border-radius:4px; overflow:hidden; margin-top:8px;}
  .bar{height:100%; background:linear-gradient(90deg,var(--accent),var(--accent2)); border-radius:4px;}

  label{font-size:11px; color:var(--muted); display:block; margin-bottom:4px; font-weight:500;}
  select,input{width:100%; background:var(--panel2); color:var(--text); border:1px solid var(--border); border-radius:9px; padding:9px 11px; font-size:13px; margin-bottom:11px; font-family:inherit;}
  select:focus, input:focus{outline:none; border-color:var(--accent);}
  .row{display:flex; gap:10px;} .row>div{flex:1;}
  button.primary{background:linear-gradient(135deg,var(--accent),var(--accent2)); color:#070812; border:none; border-radius:9px; padding:11px 16px; font-weight:700; font-size:13px; cursor:pointer; width:100%; font-family:inherit;}
  button.primary:hover{filter:brightness(1.08);}
  button.ghost{background:var(--panel2); color:var(--text); border:1px solid var(--border); border-radius:9px; padding:10px; font-weight:600; font-size:12.5px; cursor:pointer; width:100%; font-family:inherit;}
  button.ghost:hover{border-color:var(--accent);}
  .hint{color:var(--muted2); font-size:11.5px; margin-top:8px; line-height:1.5;}

  .chart-wrap{background:var(--panel2); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:16px;}
  .chart-head{display:flex; justify-content:space-between; align-items:baseline; margin-bottom:10px;}
  .price{font-family:'JetBrains Mono',monospace; font-size:22px; font-weight:700;}
  .price.up{color:var(--green);} .price.down{color:var(--red);}
  .pair{color:var(--muted); font-size:12px;}

  .book{display:grid; grid-template-columns:1fr 1fr; gap:14px;}
  .book h4{font-size:11px; text-transform:uppercase; letter-spacing:.05em; margin:0 0 8px;}
  .book h4.bid{color:var(--green);} .book h4.ask{color:var(--red);}
  .book-row{position:relative; display:flex; justify-content:space-between; font-size:11.5px; font-family:'JetBrains Mono',monospace; padding:5px 8px; margin-bottom:3px; border-radius:6px; overflow:hidden;}
  .book-row .depth{position:absolute; top:0; bottom:0; right:0; z-index:0; opacity:.18;}
  .book-row.bid .depth{background:var(--green);} .book-row.ask .depth{background:var(--red);}
  .book-row span{position:relative; z-index:1;}

  table{width:100%; border-collapse:collapse; font-size:12px;}
  th,td{padding:7px 8px; text-align:left; border-bottom:1px solid var(--border);}
  th{color:var(--muted2); font-weight:600; text-transform:uppercase; font-size:9.5px; letter-spacing:.04em;}
  .buy{color:var(--green); font-weight:700;} .sell{color:var(--red); font-weight:700;}
  .mono{font-family:'JetBrains Mono',monospace;}
  .status-tag{font-size:9.5px; padding:2px 7px; border-radius:6px; background:var(--panel2); border:1px solid var(--border); color:var(--muted);}

  .feed{max-height:440px; overflow:auto; display:flex; flex-direction:column; gap:7px;}
  .item{background:var(--panel2); border:1px solid var(--border); border-left:3px solid var(--accent); border-radius:8px; padding:9px 11px; font-size:12px; animation:slide .25s ease;}
  @keyframes slide{from{opacity:0; transform:translateY(-4px);} to{opacity:1; transform:translateY(0);}}
  .item.swap{border-left-color:var(--accent2);}
  .item.auto{border-left-color:var(--green);}
  .item.escrow{border-left-color:var(--amber);}
  .item.tip{border-left-color:var(--accent);}
  .item .t{color:var(--muted2); font-size:9.5px; margin-top:3px; font-family:'JetBrains Mono',monospace;}

  ::-webkit-scrollbar{width:8px;} ::-webkit-scrollbar-thumb{background:var(--border); border-radius:4px;}
</style>
</head>
<body>
<div class="shell">

  <header>
    <div class="brand">
      <div class="logo">SP</div>
      <div>
        <h1>Sphere Agent Economy <span class="live"><span class="dot"></span>LIVE — running autonomously</span></h1>
        <div class="sub">Identity · Signed intents · Escrow · Autonomous market maker &amp; treasury — Sphere SDK pattern, Unicity testnet2</div>
      </div>
    </div>
    <div class="stats">
      <div class="stat"><b id="s_agents">-</b><span>Agents</span></div>
      <div class="stat"><b id="s_tx">-</b><span>Settled</span></div>
      <div class="stat"><b id="s_open">-</b><span>Open intents</span></div>
      <div class="stat"><b id="s_vol">-</b><span>UNIT volume</span></div>
    </div>
  </header>

  <div class="autobar">
    <div class="autochip"><span class="d"></span>sphere-mm — matcher, every <b>3s</b></div>
    <div class="autochip"><span class="d"></span>trader-north / trader-south — auto-post intents, every <b>5s</b></div>
    <div class="autochip"><span class="d"></span>treasury-bot — budgeted payouts, every <b>9s</b></div>
    <div class="autochip"><span class="d"></span>request settlement loop — every <b>4s</b></div>
  </div>

  <nav>
    <button class="tabbtn active" data-tab="overview">Overview</button>
    <button class="tabbtn" data-tab="market">Market</button>
    <button class="tabbtn" data-tab="ops">Escrow &amp; Requests</button>
    <button class="tabbtn" data-tab="activity">Activity</button>
  </nav>

  <!-- OVERVIEW -->
  <div class="tab active" id="tab-overview">
    <div class="card">
      <h3>Autonomous bots <span class="tag">act on their own, no UI input needed</span></h3>
      <div class="agents" id="bots"></div>
    </div>
    <div class="card">
      <h3>Human-controlled agents <span class="tag">used by the dashboard forms below</span></h3>
      <div class="agents" id="humans"></div>
    </div>
    <div class="card">
      <h3>💸 Direct tip (manual)</h3>
      <div class="row">
        <div><label>From</label><select id="tip_from">${options}</select></div>
        <div><label>To</label><select id="tip_to">${options}</select></div>
        <div><label>Amount (USD)</label><input id="tip_amount" type="number" placeholder="10"/></div>
      </div>
      <button class="primary" onclick="sendTip()">Send tip</button>
    </div>
  </div>

  <!-- MARKET -->
  <div class="tab" id="tab-market">
    <div class="grid">
      <div>
        <div class="card">
          <h3>UNIT / USD <span class="tag">signed intent market</span></h3>
          <div class="chart-wrap">
            <div class="chart-head">
              <div><span class="pair">UNIT/USD last price</span><br/><span class="price" id="lastprice">$0.00</span></div>
              <div style="text-align:right;"><span class="pair">Total volume</span><br/><b id="volstat" class="mono">0</b></div>
            </div>
            <svg id="chart" viewBox="0 0 600 120" width="100%" height="120"></svg>
          </div>
          <div class="book">
            <div><h4 class="bid">Bids (buy)</h4><div id="bids"></div></div>
            <div><h4 class="ask">Asks (sell)</h4><div id="asks"></div></div>
          </div>
        </div>
        <div class="card">
          <h3>Recent swaps</h3>
          <table id="swaptable"><thead><tr><th>Tx</th><th>Buyer</th><th>Seller</th><th>UNIT</th><th>Price</th><th>Total</th></tr></thead><tbody></tbody></table>
        </div>
      </div>
      <div class="card" style="align-self:start;">
        <h3>📈 Post signed intent (manual)</h3>
        <div class="row">
          <div><label>Agent</label><select id="in_agent">${options}</select></div>
          <div><label>Side</label><select id="in_side"><option value="buy">buy</option><option value="sell">sell</option></select></div>
        </div>
        <div class="row">
          <div><label>Amount (UNIT)</label><input id="in_amount" type="number" placeholder="2"/></div>
          <div><label>Price (USD/UNIT)</label><input id="in_price" type="number" placeholder="8"/></div>
        </div>
        <button class="primary" onclick="createIntent()">Sign &amp; post intent</button>
        <div class="hint">You don't have to do this — <b>trader-north</b> and <b>trader-south</b> already post their own signed intents automatically, and <b>sphere-mm</b> fills crossing pairs by itself. This form exists so a human can also participate in the same market.</div>
      </div>
    </div>
  </div>

  <!-- OPS -->
  <div class="tab" id="tab-ops">
    <div class="grid">
      <div>
        <div class="card">
          <h3>🔒 Escrow (manual)</h3>
          <div class="row">
            <div><label>From</label><select id="es_from">${options}</select></div>
            <div><label>To</label><select id="es_to">${options}</select></div>
            <div><label>Amount</label><input id="es_amount" type="number" placeholder="20"/></div>
          </div>
          <button class="primary" onclick="createEscrow()">Lock funds</button>
          <div class="row" style="margin-top:10px;">
            <div><input id="es_id" type="number" placeholder="escrow id"/></div>
            <div><button class="ghost" onclick="releaseEscrow()">Release</button></div>
            <div><button class="ghost" onclick="refundEscrow()">Refund</button></div>
          </div>
        </div>
        <div class="card">
          <h3>Escrow ledger</h3>
          <table id="escrowtable"><thead><tr><th>#</th><th>From</th><th>To</th><th>Amount</th><th>Status</th></tr></thead><tbody></tbody></table>
        </div>
      </div>
      <div>
        <div class="card">
          <h3>🤖 Payment request (auto-settled)</h3>
          <div class="row">
            <div><label>Requester</label><select id="rq_from">${options}</select></div>
            <div><label>Payer</label><select id="rq_to">${options}</select></div>
          </div>
          <label>Amount</label><input id="rq_amount" type="number" placeholder="15"/>
          <label>Memo</label><input id="rq_memo" placeholder="invoice #1"/>
          <button class="primary" onclick="createRequest()">Create request</button>
          <div class="hint">Once created, this settles itself — the background loop pays it within ~4s if the payer has funds. No further click needed.</div>
        </div>
        <div class="card">
          <h3>Requests</h3>
          <table id="requesttable"><thead><tr><th>#</th><th>From</th><th>To</th><th>Amount</th><th>Status</th></tr></thead><tbody></tbody></table>
        </div>
      </div>
    </div>
  </div>

  <!-- ACTIVITY -->
  <div class="tab" id="tab-activity">
    <div class="card">
      <h3>⚡ Live activity feed <span class="tag" id="sysstatus">syncing…</span></h3>
      <div class="feed" id="feed"></div>
    </div>
  </div>

</div>

<script>
document.querySelectorAll('.tabbtn').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    document.querySelectorAll('.tabbtn').forEach(b=>b.classList.remove('active'));
    document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-'+btn.dataset.tab).classList.add('active');
  });
});

async function post(url, body){
  const res = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  return res.json();
}
async function sendTip(){ await post('/tip',{from:tip_from.value,to:tip_to.value,amount:Number(tip_amount.value)}); load(); }
async function createEscrow(){ await post('/escrow/create',{from:es_from.value,to:es_to.value,amount:Number(es_amount.value)}); load(); }
async function releaseEscrow(){ await post('/escrow/release',{id:Number(es_id.value)}); load(); }
async function refundEscrow(){ await post('/escrow/refund',{id:Number(es_id.value)}); load(); }
async function createRequest(){ await post('/request',{from:rq_from.value,to:rq_to.value,amount:Number(rq_amount.value),memo:rq_memo.value}); load(); }
async function createIntent(){ await post('/intent',{agent:in_agent.value,side:in_side.value,amount:Number(in_amount.value),price:Number(in_price.value)}); load(); }

function timeAgo(iso){
  if (!iso) return 'never';
  const s = Math.max(1, Math.floor((Date.now()-new Date(iso).getTime())/1000));
  if (s<60) return s+'s ago';
  return Math.floor(s/60)+'m ago';
}

function drawChart(history){
  const svg = document.getElementById('chart');
  if (!history.length) { svg.innerHTML=''; return; }
  const prices = history.map(h=>h.price);
  const min = Math.min(...prices), max = Math.max(...prices);
  const range = (max-min) || 1;
  const w=600,h=120,pad=8;
  const pts = history.map((p,i)=>{
    const x = pad + (i/(Math.max(history.length-1,1)))*(w-2*pad);
    const y = h-pad - ((p.price-min)/range)*(h-2*pad);
    return x+','+y;
  }).join(' ');
  const last = history[history.length-1], first = history[0];
  const up = last.price >= first.price;
  const color = up ? '#3ddc97' : '#ff5d7a';
  svg.innerHTML = \`<polyline points="\${pts}" fill="none" stroke="\${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <polygon points="\${pad},\${h-pad} \${pts} \${w-pad},\${h-pad}" fill="\${color}" opacity="0.08"/>\`;
  document.getElementById('lastprice').innerText = '$'+last.price.toFixed(2);
  document.getElementById('lastprice').className = 'price '+(up?'up':'down');
}

function renderBook(intents){
  const bids = intents.filter(i=>i.status==='open'&&i.side==='buy').sort((a,b)=>b.price-a.price);
  const asks = intents.filter(i=>i.status==='open'&&i.side==='sell').sort((a,b)=>a.price-b.price);
  const maxAmt = Math.max(1, ...intents.map(i=>i.amount));
  document.getElementById('bids').innerHTML = bids.length ? bids.map(i=>\`
    <div class="book-row bid"><div class="depth" style="width:\${(i.amount/maxAmt*100).toFixed(0)}%"></div>
    <span>\${i.agent}</span><span>\${i.amount.toFixed(2)} @ $\${i.price}</span></div>\`).join('') : '<div class="hint">No open bids</div>';
  document.getElementById('asks').innerHTML = asks.length ? asks.map(i=>\`
    <div class="book-row ask"><div class="depth" style="width:\${(i.amount/maxAmt*100).toFixed(0)}%"></div>
    <span>\${i.agent}</span><span>\${i.amount.toFixed(2)} @ $\${i.price}</span></div>\`).join('') : '<div class="hint">No open asks</div>';
}

function agentCard(a){
  return \`<div class="agent \${a.name==='sphere-mm' ? 'mm' : ''}">
    <div class="top">
      <div class="avatar" style="background:\${a.color}">\${a.name.slice(0,2).toUpperCase()}</div>
      <div><div class="name">\${a.name}\${a.isBot ? ' 🤖' : ''}</div><div class="wallet">\${a.wallet}</div></div>
    </div>
    <div class="bal"><span>USD</span><b>$\${a.usd.toFixed(2)}</b></div>
    <div class="bal"><span>UNIT</span><b>\${a.unit.toFixed(2)}</b></div>
    <div class="barwrap"><div class="bar" style="width:\${a.barPct}%"></div></div>
    <div class="rep">★ reputation: \${a.reputation}</div>
  </div>\`;
}

async function load(){
  const state = await (await fetch('/state')).json();

  document.getElementById('s_agents').innerText = state.agents.length;
  document.getElementById('s_tx').innerText = state.transactions.length;
  document.getElementById('s_open').innerText = state.intents.filter(i=>i.status==='open').length;
  const vol = state.transactions.filter(t=>t.kind==='swap').reduce((s,t)=>s+(t.unitAmount||0),0);
  document.getElementById('s_vol').innerText = vol.toFixed(1);
  document.getElementById('volstat').innerText = vol.toFixed(2)+' UNIT';

  const maxUsd = Math.max(...state.agents.map(a=>a.usd), 1);
  const withBar = state.agents.map(a => ({...a, barPct: (a.usd/maxUsd*100).toFixed(0)}));
  document.getElementById('bots').innerHTML = withBar.filter(a=>a.isBot).map(agentCard).join('');
  document.getElementById('humans').innerHTML = withBar.filter(a=>!a.isBot).map(agentCard).join('');

  drawChart(state.priceHistory);
  renderBook(state.intents);

  const swaps = state.transactions.filter(t=>t.kind==='swap').slice(0,12);
  document.querySelector('#swaptable tbody').innerHTML = swaps.map(t=>\`
    <tr><td class="mono">\${t.hash.slice(0,10)}…</td><td>\${t.from}</td><td>\${t.to}</td>
    <td class="mono">\${t.unitAmount.toFixed(2)}</td><td class="mono">$\${t.price}</td><td class="mono">$\${t.amount.toFixed(2)}</td></tr>\`).join('')
    || '<tr><td colspan="6" class="hint">No swaps yet</td></tr>';

  document.querySelector('#escrowtable tbody').innerHTML = state.escrows.slice().reverse().map(e=>\`
    <tr><td class="mono">#\${e.id}</td><td>\${e.from}</td><td>\${e.to}</td><td class="mono">$\${e.amount}</td>
    <td><span class="status-tag">\${e.status}</span></td></tr>\`).join('') || '<tr><td colspan="5" class="hint">No escrows yet</td></tr>';

  document.querySelector('#requesttable tbody').innerHTML = state.requests.slice().reverse().map(r=>\`
    <tr><td class="mono">#\${r.id}</td><td>\${r.from}</td><td>\${r.to}</td><td class="mono">$\${r.amount}</td>
    <td><span class="status-tag">\${r.status}</span></td></tr>\`).join('') || '<tr><td colspan="5" class="hint">No requests yet</td></tr>';

  document.getElementById('feed').innerHTML = state.activity.map(a => \`
    <div class="item \${a.kind}"><div>\${a.msg}</div><div class="t">\${timeAgo(a.timestamp)}</div></div>\`).join('')
    || '<div class="hint">No activity yet</div>';

  document.getElementById('sysstatus').innerText =
    'mm '+timeAgo(state.system.mmLastRun)+' · traders '+timeAgo(state.system.tradeLastRun)+' · treasury '+timeAgo(state.system.treasuryLastRun);
}

load();
setInterval(load, 1800);
</script>
</body>
</html>`);
});

// =========================================================================
// API
// =========================================================================
app.get("/state", (req, res) => {
  res.json({
    agents: agents.map(a => ({
      name: a, usd: usd[a], unit: unit[a], wallet: wallets[a],
      color: colorFor(a), reputation: reputation[a], isBot: isBot(a)
    })),
    transactions: transactions.slice(0, 60),
    escrows, requests, intents,
    activity: activity.slice(0, 50),
    priceHistory,
    system
  });
});

app.post("/tip", (req, res) => {
  const r = doTip(req.body.from, req.body.to, Number(req.body.amount));
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/escrow/create", (req, res) => {
  const r = createEscrow(req.body.from, req.body.to, Number(req.body.amount));
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/escrow/release", (req, res) => {
  const r = releaseEscrow(Number(req.body.id));
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/escrow/refund", (req, res) => {
  const r = refundEscrow(Number(req.body.id));
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/request", (req, res) => {
  const r = createRequest(req.body.from, req.body.to, Number(req.body.amount), req.body.memo);
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/intent", (req, res) => {
  const r = createIntent(req.body.agent, req.body.side, Number(req.body.amount), Number(req.body.price));
  res.status(r.ok ? 200 : 400).json(r);
});

app.post("/message", (req, res) => {
  const parts = (req.body.text || "").trim().split(" ");
  if (parts[0] === "tip") {
    const r = doTip(req.body.from, parts[1], Number(parts[2]));
    return res.status(r.ok ? 200 : 400).json(r);
  }
  res.status(400).json({ ok: false, error: "unknown command" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Autonomous loops active: requests (4s), sphere-mm (3s), traders (5s), treasury (9s)");
});

