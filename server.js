const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

// SQLiteデータベース初期化（ファイル名: game.db が自動生成されます）
const db = new sqlite3.Database('./game.db');
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS players (
    name TEXT PRIMARY KEY,
    points INTEGER DEFAULT 0
  )`);
});

// ゲーム進行状態（メモリ上で管理）
let gameState = {
  isActive: false,
  playerCount: 0,
  fieldDice: 1,
  // inputs: { [username]: { a: number(順位), b: number(カード枚数), c: number(サイコロ) } }
  inputs: {}
};

// 点数計算ロジック
function calculateDeltaMap() {
  const N = gameState.playerCount;
  const fieldDice = gameState.fieldDice;
  const entries = Object.entries(gameState.inputs).filter(([_, v]) => v && v.a && v.b !== null && v.c !== null);
  const deltaMap = {};

  if (N <= 0 || entries.length === 0) return deltaMap;

  const totalCardsAll = entries.reduce((sum, [_, v]) => sum + Number(v.b || 0), 0);
  const isOdd = N % 2 === 1;
  const mid = Math.ceil(N / 2); // 奇数時の真ん中 (例: 5人なら3)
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
      // 上位: b * a + 場のサイコロ
      delta = (b * a) + fieldDice;
    } else {
      // 下位(最下位除く): -(自分以外のカード枚数合計 * c * 場のサイコロ)
      const otherCards = totalCardsAll - b;
      delta = -(otherCards * c * fieldDice);
    }
    deltaMap[name] = delta;
    nonLastSum += delta;
  }

  // 最下位: 最下位以外の増減合計を引く（ゼロサム）
  for (const name of lastPlaceUsers) {
    deltaMap[name] = -nonLastSum;
  }

  return deltaMap;
}

// ランキングと最新状態を全クライアントへ配信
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

// フロントエンドHTML/CSS/JS（スマホ向け・1ファイル内蔵）
const htmlContent = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>大富豪2 スコア管理</title>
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
  h1, h2, h3 { margin-bottom: 10px; }
  h1 { font-size: 1.4rem; text-align: center; color: #fff; }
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
  <h1>🎲 大富豪2 スコア管理</h1>

  <!-- ログイン画面 -->
  <div id="loginView" class="card">
    <label for="usernameInput">ユーザーネーム</label>
    <input type="text" id="usernameInput" placeholder="名前を入力 (管理者は admin)">
    <button onclick="login()">入室</button>
  </div>

  <!-- 管理者画面 (admin) -->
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
        <button class="danger" onclick="cancelGame()">キャンセル（破棄）</button>
      </div>
      <button class="secondary" onclick="logout()">ログアウト</button>
    </div>

    <div class="card">
      <h2>現在の入力状況（プレビュー）</h2>
      <div id="adminInputsList">まだ入力がありません</div>
    </div>

    <div class="card">
      <h2>現在のランキング</h2>
      <div id="adminRanking"></div>
    </div>
  </div>

  <!-- プレイヤー画面 -->
  <div id="playerView" class="hidden">
    <div class="card">
      <h2>プレイヤー: <span id="displayUsername"></span></h2>
      <p style="font-size:1.1rem; margin-top:4px;">現在のポイント: <strong id="displayMyPoints">0</strong> pt</p>
      <div id="joinBtnWrap" class="hidden">
        <button class="success" onclick="showInputForm()">ゲームに参加 / 入力・編集</button>
      </div>
      <button class="secondary" onclick="logout()">ログアウト</button>
    </div>

    <div id="playerInputCard" class="card hidden">
      <h2>スコア入力（編集可能）</h2>
      <p style="font-size:0.85rem; color:#aaa;">
        参加人数: <span id="infoCount">-</span>人 / 場のサイコロ: <span id="infoFieldDice">-</span>
      </p>
      <label>順位 (変数a)</label>
      <input type="number" id="inputA" min="1" placeholder="例: 1">
      <label>カードの枚数 (変数b)</label>
      <input type="number" id="inputB" min="0" placeholder="例: 5">
      <label>サイコロの目 (変数c)</label>
      <input type="number" id="inputC" min="1" placeholder="例: 3">
      <button onclick="submitInput()">保存 / 更新</button>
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

    function showInputForm() {
      const card = document.getElementById('playerInputCard');
      card.classList.remove('hidden');
      if (latestData && latestData.gameState.inputs[currentUser]) {
        const my = latestData.gameState.inputs[currentUser];
        document.getElementById('inputA').value = my.a ?? '';
        document.getElementById('inputB').value = my.b ?? '';
        document.getElementById('inputC').value = my.c ?? '';
      }
    }

    function submitInput() {
      const a = Number(document.getElementById('inputA').value);
      const b = Number(document.getElementById('inputB').value);
      const c = Number(document.getElementById('inputC').value);
      if (!a || isNaN(b) || !c) return alert('すべての項目に数値を入力してください');
      socket.emit('submitInput', { name: currentUser, a, b, c });
      alert('保存しました（何度でも再編集できます）');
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

      // ランキング表示
      const rankingHtml = buildRankingTable(players);
      document.getElementById('adminRanking').innerHTML = rankingHtml;
      document.getElementById('playerRanking').innerHTML = rankingHtml;

      // 管理者画面の更新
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
          let html = '<table><tr><th>名前</th><th class="num">a(順)</th><th class="num">b(枚)</th><th class="num">c(賽)</th><th class="num">増減</th></tr>';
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

      // プレイヤー画面の更新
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
  // 接続時に最新状態を送信
  broadcastState();

  // プレイヤー登録（既存なら維持、新規なら0pt）
  socket.on('registerPlayer', (name) => {
    if (!name || name === 'admin') return;
    db.run(`INSERT OR IGNORE INTO players (name, points) VALUES (?, 0)`, [name], () => {
      broadcastState();
    });
  });

  // ゲーム開始
  socket.on('startGame', ({ playerCount, fieldDice }) => {
    gameState.isActive = true;
    gameState.playerCount = Number(playerCount) || 2;
    gameState.fieldDice = Number(fieldDice) || 1;
    gameState.inputs = {};
    broadcastState();
  });

  // adminによるゲーム進行中の人数・場のサイコロ変更
  socket.on('updateGameSettings', ({ playerCount, fieldDice }) => {
    if (!gameState.isActive) return;
    gameState.playerCount = Number(playerCount) || gameState.playerCount;
    gameState.fieldDice = Number(fieldDice) || gameState.fieldDice;
    broadcastState();
  });

  // プレイヤーの入力・編集
  socket.on('submitInput', ({ name, a, b, c }) => {
    if (!gameState.isActive || !name) return;
    gameState.inputs[name] = { a: Number(a), b: Number(b), c: Number(c) };
    broadcastState();
  });

  // ラウンド確定（DBへ加算してゲーム終了）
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

  // ゲームキャンセル
  socket.on('cancelGame', () => {
    gameState.isActive = false;
    gameState.inputs = {};
    broadcastState();
  });
});

server.listen(PORT, () => {
  console.log(\`Server running on port \${PORT}\`);
});
