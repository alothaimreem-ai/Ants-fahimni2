const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');
const QUESTIONS = require('./questions');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const AVATAR_COLORS = [
  '#FFD13B', '#00D1B2', '#FF5E7E', '#A78BFA', '#38BDF8',
  '#4ADE80', '#FB923C', '#F472B6', '#FACC15', '#2DD4BF'
];

app.use(express.static(path.join(__dirname, 'public')));

// Helper: find local Wi-Fi IP so TV shows a scannable link for phones on the same Wi-Fi
function getLocalBaseUrl(req) {
  const host = req.headers.host || `localhost:${PORT}`;
  if (!host.includes('localhost') && !host.includes('127.0.0.1')) {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${host}`;
  }
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        return `http://${net.address}:${PORT}`;
      }
    }
  }
  return `http://${host}`;
}

function normalizeArabic(text) {
  if (!text) return '';
  return text
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/ـ/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\u0600-\u06FFa-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .split(' ')
    .map(w => (w.length > 3 && w.startsWith('ال') ? w.slice(2) : w))
    .join(' ')
    .trim();
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const rooms = new Map();

function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(10000 + Math.random() * 90000));
  } while (rooms.has(code));
  return code;
}

function buildAutoGroups(submissions) {
  const map = new Map();
  let gid = 1;
  submissions.forEach(sub => {
    const key = sub.normalized || sub.answer;
    if (!map.has(key)) {
      map.set(key, { id: gid++, label: sub.answer, items: [] });
    }
    map.get(key).items.push({
      playerId: sub.playerId,
      playerName: sub.playerName,
      color: sub.color,
      answer: sub.answer,
      wager: sub.wager
    });
  });
  return Array.from(map.values()).sort((a, b) => b.items.length - a.items.length);
}

function getWinningGroupIds(room) {
  if (room.mode === 'unique') {
    return room.groups.filter(g => g.items.length === 1).map(g => g.id);
  }
  // Mode: فاهمني — أكبر مجموعة متشابهة (2+ لاعبين) تاخذ نقاطها، وإن تعادلت أكبر مجموعتين كلاهما يربح
  const matched = room.groups.filter(g => g.items.length >= 2);
  if (matched.length === 0) return [];
  const maxSize = Math.max(...matched.map(g => g.items.length));
  return matched.filter(g => g.items.length === maxSize).map(g => g.id);
}

function serializeRoom(room) {
  return {
    code: room.code,
    mode: room.mode, // 'match' (فاهمني) | 'unique' (ماحد مثلي)
    totalRounds: room.totalRounds,
    timerSeconds: room.timerSeconds,
    currentRound: room.currentRound,
    phase: room.phase, // 'lobby' | 'question' | 'reveal' | 'standings' | 'final'
    question: room.roundQuestions[room.currentRound - 1] || '',
    deadlineTs: room.deadlineTs,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      color: p.color,
      score: p.score,
      matchesCount: p.matchesCount,
      bestWager: p.bestWager,
      lastDelta: p.lastDelta,
      usedWagers: p.usedWagers,
      submitted: room.submissions.some(s => s.playerId === p.id),
      connected: p.connected
    })),
    submittedCount: room.submissions.length,
    groups: room.phase === 'reveal' || room.phase === 'standings' || room.phase === 'final' ? room.groups : [],
    winningGroupIds: room.phase === 'reveal' ? getWinningGroupIds(room) : [],
    totalQuestionsAvailable: QUESTIONS.length
  };
}

function emitRoomState(room) {
  io.to(room.code).emit('room:state', serializeRoom(room));
}

app.get('/api/qr', async (req, res) => {
  try {
    const url = req.query.url || '';
    const dataUrl = await QRCode.toDataURL(url, {
      margin: 1,
      width: 240,
      color: { dark: '#240B2E', light: '#FFF8E6' }
    });
    res.json({ dataUrl });
  } catch (err) {
    res.status(500).json({ error: 'QR generation failed' });
  }
});

app.get('/api/base-url', (req, res) => {
  res.json({ baseUrl: getLocalBaseUrl(req) });
});

