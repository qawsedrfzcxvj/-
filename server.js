const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

const db = new sqlite3.Database('./game.db');
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS players (
    user_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    points INTEGER DEFAULT 0
  )`);
});

let gameState = {
  isActive: false,
  playerCount: 0,
  fieldDice: 1,
  inputs: {}
};

function calculateDeltaMap() {
  const N = Number(gameState.playerCount) || 0;
  const fieldDice = Number(gameState.fieldDice) || 0;
  const entries = Object.entries(gameState.inputs).filter(
    ([_, v]) => v && Number(v.a) > 0 && v.b !== null && v.c !== null
  );
  const deltaMap = {};

  if (N <= 0 || entries.length === 0) return deltaMap;

  const totalCardsAll = entries.reduce((sum, [_, v]) => sum + Number(v.b || 0), 0);
  const isOdd = N % 2 === 1;
  const mid = (N + 1) / 2;
  const half = N / 2;

  let nonLastSum = 0;
  const lastPlaceUsers = [];

  for (const [userId, v] of entries) {
    const a = Number(v.a);
    const b = Number(v.b);
    const c = Number(v.c);

    if (a === N) {
      lastPlaceUsers.push(userId);
      continue;
    }

    let delta = 0;
    if (isOdd && a === mid) {
      delta = 0;
    } else if (a < half) {
      delta = b * c + fieldDice;
    } else {
      const otherCards = totalCardsAll - b;
      delta = -(otherCards * c * fieldDice);
    }

    deltaMap[userId] = delta;
    nonLastSum += delta;
  }

  for (const userId of lastPlaceUsers) {
    deltaMap[userId] = -nonLastSum;
  }

  return deltaMap;
}

function getEffectivePlayers(rows, deltaMap) {
  const map = new Map();
  for (const r of rows) {
    map.set(r.user_id, {
      user_id: r.user_id,
      display_name: r.display_name,
      base_points: Number(r.points) || 0,
      delta: Number(deltaMap[r.user_id] || 0),
      points: (Number(r.points) || 0) + (Number(deltaMap[r.user_id] || 0))
    });
  }

  for (const [userId, delta] of Object.entries(deltaMap)) {
    if (!map.has(userId)) {
      map.set(userId, {
        user_id: userId,
        display_name: userId,
        base_points: 0,
        delta: Number(delta) || 0,
        points: Number(delta) || 0
      });
    }
  }

  const list = Array.from(map.values());
  list.sort((a, b) => b.points - a.points || a.display_name.localeCompare(b.display_name, 'ja'));
  const lowestPoints = list.length > 0 ? Math.min(...list.map(p => p.points)) : 0;
  return { list, lowestPoints };
}

function broadcastState() {
  db.all(`SELECT user_id, display_name, points FROM players`, [], (err, rows) => {
    if (err) return console.error(err);
    const previewDelta = calculateDeltaMap();
    const { list: players, lowestPoints } = getEffectivePlayers(rows, previewDelta);
    io.emit('stateUpdate', {
      players,
      lowestPoints,
      gameState,
      previewDelta
    });
  });
}

const htmlContent = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title></title>
<style>
  :root {
    --bg: #121212;
    --card: #1e1e1e;
    --text: #f0f0f0;
    --accent: #3b82f6;
    --danger: #ef4444;
    --success: #10b981;
    --border: #333;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    padding: 12px;
    max-width: 480px;
    margin: 0 auto;
  }
  h2 { font-size: 1.1rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; margin-bottom: 10px; }
  .card {
    background: var(--card);
    border-radius: 12px;
    padding: 16px;
    margin-bottom: 14px;
    border: 1px solid var(--border);
  }
  label { display: block; font-size: 0.9rem; color: #bbb; margin-bottom: 4px; margin-top: 10px; }
  input[type="text"], input[type="number"] {
    width: 100%;
    padding: 12px;
    font-size: 1rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #2a2a2a;
    color: #fff;
  }
  button {
    width: 100%;
    padding: 12px;
    margin-top: 12px;
    font-size: 1rem;
    font-weight: bold;
    border: none;
    border-radius: 8px;
    background: var(--accent);
    color: #fff;
    cursor: pointer;
  }
  button:active { opacity: 0.85; }
  button.success { background: var(--success); }
  button.danger { background: var(--danger); }
  button.secondary { background: #4b5563; }
  .row { display: flex; gap: 8px; }
  .row > * { flex: 1; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 0.95rem; }
  th, td { padding: 8px 6px; border-bottom: 1px solid var(--border); text-align: left; }
  th { color: #aaa; font-weight: normal; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .pos { color: #34d399; }
  .neg { color: #f87171; }
  .hidden { display: none; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 0.8rem;
    background: #374151;
    margin-left: 6px;
  }
  .sub { font-size: 0.85rem; color: #aaa; margin-top: 6px; }
</style>
</head>
<body>
  <div id="loginView" class="card">
    <label for="userIdInput">ユーザーID</label>
    <input type="text" id="userIdInput" autocomplete="username">
    <button onclick="login()">入室</button>
  </div>

  <div id="adminView" class="hidden">
    <div class="card">
      <h2>管理者コントロール <span id="adminStatusBadge" class="badge">待機中</span></h2>
      <div class="row">
        <div>
          <label>参加人数</label>
          <input type="number" id="adminPlayerCount" min="2" value="4" onchange="updateAdminSettings()">
        </div>
        <div>
          <label>場のサイコロ</label>
          <input type="number" id="adminFieldDice" min="1" value="1" onchange="updateAdminSettings()">
        </div>
      </div>
      <div id="adminStartWrap">
        <button class="success" onclick="startGame()">ゲームスタート</button>
      </div>
      <div id="adminActiveWrap" class="hidden">
        <button class="success" onclick="finalizeGame()">点数を確定してラウンド終了</button>
        <button class="danger" onclick="cancelGame()">キャンセル</button>
      </div>
      <button class="secondary" onclick="logout()">ログアウト</button>
    </div>

    <div class="card">
      <h2>現在の入力状況</h2>
      <div id="adminInputsList">まだ入力がありません</div>
    </div>

    <div class="card">
      <h2>現在のランキング</h2>
      <div class="sub">現時点の最下位の点数: <strong id="adminLowestPoints">0</strong> pt</div>
      <div id="adminRanking"></div>
    </div>
  </div>

  <div id="playerView" class="hidden">
    <div class="card">
      <h2>ユーザーID: <span id="displayUserId"></span></h2>
      <label for="displayNameInput">表示ユーザーネーム</label>
      <div class="row">
        <input type="text" id="displayNameInput">
        <button style="margin-top:0; width:auto; padding:0 16px;" onclick="updateDisplayName()">名称変更</button>
      </div>
      <p style="font-size:1.1rem; margin-top:12px;">現在のポイント: <strong id="displayMyPoints">0</strong> pt</p>
      <p id="myDeltaInfo" class="sub"></p>
      <div id="joinBtnWrap" class="hidden">
        <button class="success" onclick="showInputForm()">ゲームに参加</button>
      </div>
      <button class="danger" onclick="logout()">ログアウト</button>
    </div>

    <div id="playerInputCard" class="card hidden">
      <h2>スコア入力</h2>
      <p class="sub">
        参加人数: <span id="infoCount">-</span>人 / 場のサイコロ: <span id="infoFieldDice">-</span>
      </p>
      <label>順位</label>
      <input type="number" id="inputA" min="1" oninput="resetSaveButton()">
      <label>カードの枚数</label>
      <input type="number" id="inputB" min="0" oninput="resetSaveButton()">
      <label>サイコロの目</label>
      <input type="number" id="inputC" min="1" oninput="resetSaveButton()">
      <button id="saveBtn" onclick="submitInput()">保存</button>
    </div>

    <div class="card">
      <h2>現在のランキング</h2>
      <div class="sub">現時点の最下位の点数: <strong id="playerLowestPoints">0</strong> pt</div>
      <div id="playerRanking"></div>
    </div>
  </div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const STORAGE_KEY = 'daifugo2_user_id';
    const socket = io();
    let currentUserId = null;
    let latestData = null;

    function applyUserId(userId) {
      currentUserId = userId;
      localStorage.setItem(STORAGE_KEY, userId);
      document.getElementById('loginView').classList.add('hidden');
      if (userId === 'admin') {
        document.getElementById('playerView').classList.add('hidden');
        document.getElementById('adminView').classList.remove('hidden');
      } else {
        document.getElementById('adminView').classList.add('hidden');
        document.getElementById('playerView').classList.remove('hidden');
        document.getElementById('displayUserId').textContent = userId;
        socket.emit('registerPlayer', userId);
      }
      render();
    }

    function login() {
      const userId = document.getElementById('userIdInput').value.trim();
      if (!userId) return alert('ユーザーIDを入力してください');
      applyUserId(userId);
    }

    function logout() {
      localStorage.removeItem(STORAGE_KEY);
      currentUserId = null;
      document.getElementById('adminView').classList.add('hidden');
      document.getElementById('playerView').classList.add('hidden');
      document.getElementById('playerInputCard').classList.add('hidden');
      document.getElementById('userIdInput').value = '';
      document.getElementById('loginView').classList.remove('hidden');
    }

    function updateDisplayName() {
      if (!currentUserId || currentUserId === 'admin') return;
      const name = document.getElementById('displayNameInput').value.trim();
      if (!name) return alert('ユーザーネームを入力してください');
      socket.emit('updateDisplayName', { userId: currentUserId, displayName: name });
    }

    function startGame() {
      const count = Number(document.getElementById('adminPlayerCount').value);
      const fieldDice = Number(document.getElementById('adminFieldDice').value);
      if (count < 2) return alert('参加人数は2人以上にしてください');
      socket.emit('startGame', { playerCount: count, fieldDice });
    }

    function updateAdminSettings() {
      if (!latestData || !latestData.gameState.isActive) return;
      const count = Number(document.getElementById('adminPlayerCount').value);
      const fieldDice = Number(document.getElementById('adminFieldDice').value);
      socket.emit('updateGameSettings', { playerCount: count, fieldDice });
    }

    function finalizeGame() {
      if (!confirm('現在の入力内容で点数を確定し、ランキングに反映しますか？')) return;
      socket.emit('finalizeGame');
    }

    function cancelGame() {
      if (!confirm('このラウンドの入力を破棄しますか？')) return;
      socket.emit('cancelGame');
    }

    function setSaveButtonSaved(saved) {
      const btn = document.getElementById('saveBtn');
      if (saved) {
        btn.textContent = '変更';
        btn.classList.add('danger');
      } else {
        btn.textContent = '保存';
        btn.classList.remove('danger');
      }
    }

    function resetSaveButton() {
      setSaveButtonSaved(false);
    }

    function showInputForm() {
      const card = document.getElementById('playerInputCard');
      card.classList.remove('hidden');
      const saved = latestData && latestData.gameState.inputs[currentUserId];
      if (saved) {
        document.getElementById('inputA').value = saved.a ?? '';
        document.getElementById('inputB').value = saved.b ?? '';
        document.getElementById('inputC').value = saved.c ?? '';
        setSaveButtonSaved(true);
      } else {
        setSaveButtonSaved(false);
      }
    }

    function submitInput() {
      const a = Number(document.getElementById('inputA').value);
      const b = Number(document.getElementById('inputB').value);
      const c = Number(document.getElementById('inputC').value);
      if (!a || isNaN(b) || !c) return alert('すべての項目に数値を入力してください');
      socket.emit('submitInput', { userId: currentUserId, a, b, c });
      setSaveButtonSaved(true);
    }

    function buildRankingTable(players) {
      if (!players || players.length === 0) return '<p style="color:#aaa;">まだデータがありません</p>';
      let html = '<table><tr><th>#</th><th>ユーザーネーム</th><th class="num">pt</th></tr>';
      players.forEach((p, idx) => {
        html += \`<tr><td>\${idx + 1}</td><td>\${escapeHtml(p.display_name)}</td><td class="num">\${p.points}</td></tr>\`;
      });
      html += '</table>';
      return html;
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, s => ({
        '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
      }[s]));
    }

    function render() {
      if (!latestData) return;
      const { players, lowestPoints, gameState, previewDelta } = latestData;

      const rankingHtml = buildRankingTable(players);
      document.getElementById('adminRanking').innerHTML = rankingHtml;
      document.getElementById('playerRanking').innerHTML = rankingHtml;
      document.getElementById('adminLowestPoints').textContent = lowestPoints ?? 0;
      document.getElementById('playerLowestPoints').textContent = lowestPoints ?? 0;

      if (currentUserId === 'admin') {
        const badge = document.getElementById('adminStatusBadge');
        if (gameState.isActive) {
          badge.textContent = '進行中';
          badge.style.background = '#10b981';
          document.getElementById('adminStartWrap').classList.add('hidden');
          document.getElementById('adminActiveWrap').classList.remove('hidden');
          if (document.activeElement.id !== 'adminPlayerCount') {
            document.getElementById('adminPlayerCount').value = gameState.playerCount;
          }
          if (document.activeElement.id !== 'adminFieldDice') {
            document.getElementById('adminFieldDice').value = gameState.fieldDice;
          }
        } else {
          badge.textContent = '待機中';
          badge.style.background = '#374151';
          document.getElementById('adminStartWrap').classList.remove('hidden');
          document.getElementById('adminActiveWrap').classList.add('hidden');
        }

        const keys = Object.keys(gameState.inputs);
        if (keys.length === 0) {
          document.getElementById('adminInputsList').innerHTML = '<p style="color:#aaa;">まだ入力がありません</p>';
        } else {
          let html = '<table><tr><th>名前</th><th class="num">a</th><th class="num">b</th><th class="num">c</th><th class="num">増減</th></tr>';
          keys.forEach(k => {
            const p = players.find(item => item.user_id === k);
            const label = p ? p.display_name : k;
            const v = gameState.inputs[k];
            const d = previewDelta[k] ?? 0;
            const cls = d > 0 ? 'pos' : (d < 0 ? 'neg' : '');
            const sign = d > 0 ? '+' : '';
            html += \`<tr><td>\${escapeHtml(label)}</td><td class="num">\${v.a}</td><td class="num">\${v.b}</td><td class="num">\${v.c}</td><td class="num \${cls}">\${sign}\${d}</td></tr>\`;
          });
          html += '</table>';
          document.getElementById('adminInputsList').innerHTML = html;
        }
      }

      if (currentUserId && currentUserId !== 'admin') {
        const me = players.find(p => p.user_id === currentUserId);
        document.getElementById('displayMyPoints').textContent = me ? me.points : 0;
        const nameInput = document.getElementById('displayNameInput');
        if (me && document.activeElement !== nameInput && !nameInput.value) {
          nameInput.value = me.display_name;
        }
        const delta = me ? me.delta : 0;
        if (gameState.isActive && gameState.inputs[currentUserId]) {
          const sign = delta > 0 ? '+' : '';
          document.getElementById('myDeltaInfo').textContent = \`入力反映中: \${sign}\${delta} pt（確定前 \${me ? me.base_points : 0} pt）\`;
        } else {
          document.getElementById('myDeltaInfo').textContent = '';
        }

        document.getElementById('infoCount').textContent = gameState.playerCount;
        document.getElementById('infoFieldDice').textContent = gameState.fieldDice;

        if (gameState.isActive) {
          document.getElementById('joinBtnWrap').classList.remove('hidden');
        } else {
          document.getElementById('joinBtnWrap').classList.add('hidden');
          document.getElementById('playerInputCard').classList.add('hidden');
          setSaveButtonSaved(false);
        }
      }
    }

    socket.on('connect', () => {
      const savedId = localStorage.getItem(STORAGE_KEY);
      if (savedId) {
        applyUserId(savedId);
      }
    });

    socket.on('stateUpdate', (data) => {
      latestData = data;
      render();
    });
  </script>
</body>
</html>`;

