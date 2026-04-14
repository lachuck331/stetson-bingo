const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// Load bingo items
const { items: BINGO_ITEMS } = JSON.parse(fs.readFileSync('./cards.json', 'utf8'));

// Game rooms: roomCode -> { players, gameState, votes, started }
const rooms = {};

function generateRoomCode() {
    return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function generateCard() {
    // 5x5 bingo card = 25 items, center is FREE
    const shuffled = shuffleArray(BINGO_ITEMS).slice(0, 24);
    // Insert FREE in the middle (index 12)
    shuffled.splice(12, 0, 'FREE');
    return shuffled;
}

function checkBingo(marked) {
    // marked is an array of 25 booleans (5x5)
    const size = 5;

    // Check rows
    for (let r = 0; r < size; r++) {
        if ([0, 1, 2, 3, 4].every(c => marked[r * size + c])) return true;
    }
    // Check columns
    for (let c = 0; c < size; c++) {
        if ([0, 1, 2, 3, 4].every(r => marked[r * size + c])) return true;
    }
    // Check diagonals
    if ([0, 6, 12, 18, 24].every(i => marked[i])) return true;
    if ([4, 8, 12, 16, 20].every(i => marked[i])) return true;

    return false;
}

function getRoomPublicState(room) {
    return {
        players: room.players.map(p => ({
            id: p.id,
            username: p.username,
            isHost: p.isHost,
            markedCount: p.marked ? p.marked.filter(Boolean).length : 0,
            hasBingo: p.hasBingo || false,
        })),
        started: room.started,
        winner: room.winner || null,
        pendingVote: room.pendingVote || null,
    };
}

io.on('connection', (socket) => {
    console.log(`Socket connected: ${socket.id}`);

    // Create room
    socket.on('create-room', ({ username }) => {
        let code;
        do { code = generateRoomCode(); } while (rooms[code]);

        rooms[code] = {
            code,
            players: [],
            started: false,
            winner: null,
            pendingVote: null,
        };

        const player = {
            id: socket.id,
            username,
            isHost: true,
            card: null,
            marked: null,
            hasBingo: false,
        };
        rooms[code].players.push(player);
        socket.join(code);
        socket.roomCode = code;

        socket.emit('room-joined', { roomCode: code, playerId: socket.id, isHost: true });
        io.to(code).emit('room-state', getRoomPublicState(rooms[code]));
        console.log(`Room ${code} created by ${username}`);
    });

    // Join room
    socket.on('join-room', ({ username, roomCode }) => {
        const code = roomCode.toUpperCase();
        const room = rooms[code];

        if (!room) {
            socket.emit('error', { message: 'Room not found. Check the code and try again.' });
            return;
        }
        if (room.started) {
            socket.emit('error', { message: 'Game already in progress.' });
            return;
        }
        if (room.players.find(p => p.username.toLowerCase() === username.toLowerCase())) {
            socket.emit('error', { message: 'Username already taken in this room.' });
            return;
        }

        const player = {
            id: socket.id,
            username,
            isHost: false,
            card: null,
            marked: null,
            hasBingo: false,
        };
        room.players.push(player);
        socket.join(code);
        socket.roomCode = code;

        socket.emit('room-joined', { roomCode: code, playerId: socket.id, isHost: false });
        io.to(code).emit('room-state', getRoomPublicState(room));
        console.log(`${username} joined room ${code}`);
    });

    // Start game (host only)
    socket.on('start-game', () => {
        const room = rooms[socket.roomCode];
        if (!room) return;

        const player = room.players.find(p => p.id === socket.id);
        if (!player || !player.isHost) return;
        if (room.players.length < 2) {
            socket.emit('error', { message: 'Need at least 2 players to start.' });
            return;
        }

        // Give each player a card
        room.players.forEach(p => {
            p.card = generateCard();
            p.marked = new Array(25).fill(false);
            p.marked[12] = true; // FREE square
            p.hasBingo = false;
        });
        room.started = true;
        room.winner = null;
        room.pendingVote = null;

        // Send each player their own card
        room.players.forEach(p => {
            io.to(p.id).emit('game-started', {
                card: p.card,
                marked: p.marked,
            });
        });

        io.to(room.code).emit('room-state', getRoomPublicState(room));
        console.log(`Game started in room ${room.code}`);
    });

    // Player marks a cell
    socket.on('mark-cell', ({ cellIndex }) => {
        const room = rooms[socket.roomCode];
        if (!room || !room.started || room.winner) return;
        if (room.pendingVote) {
            socket.emit('error', { message: 'Wait for the current vote to finish.' });
            return;
        }

        const player = room.players.find(p => p.id === socket.id);
        if (!player) return;
        if (cellIndex === 12) return; // FREE square always marked
        if (player.marked[cellIndex]) return; // Already marked

        const item = player.card[cellIndex];

        // Start a vote
        room.pendingVote = {
            requesterId: socket.id,
            requesterName: player.username,
            cellIndex,
            item,
            votes: {}, // socketId -> 'accept' | 'reject'
            startTime: Date.now(),
        };

        // Broadcast vote request to all OTHER players
        const otherPlayers = room.players.filter(p => p.id !== socket.id);
        const totalVoters = otherPlayers.length;

        room.pendingVote.totalVoters = totalVoters;

        io.to(room.code).emit('vote-started', {
            requesterId: socket.id,
            requesterName: player.username,
            cellIndex,
            item,
            totalVoters,
        });

        // If only 1 player (shouldn't happen but guard), auto-accept
        if (totalVoters === 0) {
            resolveVote(room);
        }

        console.log(`Vote started in ${room.code}: ${player.username} wants to mark "${item}"`);
    });

    // Player casts vote
    socket.on('cast-vote', ({ vote }) => {
        const room = rooms[socket.roomCode];
        if (!room || !room.pendingVote) return;

        const voter = room.players.find(p => p.id === socket.id);
        if (!voter) return;

        // Requester cannot vote
        if (socket.id === room.pendingVote.requesterId) return;

        // Already voted
        if (room.pendingVote.votes[socket.id] !== undefined) return;

        room.pendingVote.votes[socket.id] = vote;

        const voteCount = Object.keys(room.pendingVote.votes).length;
        const acceptCount = Object.values(room.pendingVote.votes).filter(v => v === 'accept').length;
        const rejectCount = Object.values(room.pendingVote.votes).filter(v => v === 'reject').length;

        io.to(room.code).emit('vote-update', {
            votes: voteCount,
            total: room.pendingVote.totalVoters,
            accepts: acceptCount,
            rejects: rejectCount,
        });

        console.log(`Vote in ${room.code}: ${voter.username} voted ${vote} (${voteCount}/${room.pendingVote.totalVoters})`);

        // Check if all have voted or majority already decided
        if (voteCount >= room.pendingVote.totalVoters) {
            resolveVote(room);
        } else {
            // Early majority: if remaining votes can't change outcome
            const remaining = room.pendingVote.totalVoters - voteCount;
            const majority = Math.floor(room.pendingVote.totalVoters / 2) + 1;
            if (acceptCount >= majority || rejectCount >= majority) {
                resolveVote(room);
            }
        }
    });

    function resolveVote(room) {
        if (!room.pendingVote) return;
        const { requesterId, requesterName, cellIndex, item, votes, totalVoters } = room.pendingVote;
        const acceptCount = Object.values(votes).filter(v => v === 'accept').length;
        const rejectCount = Object.values(votes).filter(v => v === 'reject').length;
        const majority = Math.floor(totalVoters / 2) + 1;
        const accepted = totalVoters === 0 || acceptCount >= majority;

        room.pendingVote = null;

        if (accepted) {
            // Mark the item on ALL players' boards who have it
            room.players.forEach(p => {
                const idx = p.card ? p.card.indexOf(item) : -1;
                if (idx !== -1 && !p.marked[idx]) {
                    p.marked[idx] = true;

                    const bingo = checkBingo(p.marked);
                    if (bingo && !room.winner) {
                        room.winner = p.username;
                        p.hasBingo = true;
                    }

                    // Send this player their updated card state
                    io.to(p.id).emit('cell-accepted', {
                        cellIndex: idx,
                        marked: p.marked,
                    });
                }
            });

            io.to(room.code).emit('vote-resolved', {
                accepted: true,
                requesterName,
                item,
                accepts: acceptCount,
                rejects: rejectCount,
                total: totalVoters,
            });

            if (room.winner) {
                io.to(room.code).emit('game-over', { winner: room.winner });
            }
        } else {
            io.to(room.code).emit('vote-resolved', {
                accepted: false,
                requesterName,
                item,
                accepts: acceptCount,
                rejects: rejectCount,
                total: totalVoters,
            });
        }

        io.to(room.code).emit('room-state', getRoomPublicState(room));
        console.log(`Vote resolved in ${room.code}: ${accepted ? 'ACCEPTED' : 'REJECTED'}`);
    }

    // Handle disconnect
    socket.on('disconnect', () => {
        const code = socket.roomCode;
        if (!code || !rooms[code]) return;

        const room = rooms[code];
        const playerIndex = room.players.findIndex(p => p.id === socket.id);
        if (playerIndex === -1) return;

        const player = room.players[playerIndex];
        console.log(`${player.username} disconnected from room ${code}`);

        // If there was a pending vote from this player, cancel it
        if (room.pendingVote && room.pendingVote.requesterId === socket.id) {
            room.pendingVote = null;
            io.to(code).emit('vote-cancelled', { reason: `${player.username} disconnected` });
        }

        // If they voted, handle it
        if (room.pendingVote && room.pendingVote.votes[socket.id] === undefined) {
            // Remove from voter pool
            room.pendingVote.totalVoters = Math.max(0, room.pendingVote.totalVoters - 1);
            const voteCount = Object.keys(room.pendingVote.votes).length;
            if (voteCount >= room.pendingVote.totalVoters && room.pendingVote.totalVoters > 0) {
                resolveVote(room);
            } else if (room.pendingVote.totalVoters === 0) {
                resolveVote(room);
            }
        }

        room.players.splice(playerIndex, 1);

        // If host leaves, assign new host
        if (player.isHost && room.players.length > 0) {
            room.players[0].isHost = true;
            io.to(room.players[0].id).emit('you-are-host');
        }

        // Clean up empty rooms
        if (room.players.length === 0) {
            delete rooms[code];
            console.log(`Room ${code} deleted (empty)`);
        } else {
            io.to(code).emit('player-left', { username: player.username });
            io.to(code).emit('room-state', getRoomPublicState(room));
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🎉 Bingo Night server running on http://localhost:${PORT}`);
});