io.on('connection', (socket) => {
  socket.on('host:create', ({ mode = 'match', totalRounds = 15, timerSeconds = 45 } = {}, cb) => {
    const code = generateRoomCode();
    const firstClassic = QUESTIONS[0];
    const rest = shuffle(QUESTIONS.slice(1));
    const room = {
      code,
      hostSocketId: socket.id,
      mode: mode === 'unique' ? 'unique' : 'match',
      totalRounds: [10, 15, 20].includes(Number(totalRounds)) ? Number(totalRounds) : 15,
      timerSeconds: [0, 30, 45, 60, 90].includes(Number(timerSeconds)) ? Number(timerSeconds) : 45,
      currentRound: 1,
      phase: 'lobby',
      roundQuestions: [firstClassic, ...rest].slice(0, Number(totalRounds) || 15),
      players: [],
      submissions: [],
      groups: [],
      deadlineTs: null,
      timerHandle: null,
      roundCommitted: false
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.isHost = true;
    cb?.({ ok: true, code, state: serializeRoom(room) });
  });

  socket.on('player:join', ({ code, name } = {}, cb) => {
    const cleanCode = String(code || '').trim();
    const cleanName = String(name || '').trim().slice(0, 18);
    const room = rooms.get(cleanCode);
    if (!room) return cb?.({ ok: false, error: 'رمز الغرفة غير موجود' });
    if (!cleanName) return cb?.({ ok: false, error: 'اكتب اسمك أولاً' });

    // Reconnect existing player by name
    const existing = room.players.find(p => normalizeArabic(p.name) === normalizeArabic(cleanName));
    if (existing) {
      existing.socketId = socket.id;
      existing.connected = true;
      socket.join(cleanCode);
      socket.data.roomCode = cleanCode;
      socket.data.playerId = existing.id;
      emitRoomState(room);
      return cb?.({ ok: true, playerId: existing.id, state: serializeRoom(room) });
    }

    if (room.players.length >= 20) return cb?.({ ok: false, error: 'الغرفة مكتملة (20 لاعب)' });
    if (room.phase !== 'lobby') return cb?.({ ok: false, error: 'اللعبة بدأت بالفعل' });

    const player = {
      id: `p_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      socketId: socket.id,
      name: cleanName,
      color: AVATAR_COLORS[room.players.length % AVATAR_COLORS.length],
      score: 0,
      matchesCount: 0,
      bestWager: 0,
      lastDelta: 0,
      usedWagers: [],
      connected: true
    };
    room.players.push(player);
    socket.join(cleanCode);
    socket.data.roomCode = cleanCode;
    socket.data.playerId = player.id;
    emitRoomState(room);
    cb?.({ ok: true, playerId: player.id, state: serializeRoom(room) });
  });

  socket.on('host:start-round', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost) return;
    if (room.players.length < 3) return;
    if (room.timerHandle) clearTimeout(room.timerHandle);

    room.submissions = [];
    room.groups = [];
    room.roundCommitted = false;
    room.phase = 'question';
    if (room.timerSeconds > 0) {
      room.deadlineTs = Date.now() + room.timerSeconds * 1000;
      room.timerHandle = setTimeout(() => {
        if (room.phase === 'question') {
          room.groups = buildAutoGroups(room.submissions);
          room.phase = 'reveal';
          room.deadlineTs = null;
          emitRoomState(room);
        }
      }, room.timerSeconds * 1000);
    } else {
      room.deadlineTs = null;
    }
    emitRoomState(room);
  });

  socket.on('player:submit', ({ answer, wager } = {}, cb) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'question') return cb?.({ ok: false, error: 'انتهى وقت الإجابة' });
    const player = room.players.find(p => p.id === socket.data.playerId);
    if (!player) return cb?.({ ok: false, error: 'اللاعب غير موجود' });
    if (room.submissions.some(s => s.playerId === player.id)) {
      return cb?.({ ok: false, error: 'تم تثبيت إجابتك مسبقاً' });
    }
    const numWager = Number(wager);
    if (!Number.isInteger(numWager) || numWager < 1 || numWager > room.totalRounds) {
      return cb?.({ ok: false, error: `اختر رقم رهان من 1 إلى ${room.totalRounds}` });
    }
    if (player.usedWagers.includes(numWager)) {
      return cb?.({ ok: false, error: 'هذا الرقم احترق واستخدمته في جولة سابقة' });
    }
    const cleanAnswer = String(answer || '').trim().slice(0, 40);
    if (!cleanAnswer) return cb?.({ ok: false, error: 'اكتب إجابتك أولاً' });

    // Burn the wager token regardless of win or loss
    player.usedWagers.push(numWager);
    room.submissions.push({
      playerId: player.id,
      playerName: player.name,
      color: player.color,
      answer: cleanAnswer,
      normalized: normalizeArabic(cleanAnswer),
      wager: numWager
    });

    if (room.submissions.length >= room.players.length) {
      if (room.timerHandle) clearTimeout(room.timerHandle);
      room.groups = buildAutoGroups(room.submissions);
      room.phase = 'reveal';
      room.deadlineTs = null;
    }
    emitRoomState(room);
    cb?.({ ok: true });
  });

  socket.on('host:force-reveal', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost || room.phase !== 'question') return;
    if (room.timerHandle) clearTimeout(room.timerHandle);
    room.groups = buildAutoGroups(room.submissions);
    room.phase = 'reveal';
    room.deadlineTs = null;
    emitRoomState(room);
  });

  socket.on('host:merge-groups', ({ sourceId, targetId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost || room.phase !== 'reveal') return;
    const sIdx = room.groups.findIndex(g => g.id === sourceId);
    const target = room.groups.find(g => g.id === targetId);
    if (sIdx === -1 || !target || sourceId === targetId) return;
    target.items.push(...room.groups[sIdx].items);
    room.groups.splice(sIdx, 1);
    room.groups.sort((a, b) => b.items.length - a.items.length);
    emitRoomState(room);
  });

  socket.on('host:split-item', ({ groupId, playerId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost || room.phase !== 'reveal') return;
    const group = room.groups.find(g => g.id === groupId);
    if (!group || group.items.length <= 1) return;
    const idx = group.items.findIndex(i => i.playerId === playerId);
    if (idx === -1) return;
    const [item] = group.items.splice(idx, 1);
    const maxId = Math.max(0, ...room.groups.map(g => g.id));
    room.groups.push({ id: maxId + 1, label: item.answer, items: [item] });
    room.groups.sort((a, b) => b.items.length - a.items.length);
    emitRoomState(room);
  });

  socket.on('host:commit-round', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost || room.phase !== 'reveal') return;
    if (!room.roundCommitted) {
      const winners = new Set(getWinningGroupIds(room));
      room.players.forEach(p => { p.lastDelta = 0; });
      room.groups.forEach(group => {
        if (winners.has(group.id)) {
          group.items.forEach(item => {
            const p = room.players.find(pl => pl.id === item.playerId);
            if (p) {
              p.score += item.wager;
              p.lastDelta = item.wager;
              p.matchesCount += 1;
              if (item.wager > p.bestWager) p.bestWager = item.wager;
            }
          });
        }
      });
      room.roundCommitted = true;
    }
    if (room.currentRound >= room.totalRounds) {
      room.phase = 'final';
    } else {
      room.phase = 'standings';
    }
    emitRoomState(room);
  });

  socket.on('host:next-round', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost || room.phase !== 'standings') return;
    room.currentRound += 1;
    room.submissions = [];
    room.groups = [];
    room.roundCommitted = false;
    room.phase = 'question';
    if (room.timerSeconds > 0) {
      room.deadlineTs = Date.now() + room.timerSeconds * 1000;
      room.timerHandle = setTimeout(() => {
        if (room.phase === 'question') {
          room.groups = buildAutoGroups(room.submissions);
          room.phase = 'reveal';
          room.deadlineTs = null;
          emitRoomState(room);
        }
      }, room.timerSeconds * 1000);
    }
    emitRoomState(room);
  });

  socket.on('host:play-again', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !socket.data.isHost) return;
    room.currentRound = 1;
    room.roundQuestions = shuffle(QUESTIONS).slice(0, room.totalRounds);
    room.submissions = [];
    room.groups = [];
    room.roundCommitted = false;
    room.players.forEach(p => {
      p.score = 0;
      p.matchesCount = 0;
      p.bestWager = 0;
      p.lastDelta = 0;
      p.usedWagers = [];
    });
    room.phase = 'lobby';
    emitRoomState(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (socket.data.playerId) {
      const p = room.players.find(pl => pl.id === socket.data.playerId);
      if (p) {
        p.connected = false;
        emitRoomState(room);
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 لعبة «أنت فاهمني؟» تعمل الآن على المنفذ ${PORT}`);
  console.log(`📺 افتح شاشة العرض: http://localhost:${PORT}\n`);
});