app.get('/', (req, res) => {
  res.send(htmlContent);
});

io.on('connection', (socket) => {
  broadcastState();

  socket.on('registerPlayer', (userId) => {
    if (!userId || userId === 'admin') return;
    db.run(
      `INSERT OR IGNORE INTO players (user_id, display_name, points) VALUES (?, ?, 0)`,
      [userId, userId],
      () => broadcastState()
    );
  });

  socket.on('updateDisplayName', ({ userId, displayName }) => {
    if (!userId || userId === 'admin' || !displayName) return;
    db.run(
      `INSERT INTO players (user_id, display_name, points) VALUES (?, ?, 0)
       ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name`,
      [userId, displayName],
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
  });

  socket.on('submitInput', ({ userId, a, b, c }) => {
    if (!gameState.isActive || !userId) return;
    gameState.inputs[userId] = { a: Number(a), b: Number(b), c: Number(c) };
    broadcastState();
  });

  socket.on('finalizeGame', () => {
    if (!gameState.isActive) return;
    const deltaMap = calculateDeltaMap();
    db.serialize(() => {
      const stmt = db.prepare(`UPDATE players SET points = points + ? WHERE user_id = ?`);
      for (const [userId, delta] of Object.entries(deltaMap)) {
        stmt.run(delta, userId);
      }
      stmt.finalize(() => {
        gameState.isActive = false;
        gameState.inputs = {};
        broadcastState();
      });
    });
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
