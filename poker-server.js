// poker-server.js — Picture Poker online (separate from your existing server.js)
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3001;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// ---- Matchmaking & Rooms ----
let queue = [];                 // waiting socket IDs
const rooms = new Map();        // roomId -> room state

// Card ranks (0..5) mapped to emojis on the client
const RANKS = [0,1,2,3,4,5];
const COPIES_PER_RANK = 8;      // many copies so "five of a kind" is possible
const HAND_SIZE = 5;
const MAX_DRAWS = 2;

function makeDeck() {
  const deck = [];
  for (const r of RANKS) {
    for (let i = 0; i < COPIES_PER_RANK; i++) deck.push(r);
  }
  // shuffle Fisher–Yates
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function newRoundState(room) {
  room.deck = makeDeck();
  for (const pid of room.players) {
    room.hands[pid] = room.deck.splice(0, HAND_SIZE);
    room.drawsLeft[pid] = MAX_DRAWS;
    room.ready[pid] = false;
    room.hold[pid] = [false, false, false, false, false];
  }
  room.phase = "swap";
  room.result = null; // { winner: pid|"tie", ranks: {pid: evalInfo}, handsSnapshot: {...} }
}

function createRoom(p1, p2) {
  const roomId = `room-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
  const room = {
    id: roomId,
    players: [p1, p2],
    deck: [],
    hands: {},            // pid -> [ranks]
    drawsLeft: {},        // pid -> number
    ready: {},            // pid -> boolean
    hold: {},             // pid -> [bool x5]
    phase: "swap",
    result: null
  };
  rooms.set(roomId, room);
  [p1, p2].forEach(pid => io.sockets.sockets.get(pid)?.join(roomId));
  newRoundState(room);
  sendMatchFound(room);
  broadcastState(room);
  return room;
}

function opponentOf(room, pid) {
  return room.players[0] === pid ? room.players[1] : room.players[0];
}

function findRoomByPlayer(pid) {
  for (const room of rooms.values()) {
    if (room.players.includes(pid)) return room;
  }
  return null;
}

// ---- Hand evaluation ----
function evalHand(hand) {
  // hand: [rank,...] length=5
  const counts = new Map();
  for (const r of hand) counts.set(r, (counts.get(r) || 0) + 1);
  // make array like [{r,count},...] sorted by (count desc, r desc)
  const arr = Array.from(counts.entries()).map(([r, c]) => ({ r, c }));
  arr.sort((a,b) => b.c - a.c || b.r - a.r);

  // primary rank category score
  // 7: five-kind, 6: four-kind, 5: full house, 4: three-kind, 3: two-pair, 2: one-pair, 1: high
  let cat = 1;
  if (arr[0].c === 5) cat = 7;
  else if (arr[0].c === 4) cat = 6;
  else if (arr[0].c === 3 && arr[1]?.c === 2) cat = 5;
  else if (arr[0].c === 3) cat = 4;
  else if (arr[0].c === 2 && arr[1]?.c === 2) cat = 3;
  else if (arr[0].c === 2) cat = 2;

  // tiebreaker: flatten [count, rank] pairs by sorted order
  const tiebreak = arr.flatMap(x => [x.c, x.r]);
  return { cat, tiebreak };
}

function compareEval(a, b) {
  if (a.cat !== b.cat) return Math.sign(a.cat - b.cat);
  const len = Math.max(a.tiebreak.length, b.tiebreak.length);
  for (let i = 0; i < len; i++) {
    const av = a.tiebreak[i] ?? -1, bv = b.tiebreak[i] ?? -1;
    if (av !== bv) return Math.sign(av - bv);
  }
  return 0;
}

// ---- Emit helpers ----
function sendMatchFound(room) {
  room.players.forEach((pid, idx) => {
    const opp = opponentOf(room, pid);
    io.to(pid).emit("matchFound", {
      roomId: room.id,
      seat: idx,
      you: { id: pid, name: io.sockets.sockets.get(pid)?.data?.name || `Player${pid.slice(0,4)}` },
      opp: { id: opp, name: io.sockets.sockets.get(opp)?.data?.name || `Player${opp.slice(0,4)}` }
    });
  });
}

function personalView(room, pid) {
  const opp = opponentOf(room, pid);
  const phase = room.phase;
  const showOpp = phase === "showdown" || phase === "result";
  return {
    roomId: room.id,
    phase,
    you: {
      id: pid,
      hand: room.hands[pid],
      hold: room.hold[pid],
      drawsLeft: room.drawsLeft[pid],
      ready: room.ready[pid],
      name: io.sockets.sockets.get(pid)?.data?.name || `Player${pid.slice(0,4)}`
    },
    opp: {
      id: opp,
      hand: showOpp ? room.hands[opp] : null,
      drawsLeft: room.drawsLeft[opp],
      ready: room.ready[opp],
      name: io.sockets.sockets.get(opp)?.data?.name || `Player${opp.slice(0,4)}`
    },
    result: room.result
  };
}

function broadcastState(room) {
  for (const pid of room.players) {
    io.to(pid).emit("state", personalView(room, pid));
  }
}

function tryShowdown(room) {
  if (room.phase !== "swap") return;
  const allReady = room.players.every(pid => room.ready[pid] || room.drawsLeft[pid] === 0);
  if (!allReady) return;

  room.phase = "showdown";
  const pA = room.players[0], pB = room.players[1];
  const evalA = evalHand(room.hands[pA]);
  const evalB = evalHand(room.hands[pB]);
  const cmp = compareEval(evalA, evalB);

  let winner = "tie";
  if (cmp > 0) winner = pA;
  else if (cmp < 0) winner = pB;

  room.result = {
    winner,
    ranks: { [pA]: evalA, [pB]: evalB },
    handsSnapshot: { [pA]: room.hands[pA], [pB]: room.hands[pB] }
  };
  room.phase = "result";
  broadcastState(room);
}

// ---- Socket handlers ----
io.on("connection", (socket) => {
  socket.data.name = null;

  socket.on("joinQueue", ({ name }) => {
    if (name && typeof name === "string") socket.data.name = name.slice(0, 24);
    if (!queue.includes(socket.id)) queue.push(socket.id);

    // pair up if possible
    while (queue.length >= 2) {
      const p1 = queue.shift();
      const p2 = queue.shift();
      if (io.sockets.sockets.get(p1) && io.sockets.sockets.get(p2)) {
        createRoom(p1, p2);
      }
    }
  });

  socket.on("leaveQueue", () => {
    queue = queue.filter(id => id !== socket.id);
  });

  socket.on("swapRequest", ({ hold }) => {
    const room = findRoomByPlayer(socket.id);
    if (!room || room.phase !== "swap") return;
    if (!Array.isArray(hold) || hold.length !== HAND_SIZE) return;
    const pid = socket.id;
    if (room.drawsLeft[pid] <= 0) return;

    // apply hold mask
    room.hold[pid] = hold.slice(0, HAND_SIZE);
    for (let i = 0; i < HAND_SIZE; i++) {
      if (!hold[i]) {
        room.hands[pid][i] = room.deck.shift();
      }
    }
    room.drawsLeft[pid] -= 1;

    // auto-ready if no draws left
    if (room.drawsLeft[pid] <= 0) {
      room.ready[pid] = true;
    }

    broadcastState(room);
    tryShowdown(room);
  });

  socket.on("stay", () => {
    const room = findRoomByPlayer(socket.id);
    if (!room || room.phase !== "swap") return;
    room.ready[socket.id] = true;
    broadcastState(room);
    tryShowdown(room);
  });

  socket.on("rematch", () => {
    const room = findRoomByPlayer(socket.id);
    if (!room || room.phase !== "result") return;
    // both need to ask rematch → simplest: if both flagged ready again
    room.ready[socket.id] = true;
    const both = room.players.every(pid => room.ready[pid]);
    if (both) newRoundState(room);
    broadcastState(room);
  });

  socket.on("disconnect", () => {
    // remove from queue if queued
    queue = queue.filter(id => id !== socket.id);

    const room = findRoomByPlayer(socket.id);
    if (!room) return;

    const survivor = opponentOf(room, socket.id);
    // notify survivor and destroy room
    if (io.sockets.sockets.get(survivor)) {
      io.to(survivor).emit("opponentLeft");
      io.sockets.sockets.get(survivor).leave(room.id);
    }
    rooms.delete(room.id);
  });
});

server.listen(PORT, () => {
  console.log(`Picture Poker server listening on :${PORT}`);
});
