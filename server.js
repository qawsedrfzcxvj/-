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
    name TEXT PRIMARY KEY,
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
  const N = gameState.playerCount;
  const fieldDice = gameState.fieldDice;
  const entries = Object.entries(gameState.inputs).filter(([_, v]) => v && v.a && v.b !== null && v.c !== null);
  const deltaMap = {};

  if (N <= 0 || entries.length === 0) return deltaMap;

  const totalCardsAll = entries.reduce((sum, [_, v]) => sum + Number(v.b || 0), 0);
  const isOdd = N % 2 === 1;
  const mid = Math.ceil(N / 2);
  const half = N / 2;

  let nonLastSum = 0;
  let lastPlaceUsers = [];

  for (const [name, v] of entries) {
    const a = Number(v.a);
    const b = Number(v.b);
    const c = Number(v.c);

    if (a === N) {
      lastPlaceUsers.push(name);
      continue;
    }

    let delta = 0;
    if (isOdd && a === mid) {
      delta = 0;
    } else if (a <= Math.floor(half)) {
      delta = (b * a) + fieldDice;
    } else {
      const otherCards = totalCardsAll - b;
      delta = -(otherCards * c * fieldDice);
    }
    deltaMap[name] = delta;
    nonLastSum += delta;
  }

  for (const name of lastPlaceUsers) {
    deltaMap[name] = -nonLastSum;
  }

  return deltaMap;
}

function broadcastState() {
  db.all(`SELECT name, points FROM players ORDER BY points DESC, name ASC`, [], (err, rows) => {
    if (err) return console.error(err);
    const previewDelta = calculateDeltaMap();
    io.emit('stateUpdate', {
      players: rows,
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
    --accent-hover: #2563eb;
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
  h2, h3 { margin-bottom: 10px; }
  h2 { font-size: 1.1rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; margin-top: 8px; }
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
</style>
</head>
<body>
  <div id="loginView" class="card">
    <label for="usernameInput">ユーザーネーム</label>
    <input type="text" id="usernameInput" placeholder="admin">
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
      <div id="adminRanking"></div>
    </div>
  </div>

  <div id="playerView" class="hidden">
    <div class="card">
      <h2>プレイヤー: <span id="displayUsername"></span></h2>
      <p style="font-size:1.1rem; margin-top:4px;">現在のポイント: <strong id="displayMyPoints">0</strong> pt</p>
      <div id="joinBtnWrap" class="hidden">
        <button class="success" onclick="showInputForm()">ゲームに参加</button>
      </div>
    </div>

    <div id="playerInputCard" class="card hidden">
      <h2>スコア入力</h2>
      <p style="font-size:0.85rem; color:#aaa;">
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
      <div id="playerRanking"></div>
    </div>
  </div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    let currentUser = null;
    let latestData = null;

    function login() {
      const name = document.getElementById('usernameInput').value.trim();
      if (!name) return alert('ユーザーネームを入力してください');
      currentUser = name;
      document.getElementById('loginView').classList.add('hidden');
      if (name === 'admin') {
        document.getElementById('adminView').classList.remove('hidden');
      } else {
        document.getElementById('playerView').classList.remove('hidden');
        document.getElementById('displayUsername').textContent = name;
        socket.emit('registerPlayer', name);
      }
      render();
    }

    function logout() {
      currentUser = null;
      document.getElementById('adminView').classList.add('hidden');
      document.getElementById('playerView').classList.add('hidden');
      document.getElementById('playerInputCard').classList.add('hidden');
      document.getElementById('loginView').classList.remove('hidden');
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
      const saved = latestData && latestData.gameState.inputs[currentUser];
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
      socket.emit('submitInput', { name: currentUser, a, b, c });
      setSaveButtonSaved(true);
    }

    function buildRankingTable(players) {
      if (!players || players.length === 0) return '<p style="color:#aaa;">まだデータがありません</p>';
      let html = '<table><tr><th>#</th><th>名前</th><th class="num">pt</th></tr>';
      players.forEach((p, idx) => {
        html += \`<tr><td>\${idx + 1}</td><td>\${escapeHtml(p.name)}</td><td class="num">\${p.points}</td></tr>\`;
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
      const { players, gameState, previewDelta } = latestData;

      const rankingHtml = buildRankingTable(players);
      document.getElementById('adminRanking').innerHTML = rankingHtml;
      document.getElementById('playerRanking').innerHTML = rankingHtml;

      if (currentUser === 'admin') {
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
            const v = gameState.inputs[k];
            const d = previewDelta[k] ?? 0;
            const cls = d > 0 ? 'pos' : (d < 0 ? 'neg' : '');
            const sign = d > 0 ? '+' : '';
            html += \`<tr><td>\${escapeHtml(k)}</td><td class="num">\${v.a}</td><td class="num">\${v.b}</td><td class="num">\${v.c}</td><td class="num \${cls}">\${sign}\${d}</td></tr>\`;
          });
          html += '</table>';
          document.getElementById('adminInputsList').innerHTML = html;
        }
      }

      if (currentUser && currentUser !== 'admin') {
        const me = players.find(p => p.name === currentUser);
        document.getElementById('displayMyPoints').textContent = me ? me.points : 0;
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

  socket.on('registerPlayer', (name) => {
    if (!name || name === 'admin') return;
    db.run(`INSERT OR IGNORE INTO players (name, points) VALUES (?, 0)`, [name], () => {
      broadcastState();
    });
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

  socket.on('submitInput', ({ name, a, b, c }) => {
    if (!gameState.isActive || !name) return;
    gameState.inputs[name] = { a: Number(a), b: Number(b), c: Number(c) };
    broadcastState();
  });

  socket.on('finalizeGame', () => {
    if (!gameState.isActive) return;
    const deltaMap = calculateDeltaMap();
    const stmt = db.prepare(`UPDATE players SET points = points + ? WHERE name = ?`);
    db.serialize(() => {
      for (const [name, delta] of Object.entries(deltaMap)) {
        stmt.run(delta, name);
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
