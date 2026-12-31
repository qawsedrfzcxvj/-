const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const EPOCH_MS = Date.UTC(2027, 0, 1, 0, 0, 0);

const db = new sqlite3.Database('./game.db');
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS players (
    user_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    points INTEGER DEFAULT 0,
    elo INTEGER DEFAULT 1200,
    coins INTEGER DEFAULT 0
  )`);
  db.run(`ALTER TABLE players ADD COLUMN coins INTEGER DEFAULT 0`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS board_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_name TEXT NOT NULL DEFAULT 'カードゲーマー',
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.run(`ALTER TABLE board_posts ADD COLUMN author_name TEXT NOT NULL DEFAULT 'カードゲーマー'`, () => {});
});

let gameState = {
  isActive: false,
  playerCount: 0,
  fieldDice: 0,
  inputs: {}
};

let isFinalizing = false;

function getCurrentSeasonInfo(nowMs = Date.now()) {
  const diff = Math.max(0, nowMs - EPOCH_MS);
  const seasonNumber = Math.floor(diff / WEEK_MS) + 1;
  const nextResetMs = EPOCH_MS + seasonNumber * WEEK_MS;
  const remainingDays = Math.max(1, Math.ceil((nextResetMs - nowMs) / (24 * 60 * 60 * 1000)));
  return { seasonNumber, seasonLabel: `シーズン${seasonNumber}`, remainingDays };
}

function getUniqueDisplayName(desiredName, excludeUserId, callback) {
  db.all(`SELECT user_id, display_name FROM players`, [], (err, rows) => {
    if (err) return callback(err);
    const used = new Set(
      rows.filter(r => r.user_id !== excludeUserId).map(r => r.display_name)
    );
    if (!used.has(desiredName)) return callback(null, desiredName);
    let num = 2;
    while (used.has(`${desiredName}${num}`)) num++;
    callback(null, `${desiredName}${num}`);
  });
}

function calculateDeltaMap() {
  const N = Number(gameState.playerCount) || 0;
  const fieldDice = Number(gameState.fieldDice) || 0;
  const entries = Object.entries(gameState.inputs).filter(
    ([_, v]) => v && ['top', 'mid', 'low', 'last'].includes(v.tier)
  );
  const deltaMap = {};

  if (N <= 0 || entries.length === 0) return deltaMap;

  const totalCardsAll = entries.reduce((sum, [_, v]) => sum + Number(v.b || 0), 0);
  let nonLastSum = 0;
  const lastUsers = [];

  for (const [userId, v] of entries) {
    if (v.tier === 'last') {
      lastUsers.push(userId);
      continue;
    }
    let delta = 0;
    if (v.tier === 'top') {
      delta = Number(v.b || 0) * Number(v.c || 0) * fieldDice;
    } else if (v.tier === 'mid') {
      delta = 0;
    } else if (v.tier === 'low') {
      const otherCards = totalCardsAll - Number(v.b || 0);
      delta = -(otherCards * Number(v.c || 0) * fieldDice);
    }
    deltaMap[userId] = delta;
    nonLastSum += delta;
  }

  for (const userId of lastUsers) {
    deltaMap[userId] = -nonLastSum;
  }

  return deltaMap;
}

function computeMatchEloUpdates(rows, deltaMap) {
  const participants = rows.filter(r => Object.prototype.hasOwnProperty.call(deltaMap, r.user_id));
  if (participants.length < 2) return [];
  const sorted = [...participants].sort((a, b) => (deltaMap[b.user_id] ?? 0) - (deltaMap[a.user_id] ?? 0));
  const n = sorted.length;
  const K = 32;
  const updates = [];

  for (let i = 0; i < n; i++) {
    const p = sorted[i];
    const actual = 1 - i / (n - 1);
    let expectedSum = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      expectedSum += 1 / (1 + Math.pow(10, (sorted[j].elo - p.elo) / 400));
    }
    const expected = expectedSum / (n - 1);
    const nextElo = Math.max(100, Math.round(p.elo + K * (actual - expected)));
    updates.push({ user_id: p.user_id, elo: nextElo });
  }
  return updates;
}

function checkAndRotateSeason(callback) {
  const current = getCurrentSeasonInfo();
  const currentKey = String(current.seasonNumber);
  db.get(`SELECT value FROM meta WHERE key = 'season_number'`, [], (err, row) => {
    if (err) return callback(err);
    if (!row) {
      return db.run(
        `INSERT OR REPLACE INTO meta (key, value) VALUES ('season_number', ?)`,
        [currentKey],
        () => callback(null, current)
      );
    }
    if (row.value === currentKey) {
      return callback(null, current);
    }
    db.run(`UPDATE players SET points = 0`, [], () => {
      db.run(
        `INSERT OR REPLACE INTO meta (key, value) VALUES ('season_number', ?)`,
        [currentKey],
        () => callback(null, current)
      );
    });
  });
}

function getEffectivePlayers(rows, deltaMap) {
  const map = new Map();
  for (const r of rows) {
    const basePoints = Number(r.points) || 0;
    const delta = Number(deltaMap[r.user_id] || 0);
    map.set(r.user_id, {
      user_id: r.user_id,
      display_name: r.display_name,
      elo: Number(r.elo) || 1200,
      coins: Number(r.coins) || 0,
      base_points: basePoints,
      delta,
      points: basePoints + delta,
      overall_rank: null
    });
  }

  for (const [userId, delta] of Object.entries(deltaMap)) {
    if (!map.has(userId)) {
      map.set(userId, {
        user_id: userId,
        display_name: userId,
        elo: 1200,
        coins: 0,
        base_points: 0,
        delta: Number(delta) || 0,
        points: Number(delta) || 0,
        overall_rank: null
      });
    }
  }

  const all = Array.from(map.values());
  const rateRanking = [...all].sort((a, b) => b.elo - a.elo || a.display_name.localeCompare(b.display_name, 'ja'));
  rateRanking.forEach((p, idx) => {
    p.overall_rank = idx + 1;
  });

  const list = [...all].sort((a, b) => b.points - a.points || a.display_name.localeCompare(b.display_name, 'ja'));
  return { list, rateRanking };
}

function broadcastState() {
  checkAndRotateSeason((err, season) => {
    if (err) return console.error(err);
    db.all(`SELECT user_id, display_name, points, elo, coins FROM players`, [], (qErr, rows) => {
      if (qErr) return console.error(qErr);
      db.all(`SELECT id, author_name, body, created_at FROM board_posts ORDER BY id DESC LIMIT 100`, [], (bErr, posts) => {
        if (bErr) return console.error(bErr);
        const previewDelta = calculateDeltaMap();
        const { list: players, rateRanking } = getEffectivePlayers(rows || [], previewDelta);
        io.emit('stateUpdate', {
          season,
          players,
          rateRanking,
          posts: posts || [],
          gameState,
          previewDelta
        });
      });
    });
  });
}

function finalizeRound(autoFinished = false, callback) {
  if (!gameState.isActive || isFinalizing) {
    if (callback) callback();
    return;
  }
  isFinalizing = true;
  const deltaMap = calculateDeltaMap();

  db.all(`SELECT user_id, points, elo, coins FROM players`, [], (err, rows) => {
    if (err) {
      isFinalizing = false;
      if (callback) callback();
      return;
    }
    const eloUpdates = computeMatchEloUpdates(rows || [], deltaMap);
    const eloMap = new Map(eloUpdates.map(u => [u.user_id, u.elo]));

    db.serialize(() => {
      const stmt = db.prepare(`UPDATE players SET points = points + ?, elo = ?, coins = coins + ? WHERE user_id = ?`);
      for (const r of rows || []) {
        const participated = Object.prototype.hasOwnProperty.call(deltaMap, r.user_id);
        const delta = participated ? (Number(deltaMap[r.user_id]) || 0) : 0;
        const coinGain = participated ? (delta > 0 ? delta + 500 : 500) : 0;
        const nextElo = eloMap.has(r.user_id) ? eloMap.get(r.user_id) : r.elo;
        stmt.run(delta, nextElo, coinGain, r.user_id);
      }
      stmt.finalize(() => {
        gameState.isActive = false;
        gameState.inputs = {};
        isFinalizing = false;
        io.emit('roundEnded', { autoFinished });
        broadcastState();
        if (callback) callback();
      });
    });
  });
}

function checkAutoFinish() {
  const targetCount = Number(gameState.playerCount) || 0;
  const inputCount = Object.keys(gameState.inputs).length;
  if (gameState.isActive && targetCount >= 2 && inputCount >= targetCount) {
    finalizeRound(true);
  }
}

const htmlContent = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title></title>
<style>
  :root {
    --bg: #1e1f22;
    --card: #2b2d31;
    --card-2: #313338;
    --text: #f2f3f5;
    --muted: #949ba4;
    --accent: #5865f2;
    --danger: #da373c;
    --success: #23a559;
    --border: #3f4147;
    --gold: #facc15;
    --silver: #cbd5e1;
    --bronze: #d97706;
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    -webkit-tap-highlight-color: transparent;
  }
  button, a, input, textarea { outline: none; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    max-width: 480px;
    margin: 0 auto;
    min-height: 100vh;
    padding-bottom: 84px;
  }
  .top-bar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: #18191c;
    border-bottom: 1px solid var(--border);
    padding: 12px 16px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .rate-pill {
    background: var(--card-2);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 4px 12px;
    font-size: 0.85rem;
    font-weight: bold;
  }
  .season-meta { font-size: 0.8rem; color: var(--muted); }
  .content { padding: 14px; }
  h2 { font-size: 1.05rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; margin-bottom: 10px; }
  .card {
    background: var(--card);
    border-radius: 12px;
    padding: 16px;
    margin-bottom: 14px;
    border: 1px solid var(--border);
  }
  label { display: block; font-size: 0.85rem; color: var(--muted); margin-top: 10px; margin-bottom: 4px; }
  input[type="text"], input[type="number"], textarea {
    width: 100%;
    padding: 11px;
    font-size: 1rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
  }
  textarea { resize: vertical; min-height: 76px; }
  button {
    width: 100%;
    padding: 12px;
    margin-top: 10px;
    font-size: 0.98rem;
    font-weight: bold;
    border: none;
    border-radius: 8px;
    background: var(--accent);
    color: #fff;
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
  }
  button.success { background: var(--success); }
  button.danger { background: var(--danger); }
  button.secondary { background: #4e5058; }
  button.ban-btn { width: auto; margin-top: 0; padding: 4px 10px; font-size: 0.78rem; background: var(--danger); }
  .row { display: flex; gap: 8px; }
  .row > * { flex: 1; }
  .tier-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-top: 8px; }
  .tier-btn { margin-top: 0; background: var(--card-2); border: 1px solid var(--border); }
  .tier-btn.active { background: var(--accent); border-color: #8b96ff; }
  .quest-wrap { display: flex; flex-direction: column; align-items: center; padding: 18px 0; }
  .radial-btn-wrap {
    position: relative;
    width: 152px;
    height: 152px;
    display: flex;
    align-items: center;
    justify-content: center;
    user-select: none;
    -webkit-user-select: none;
    touch-action: none;
  }
  .radial-svg {
    position: absolute;
    inset: 0;
    width: 152px;
    height: 152px;
    transform: rotate(-90deg);
    pointer-events: none;
  }
  .radial-track { fill: none; stroke: #3f4147; stroke-width: 8; }
  .radial-progress {
    fill: none;
    stroke: #38c172;
    stroke-width: 8;
    stroke-linecap: round;
    transition: stroke-dashoffset 0.04s linear;
  }
  .quest-circle {
    width: 132px;
    height: 132px;
    border-radius: 50%;
    margin-top: 0;
    background: var(--success);
    font-size: 1.15rem;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 8px;
    z-index: 1;
  }
  .quest-circle.disabled {
    background: #2b2d31;
    color: #6d727b;
    cursor: not-allowed;
  }

  /* フォルダ風タブ（画像スタイル準拠） */
  .folder-tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 0;
    align-items: flex-end;
  }
  .folder-tab {
    width: auto;
    flex: 1;
    margin-top: 0;
    padding: 10px 12px;
    font-size: 0.9rem;
    font-weight: bold;
    border-radius: 8px 8px 0 0;
    background: #202225;
    color: var(--muted);
    border: 1px solid var(--border);
    border-bottom: none;
    position: relative;
    z-index: 1;
  }
  .folder-tab.active {
    background: var(--card);
    color: var(--text);
    z-index: 3;
    padding-bottom: 11px;
    margin-bottom: -1px;
  }
  .folder-body {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 0 0 12px 12px;
    padding: 16px;
    position: relative;
    z-index: 2;
  }

  table { width: 100%; border-collapse: separate; border-spacing: 0 6px; margin-top: 4px; font-size: 0.92rem; }
  th { padding: 4px 8px; color: var(--muted); font-weight: normal; text-align: left; }
  th.num { text-align: right; }
  td {
    padding: 10px 8px;
    background: var(--card-2);
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
  }
  td:first-child { border-left: 1px solid var(--border); border-radius: 8px 0 0 8px; width: 38px; }
  td:last-child { border-right: 1px solid var(--border); border-radius: 0 8px 8px 0; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }

  tr.frame-gold td { border-color: var(--gold); box-shadow: inset 0 0 0 1px rgba(250, 204, 21, 0.35); }
  tr.frame-silver td { border-color: var(--silver); box-shadow: inset 0 0 0 1px rgba(203, 213, 225, 0.3); }
  tr.frame-bronze td { border-color: var(--bronze); box-shadow: inset 0 0 0 1px rgba(217, 119, 6, 0.35); }

  .neg { color: #f87171; }
  .pos { color: #34d399; }
  .sub { font-size: 0.85rem; color: var(--muted); margin-top: 6px; }
  .id-tag { color: var(--muted); font-size: 0.78rem; margin-left: 4px; font-weight: normal; }
  .post-item {
    background: var(--card-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    margin-top: 8px;
  }
  .post-meta { font-size: 0.75rem; color: var(--muted); margin-bottom: 4px; }
  .post-body { font-size: 0.92rem; white-space: pre-wrap; word-break: break-word; }
  .hidden { display: none; }
  .bottom-nav {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    max-width: 480px;
    margin: 0 auto;
    background: #18191c;
    border-top: 1px solid var(--border);
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    padding: 8px;
    gap: 6px;
    z-index: 20;
  }
  .nav-btn { margin-top: 0; padding: 10px 4px; font-size: 0.82rem; background: var(--card); color: var(--muted); }
  .nav-btn.active { background: var(--accent); color: #fff; }
</style>
</head>
<body>
  <div class="top-bar">
    <div id="topRatePill" class="rate-pill">レート -</div>
    <div id="seasonLabel" class="season-meta">シーズン1 / 残7日</div>
  </div>

  <div class="content">
    <div id="loginView" class="card">
      <label for="userIdInput">ユーザーID</label>
      <input type="text" id="userIdInput" autocomplete="username">
      <button onclick="login()">入室</button>
    </div>

    <div id="mainView" class="hidden">
      <!-- 1. ゲーム -->
      <div id="tabGame">
        <div id="adminGameSection" class="hidden">
          <div class="card">
            <h2>管理者コントロール</h2>
            <div class="row">
              <div>
                <label>参加人数</label>
                <input type="number" id="adminPlayerCount" min="2" onchange="updateAdminSettings()">
              </div>
              <div>
                <label>場のサイコロ</label>
                <input type="number" id="adminFieldDice" min="1" onchange="updateAdminSettings()">
              </div>
            </div>
            <div id="adminStartWrap">
              <button class="success" onclick="startGame()">ゲームスタート</button>
            </div>
            <div id="adminActiveWrap" class="hidden">
              <button class="success" onclick="finalizeGame()">点数を確定してラウンド終了</button>
              <button class="danger" onclick="cancelGame()">キャンセル</button>
            </div>
          </div>
          <div class="card">
            <h2>現在の入力状況</h2>
            <div id="adminInputsList">まだ入力がありません</div>
          </div>
        </div>

        <div id="playerGameSection" class="hidden">
          <div id="questCard" class="card quest-wrap">
            <div class="radial-btn-wrap">
              <svg class="radial-svg" viewBox="0 0 152 152">
                <circle class="radial-track" cx="76" cy="76" r="68"></circle>
                <circle id="radialCircle" class="radial-progress" cx="76" cy="76" r="68"></circle>
              </svg>
              <button id="questCircleBtn" class="quest-circle disabled">ゲームが開始していません</button>
            </div>
            <p id="questSubInfo" class="sub"></p>
          </div>

          <div id="playerInputCard" class="card hidden">
            <h2>スコア入力</h2>
            <div class="tier-grid">
              <button type="button" id="tier-top" class="tier-btn" onclick="selectTier('top')">上位</button>
              <button type="button" id="tier-mid" class="tier-btn" onclick="selectTier('mid')">中間</button>
              <button type="button" id="tier-low" class="tier-btn" onclick="selectTier('low')">下位</button>
              <button type="button" id="tier-last" class="tier-btn" onclick="selectTier('last')">最下位</button>
            </div>

            <div id="cardDiceFields">
              <label>カードの枚数</label>
              <input type="number" id="inputB" min="0" oninput="resetSaveButton()">
              <label>サイコロの目</label>
              <input type="number" id="inputC" min="1" oninput="resetSaveButton()">
              <button id="saveBtn" onclick="submitInput()">決定</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 2. アカウント -->
      <div id="tabAccount" class="hidden">
        <div class="card">
          <h2>アカウント</h2>
          <p class="sub">ユーザーID: <strong id="displayUserId"></strong></p>
          <p id="playerRateRow" class="sub">現在のレート: <strong id="displayRate">1200</strong></p>
          <p id="playerCoinsRow" class="sub">コイン: <strong id="displayCoins">0</strong></p>
          <div id="displayNameSection">
            <label for="displayNameInput">表示ユーザーネーム</label>
            <div class="row">
              <input type="text" id="displayNameInput">
              <button style="margin-top:0; width:auto; padding:0 16px;" onclick="updateDisplayName()">変更</button>
            </div>
          </div>
          <button class="danger" onclick="logout()">ログアウト</button>
        </div>
      </div>

      <!-- 3. ランキング（フォルダタブ風UI） -->
      <div id="tabRanking" class="hidden">
        <div class="folder-tabs">
          <button type="button" id="folderSeason" class="folder-tab active" onclick="setRankingMode(false)">シーズンランキング</button>
          <button type="button" id="folderTotal" class="folder-tab" onclick="setRankingMode(true)">累計ランキング</button>
        </div>
        <div class="folder-body">
          <div id="rankingContainer"></div>
        </div>
      </div>

      <!-- 4. 掲示板 -->
      <div id="tabBoard" class="hidden">
        <div class="card">
          <h2>掲示板</h2>
          <label for="boardNameInput">名前</label>
          <input type="text" id="boardNameInput">
          <label for="boardInput">本文</label>
          <textarea id="boardInput"></textarea>
          <button onclick="postBoard()">投稿</button>
          <div id="boardList"></div>
        </div>
      </div>
    </div>
  </div>

  <div id="bottomNav" class="bottom-nav hidden">
    <button id="navGame" class="nav-btn active" onclick="switchTab('game')">ゲーム</button>
    <button id="navAccount" class="nav-btn" onclick="switchTab('account')">アカウント</button>
    <button id="navRanking" class="nav-btn" onclick="switchTab('ranking')">ランキング</button>
    <button id="navBoard" class="nav-btn" onclick="switchTab('board')">掲示板</button>
  </div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const STORAGE_KEY = 'daifugo2_user_id';
    const HOLD_DURATION_MS = 1000;
    const CIRCLE_CIRCUMFERENCE = 2 * Math.PI * 68;
    const socket = io();

    let currentUserId = null;
    let currentTab = 'game';
    let showTotalRanking = false;
    let selectedTier = 'top';
    let hasJoinedCurrentRound = false;
    let latestData = null;

    let holdStartTime = null;
    let holdRafId = null;
    let holdCompleted = false;

    const radialCircle = document.getElementById('radialCircle');
    radialCircle.style.strokeDasharray = CIRCLE_CIRCUMFERENCE;
    radialCircle.style.strokeDashoffset = CIRCLE_CIRCUMFERENCE;

    function getRateColor(elo) {
      const r = Number(elo) || 0;
      if (r >= 1950) return '#f87171'; // 赤
      if (r >= 1800) return '#fb923c'; // 橙
      if (r >= 1650) return '#facc15'; // 黄
      if (r >= 1500) return '#60a5fa'; // 青
      if (r >= 1350) return '#38bdf8'; // 水
      if (r >= 1200) return '#34d399'; // 緑
      if (r >= 1100) return '#c08457'; // 茶
      return '#9ca3af';                // 灰
    }

    function getFrameClass(overallRank) {
      if (overallRank === 1) return 'frame-gold';
      if (overallRank === 2) return 'frame-silver';
      if (overallRank === 3) return 'frame-bronze';
      return '';
    }

    function setRadialProgress(ratio) {
      const clamped = Math.max(0, Math.min(1, ratio));
      radialCircle.style.strokeDashoffset = CIRCLE_CIRCUMFERENCE * (1 - clamped);
    }

    function stopHold(reset = true) {
      if (holdRafId) {
        cancelAnimationFrame(holdRafId);
        holdRafId = null;
      }
      holdStartTime = null;
      if (reset) setRadialProgress(0);
    }

    function tickHold(now) {
      if (!holdStartTime) return;
      const ratio = (now - holdStartTime) / HOLD_DURATION_MS;
      setRadialProgress(ratio);
      if (ratio >= 1) {
        holdCompleted = true;
        hasJoinedCurrentRound = true;
        stopHold(false);
        document.getElementById('questCard').classList.add('hidden');
        openPlayerInputForm();
        setRadialProgress(0);
        return;
      }
      holdRafId = requestAnimationFrame(tickHold);
    }

    function startHold(e) {
      if (!latestData || !latestData.gameState.isActive || hasJoinedCurrentRound) return;
      e.preventDefault();
      holdCompleted = false;
      holdStartTime = performance.now();
      holdRafId = requestAnimationFrame(tickHold);
    }

    const questBtn = document.getElementById('questCircleBtn');
    questBtn.addEventListener('pointerdown', startHold);
    questBtn.addEventListener('pointerup', () => stopHold(!holdCompleted));
    questBtn.addEventListener('pointerleave', () => stopHold(!holdCompleted));
    questBtn.addEventListener('pointercancel', () => stopHold(true));

    function switchTab(tab) {
      currentTab = tab;
      ['game', 'account', 'ranking', 'board'].forEach(t => {
        const cap = t[0].toUpperCase() + t.slice(1);
        document.getElementById('nav' + cap).classList.toggle('active', t === tab);
        document.getElementById('tab' + cap).classList.toggle('hidden', t !== tab);
      });
    }

    function setRankingMode(isTotal) {
      showTotalRanking = isTotal;
      document.getElementById('folderSeason').classList.toggle('active', !isTotal);
      document.getElementById('folderTotal').classList.toggle('active', isTotal);
      render();
    }

    function applyUserId(userId) {
      currentUserId = userId;
      localStorage.setItem(STORAGE_KEY, userId);
      document.getElementById('loginView').classList.add('hidden');
      document.getElementById('mainView').classList.remove('hidden');
      document.getElementById('bottomNav').classList.remove('hidden');
      document.getElementById('displayUserId').textContent = userId;

      const isAdmin = userId === 'admin';
      document.getElementById('adminGameSection').classList.toggle('hidden', !isAdmin);
      document.getElementById('playerGameSection').classList.toggle('hidden', isAdmin);
      document.getElementById('displayNameSection').classList.toggle('hidden', isAdmin);
      document.getElementById('playerRateRow').classList.toggle('hidden', isAdmin);
      document.getElementById('playerCoinsRow').classList.toggle('hidden', isAdmin);

      if (!isAdmin) {
        socket.emit('registerPlayer', userId);
      }
      switchTab(currentTab);
      render();
    }

    function login() {
      const userId = document.getElementById('userIdInput').value.trim();
      if (!userId) return alert('ユーザーIDを入力してください');
      applyUserId(userId);
    }

    function logout() {
      stopHold(true);
      hasJoinedCurrentRound = false;
      localStorage.removeItem(STORAGE_KEY);
      currentUserId = null;
      document.getElementById('mainView').classList.add('hidden');
      document.getElementById('bottomNav').classList.add('hidden');
      document.getElementById('userIdInput').value = '';
      document.getElementById('loginView').classList.remove('hidden');
    }

    function updateDisplayName() {
      if (!currentUserId || currentUserId === 'admin') return;
      const name = document.getElementById('displayNameInput').value.trim();
      if (!name) return alert('ユーザーネームを入力してください');
      socket.emit('updateDisplayName', { userId: currentUserId, displayName: name });
    }

    function banUser(userId, displayName) {
      if (!confirm(displayName + ' (' + userId + ') をBANしますか？')) return;
      socket.emit('banUser', userId);
    }

    function startGame() {
      const count = Number(document.getElementById('adminPlayerCount').value);
      const fieldDice = Number(document.getElementById('adminFieldDice').value);
      if (count < 2 || !fieldDice) return alert('参加人数（2以上）と場のサイコロを入力してください');
      socket.emit('startGame', { playerCount: count, fieldDice });
    }

    function updateAdminSettings() {
      if (!latestData || !latestData.gameState.isActive) return;
      socket.emit('updateGameSettings', {
        playerCount: Number(document.getElementById('adminPlayerCount').value),
        fieldDice: Number(document.getElementById('adminFieldDice').value)
      });
    }

    function finalizeGame() {
      if (!confirm('点数を確定してラウンドを終了しますか？')) return;
      socket.emit('finalizeGame');
    }

    function cancelGame() {
      if (!confirm('このラウンドの入力を破棄しますか？')) return;
      socket.emit('cancelGame');
    }

    function openPlayerInputForm() {
      if (!latestData || !latestData.gameState.isActive) return;
      const card = document.getElementById('playerInputCard');
      card.classList.remove('hidden');
      const saved = latestData.gameState.inputs[currentUserId];
      if (saved) {
        selectTier(saved.tier || 'top', false);
        document.getElementById('inputB').value = saved.b ?? '';
        document.getElementById('inputC').value = saved.c ?? '';
        setSaveButtonSaved(saved.tier === 'top' || saved.tier === 'low');
      } else {
        selectTier('top', false);
        setSaveButtonSaved(false);
      }
    }

    function selectTier(tier, autoSubmit = true) {
      selectedTier = tier;
      ['top', 'mid', 'low', 'last'].forEach(t => {
        document.getElementById('tier-' + t).classList.toggle('active', t === tier);
      });
      const needsCardDice = tier === 'top' || tier === 'low';
      document.getElementById('cardDiceFields').classList.toggle('hidden', !needsCardDice);
      if (!needsCardDice && autoSubmit) {
        socket.emit('submitInput', { userId: currentUserId, tier, b: 0, c: 0 });
      } else {
        resetSaveButton();
      }
    }

    function setSaveButtonSaved(saved) {
      const btn = document.getElementById('saveBtn');
      btn.textContent = saved ? '変更' : '決定';
      btn.classList.toggle('danger', saved);
    }

    function resetSaveButton() {
      setSaveButtonSaved(false);
    }

    function submitInput() {
      const b = Number(document.getElementById('inputB').value);
      const c = Number(document.getElementById('inputC').value);
      if (isNaN(b) || !c) return alert('カードの枚数とサイコロの目を入力してください');
      socket.emit('submitInput', { userId: currentUserId, tier: selectedTier, b, c });
      setSaveButtonSaved(true);
    }

    function postBoard() {
      const nameInput = document.getElementById('boardNameInput');
      const bodyInput = document.getElementById('boardInput');
      const authorName = nameInput.value.trim();
      const body = bodyInput.value.trim();
      if (!body) return;
      socket.emit('postBoard', { authorName, body });
      bodyInput.value = '';
    }

    function buildSeasonRankingTable(players, isAdmin) {
      if (!players || players.length === 0) return '<p class="sub">データがありません</p>';
      let html = '<table><tr><th>#</th><th>ユーザー</th><th class="num">pt</th>';
      if (isAdmin) html += '<th class="num">BAN</th>';
      html += '</tr>';
      players.forEach((p, idx) => {
        const frameCls = getFrameClass(p.overall_rank);
        const color = getRateColor(p.elo);
        const nameHtml = \`<span style="color:\${color}; font-weight:bold;">\${escapeHtml(p.display_name)}</span>\`;
        const idHtml = isAdmin ? \`<span class="id-tag">(\${escapeHtml(p.user_id)})</span>\` : '';
        html += \`<tr class="\${frameCls}"><td>\${idx + 1}</td><td>\${nameHtml}\${idHtml}</td><td class="num">\${p.points}</td>\`;
        if (isAdmin) {
          html += \`<td class="num"><button class="ban-btn" onclick="banUser('\${escapeJs(p.user_id)}','\${escapeJs(p.display_name)}')">BAN</button></td>\`;
        }
        html += '</tr>';
      });
      html += '</table>';
      return html;
    }

    function buildTotalRankingTable(list, isAdmin) {
      if (!list || list.length === 0) return '<p class="sub">データがありません</p>';
      let html = '<table><tr><th>#</th><th>ユーザー</th><th class="num">レート</th></tr>';
      list.forEach((p, idx) => {
        const frameCls = getFrameClass(idx + 1);
        const color = getRateColor(p.elo);
        const nameHtml = \`<span style="color:\${color}; font-weight:bold;">\${escapeHtml(p.display_name)}</span>\`;
        const idHtml = isAdmin ? \`<span class="id-tag">(\${escapeHtml(p.user_id)})</span>\` : '';
        html += \`<tr class="\${frameCls}"><td>\${idx + 1}</td><td>\${nameHtml}\${idHtml}</td><td class="num">\${p.elo}</td></tr>\`;
      });
      html += '</table>';
      return html;
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, s => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[s]));
    }
    function escapeJs(str) {
      return String(str).replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'");
    }

    function render() {
      if (!latestData) return;
      const { season, players, rateRanking, posts, gameState, previewDelta } = latestData;
      const isAdmin = currentUserId === 'admin';

      document.getElementById('seasonLabel').textContent = \`\${season.seasonLabel} / 残\${season.remainingDays}日\`;
      document.getElementById('rankingContainer').innerHTML = showTotalRanking
        ? buildTotalRankingTable(rateRanking, isAdmin)
        : buildSeasonRankingTable(players, isAdmin);

      // 掲示板
      if (!posts || posts.length === 0) {
        document.getElementById('boardList').innerHTML = '<p class="sub">まだ投稿がありません</p>';
      } else {
        document.getElementById('boardList').innerHTML = posts.map(p => {
          const dt = new Date(p.created_at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
          const author = p.author_name && p.author_name.trim() ? p.author_name : 'カードゲーマー';
          return \`<div class="post-item"><div class="post-meta">\${escapeHtml(author)} · \${dt}</div><div class="post-body">\${escapeHtml(p.body)}</div></div>\`;
        }).join('');
      }

      if (isAdmin) {
        document.getElementById('topRatePill').textContent = 'レート ADMIN';
        document.getElementById('adminStartWrap').classList.toggle('hidden', gameState.isActive);
        document.getElementById('adminActiveWrap').classList.toggle('hidden', !gameState.isActive);
        if (gameState.isActive) {
          if (document.activeElement.id !== 'adminPlayerCount') document.getElementById('adminPlayerCount').value = gameState.playerCount || '';
          if (document.activeElement.id !== 'adminFieldDice') document.getElementById('adminFieldDice').value = gameState.fieldDice || '';
        }
        const keys = Object.keys(gameState.inputs);
        if (keys.length === 0) {
          document.getElementById('adminInputsList').innerHTML = '<p class="sub">まだ入力がありません</p>';
        } else {
          let html = '<table><tr><th>ユーザー</th><th class="num">区分</th><th class="num">b</th><th class="num">c</th><th class="num">増減</th></tr>';
          keys.forEach(k => {
            const p = players.find(item => item.user_id === k);
            const color = p ? getRateColor(p.elo) : '#f2f3f5';
            const v = gameState.inputs[k];
            const d = previewDelta[k] ?? 0;
            const cls = d > 0 ? 'pos' : (d < 0 ? 'neg' : '');
            html += \`<tr><td><span style="color:\${color}; font-weight:bold;">\${escapeHtml(p ? p.display_name : k)}</span><span class="id-tag">(\${escapeHtml(k)})</span></td><td class="num">\${v.tier}</td><td class="num">\${v.b ?? '-'}</td><td class="num">\${v.c ?? '-'}</td><td class="num \${cls}">\${d > 0 ? '+' : ''}\${d}</td></tr>\`;
          });
          html += '</table>';
          document.getElementById('adminInputsList').innerHTML = html;
        }
      } else if (currentUserId) {
        const me = players.find(p => p.user_id === currentUserId);
        const elo = me ? me.elo : 1200;
        const coins = me ? (me.coins || 0) : 0;
        const myColor = getRateColor(elo);
        const pill = document.getElementById('topRatePill');
        pill.textContent = \`レート \${elo}\`;
        pill.style.color = myColor;
        document.getElementById('displayRate').textContent = elo;
        document.getElementById('displayCoins').textContent = coins;
        const nameInput = document.getElementById('displayNameInput');
        if (me && document.activeElement !== nameInput) nameInput.value = me.display_name;

        const questCard = document.getElementById('questCard');
        const btn = document.getElementById('questCircleBtn');
        if (gameState.isActive) {
          const alreadySubmitted = Boolean(gameState.inputs && gameState.inputs[currentUserId]);
          if (alreadySubmitted) hasJoinedCurrentRound = true;

          if (hasJoinedCurrentRound) {
            questCard.classList.add('hidden');
            document.getElementById('playerInputCard').classList.remove('hidden');
          } else {
            questCard.classList.remove('hidden');
            const doneCount = Object.keys(gameState.inputs).length;
            btn.textContent = '参加';
            btn.classList.remove('disabled');
            document.getElementById('questSubInfo').textContent = \`入力済: \${doneCount}/\${gameState.playerCount}人 / 場のサイコロ: \${gameState.fieldDice}\`;
          }
        } else {
          hasJoinedCurrentRound = false;
          stopHold(true);
          questCard.classList.remove('hidden');
          btn.textContent = 'ゲームが開始していません';
          btn.classList.add('disabled');
          document.getElementById('questSubInfo').textContent = '';
          document.getElementById('playerInputCard').classList.add('hidden');
        }
      }
    }

    socket.on('connect', () => {
      const savedId = localStorage.getItem(STORAGE_KEY);
      if (savedId) applyUserId(savedId);
    });
    socket.on('userBanned', bannedId => {
      if (currentUserId && currentUserId === bannedId) {
        alert('BANされました');
        logout();
      }
    });
    socket.on('roundEnded', ({ autoFinished }) => {
      hasJoinedCurrentRound = false;
      if (autoFinished) {
        alert('全員の入力が完了したため、ラウンドを終了しレートとコインを更新しました。');
      }
    });
    socket.on('stateUpdate', data => {
      latestData = data;
      render();
    });
  </script>
</body>
</html>`;

app.get('/', (req, res) => res.send(htmlContent));

io.on('connection', socket => {
  broadcastState();

  socket.on('registerPlayer', userId => {
    if (!userId || userId === 'admin') return;
    db.get(`SELECT user_id FROM players WHERE user_id = ?`, [userId], (err, row) => {
      if (err || row) return broadcastState();
      getUniqueDisplayName('カードゲーマー', userId, (nameErr, uniqueName) => {
        if (nameErr) return;
        db.run(
          `INSERT OR IGNORE INTO players (user_id, display_name, points, elo, coins) VALUES (?, ?, 0, 1200, 0)`,
          [userId, uniqueName],
          () => broadcastState()
        );
      });
    });
  });

  socket.on('updateDisplayName', ({ userId, displayName }) => {
    if (!userId || userId === 'admin' || !displayName) return;
    getUniqueDisplayName(displayName, userId, (nameErr, uniqueName) => {
      if (nameErr) return;
      db.run(
        `INSERT INTO players (user_id, display_name, points, elo, coins) VALUES (?, ?, 0, 1200, 0)
         ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name`,
        [userId, uniqueName],
        () => broadcastState()
      );
    });
  });

  socket.on('banUser', userId => {
    if (!userId || userId === 'admin') return;
    db.run(`DELETE FROM players WHERE user_id = ?`, [userId], () => {
      delete gameState.inputs[userId];
      io.emit('userBanned', userId);
      broadcastState();
      checkAutoFinish();
    });
  });

  socket.on('postBoard', payload => {
    const rawBody = typeof payload === 'string' ? payload : payload?.body;
    const rawName = typeof payload === 'object' && payload !== null ? payload.authorName : '';
    const trimmedBody = String(rawBody || '').trim();
    const authorName = String(rawName || '').trim() || 'カードゲーマー';
    if (!trimmedBody) return;
    db.run(
      `INSERT INTO board_posts (author_name, body, created_at) VALUES (?, ?, ?)`,
      [authorName.slice(0, 40), trimmedBody.slice(0, 500), Date.now()],
      () => broadcastState()
    );
  });

  socket.on('startGame', ({ playerCount, fieldDice }) => {
    gameState.isActive = true;
    gameState.playerCount = Number(playerCount) || 2;
    gameState.fieldDice = Number(fieldDice) || 1;
    gameState.inputs = {};
    broadcastState();
  });

  socket.on('updateGameSettings', ({ playerCount, fieldDice }) => {
    if (!gameState.isActive) return;
    gameState.playerCount = Number(playerCount) || gameState.playerCount;
    gameState.fieldDice = Number(fieldDice) || gameState.fieldDice;
    broadcastState();
    checkAutoFinish();
  });

  socket.on('submitInput', ({ userId, tier, b, c }) => {
    if (!gameState.isActive || !userId) return;
    gameState.inputs[userId] = {
      tier,
      b: tier === 'top' || tier === 'low' ? Number(b) : 0,
      c: tier === 'top' || tier === 'low' ? Number(c) : 0
    };
    broadcastState();
    checkAutoFinish();
  });

  socket.on('finalizeGame', () => {
    finalizeRound(false);
  });

  socket.on('cancelGame', () => {
    gameState.isActive = false;
    gameState.inputs = {};
    broadcastState();
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
