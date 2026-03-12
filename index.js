const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { dealCards, getValidPlays, evaluateTrick } = require('./gameLogic');
const { recordMatchResult, PENALTY_SEQUENCE } = require('./db');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3001;

// In-memory state
// rooms[roomId] = {
//   id: String,
//   host: String (socketId),
//   players: [{ id, name, socketId, connected, cardCount }],
//   state: 'waiting' | 'playing' | 'finished',
//   hands: { [playerId]: Card[] },
//   currentTrick: [{ playerId, card }],
//   leadSuit: String | null,
//   currentTurnId: String,
//   isFirstRound: Boolean,
//   safePlayers: String[],
//   penalties: { [playerId]: ['A♠', ...] }
// }
const rooms = {};

// Map socket id to room id for easy lookup on disconnect
const socketRoomMap = {};

function getPublicRoomState(room) {
  if (!room) return null;
  return {
    id: room.id,
    host: room.host,
    state: room.state,
    players: room.players.map(p => ({
      ...p,
      cardCount: room.hands && room.hands[p.id] ? room.hands[p.id].length : 0,
      isSafe: room.safePlayers ? room.safePlayers.includes(p.id) : false
    })),
    currentTrick: room.currentTrick,
    leadSuit: room.leadSuit,
    currentTurnId: room.currentTurnId,
    safePlayers: room.safePlayers,
    penalties: room.penalties
  };
}

io.on('connection', (socket) => {
  console.log(`User connected: ${socket.id}`);

  socket.on('create_room', ({ playerName, playerId }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    
    rooms[roomId] = {
      id: roomId,
      host: playerId,
      players: [{ id: playerId, name: playerName, socketId: socket.id, connected: true }],
      state: 'waiting',
      hands: {},
      currentTrick: [],
      leadSuit: null,
      currentTurnId: null,
      isFirstRound: true,
      safePlayers: [],
      penalties: {}
    };

    socket.join(roomId);
    socketRoomMap[socket.id] = roomId;
    
    socket.emit('room_created', { roomId, player: rooms[roomId].players[0] });
    io.to(roomId).emit('room_update', getPublicRoomState(rooms[roomId]));
  });

  socket.on('join_room', ({ roomId, playerName, playerId }) => {
    const room = rooms[roomId];
    if (!room) {
      return socket.emit('error', { message: 'Room not found' });
    }
    
    if (room.state !== 'waiting') {
      // Allow rejoin if disconnected
      const existing = room.players.find(p => p.id === playerId);
      if (existing) {
        existing.socketId = socket.id;
        existing.connected = true;
        socket.join(roomId);
        socketRoomMap[socket.id] = roomId;
        socket.emit('game_rejoined', { hand: room.hands[playerId] });
        io.to(roomId).emit('room_update', getPublicRoomState(room));
        return;
      }
      return socket.emit('error', { message: 'Game already in progress' });
    }

    if (room.players.length >= 10) {
      return socket.emit('error', { message: 'Room full' });
    }

    const existing = room.players.find(p => p.id === playerId);
    if (!existing) {
      room.players.push({ id: playerId, name: playerName, socketId: socket.id, connected: true });
    } else {
      existing.socketId = socket.id;
      existing.connected = true;
    }

    socket.join(roomId);
    socketRoomMap[socket.id] = roomId;
    
    socket.emit('joined_room', { roomId });
    io.to(roomId).emit('room_update', getPublicRoomState(room));
  });

  socket.on('start_game', ({ roomId, playerId }) => {
    const room = rooms[roomId];
    if (!room) return;
    if (room.host !== playerId) return;
    if (room.players.length < 2) return socket.emit('error', { message: 'Need at least 2 players' });

    // Deal cards
    const { hands, startingPlayerId } = dealCards(room.players, room.penalties);
    
    room.state = 'playing';
    room.hands = hands;
    room.currentTurnId = startingPlayerId;
    room.isFirstRound = true;
    room.currentTrick = [];
    room.safePlayers = [];
    room.leadSuit = null;

    // Send private hands to each player
    room.players.forEach(p => {
      io.to(p.socketId).emit('deal_cards', { hand: hands[p.id] });
    });

    io.to(roomId).emit('game_started');
    io.to(roomId).emit('room_update', getPublicRoomState(room));
  });

  socket.on('play_card', ({ roomId, playerId, card }) => {
    const room = rooms[roomId];
    if (!room || room.state !== 'playing') return;
    if (room.currentTurnId !== playerId) return socket.emit('error', { message: 'Not your turn' });

    const hand = room.hands[playerId];
    if (!hand) return;

    // Validate play
    const validPlays = getValidPlays(hand, room.currentTrick, room.isFirstRound);
    const isValid = validPlays.find(c => c.code === card.code);
    
    if (!isValid) {
      return socket.emit('error', { message: 'Invalid play. Must follow suit if possible or start with A♠.' });
    }

    // Remove from hand
    room.hands[playerId] = hand.filter(c => c.code !== card.code);
    
    if (room.currentTrick.length === 0) {
      room.leadSuit = card.suit;
    }

    room.currentTrick.push({ playerId, card });
    
    const activePlayers = room.players.filter(p => !room.safePlayers.includes(p.id));

    // Check if player is now safe
    if (room.hands[playerId].length === 0) {
      room.safePlayers.push(playerId);
      io.to(roomId).emit('player_safe', { playerId });
    }

    // If trick is full (everyone not safe has played)
    // Wait, some players might be safe, so trick size is activePlayers.length before this play?
    // Actually, players who are safe don't participate in tricks.
    // The number of cards in a complete trick = number of active players AT THE START of the trick.
    // So if a player became safe DURING this trick, they still played a card in this trick.
    // The active players for THIS trick is the number of players who had cards when the trick started.
    // Let's use `expectedTrickSize`.
    if (!room.expectedTrickSize) {
       room.expectedTrickSize = activePlayers.length + (room.hands[playerId].length === 0 ? 1 : 0);
    }
    
    if (room.hands[playerId].length === 0) {
       // Player just became safe, but we already added them to safePlayers.
       // The expectedTrickSize remains the same for *this* trick.
    }

    if (room.currentTrick.length === room.expectedTrickSize || (room.currentTrick.length > 1 && evaluateTrick(room.currentTrick).isHit)) {
      // Trick complete OR Trick hit (broken suit)
      const trickResult = evaluateTrick(room.currentTrick);
      const winnerId = trickResult.winnerId;  // Person who takes the trick (or gets the hit)
      
      io.to(roomId).emit('trick_complete', { trick: room.currentTrick, winnerId, isHit: trickResult.isHit });
      
      // If it's a hit, the leading high card takes everything played so far
      if (trickResult.isHit) {
         const cardsToTake = room.currentTrick.map(p => p.card);
         if (!room.hands[winnerId]) room.hands[winnerId] = [];
         room.hands[winnerId].push(...cardsToTake);
         
         // If winner was safe, they just got cards back so they are NOT safe anymore!
         if (room.safePlayers.includes(winnerId)) {
           room.safePlayers = room.safePlayers.filter(id => id !== winnerId);
         }
         
         // Send the updated hand to the person who took the hit
         const hitTaker = room.players.find(p => p.id === winnerId);
         if (hitTaker) {
            io.to(hitTaker.socketId).emit('deal_cards', { hand: room.hands[winnerId] });
         }
      }

      // Delay clearing the trick state so the frontend can visibly show the completed trick
      setTimeout(() => {
        room.isFirstRound = false;
        room.currentTrick = [];
        room.leadSuit = null;
        room.expectedTrickSize = null;

        // Determine next turn: Winner, or if winner is safe, the next active player
        let nextTurn = winnerId;
        if (room.safePlayers.includes(winnerId)) {
          // Find next active player after winner
          const wIdx = room.players.findIndex(p => p.id === winnerId);
          for (let i = 1; i < room.players.length; i++) {
            const idx = (wIdx + i) % room.players.length;
            const pId = room.players[idx].id;
            if (!room.safePlayers.includes(pId)) {
              nextTurn = pId;
              break;
            }
          }
        }
        room.currentTurnId = nextTurn;

        // Check for Donkey (only 1 player not safe)
        if (room.players.length - room.safePlayers.length <= 1) {
          const donkeyPlayer = room.players.find(p => !room.safePlayers.includes(p.id));
          if (donkeyPlayer) {
            room.state = 'finished';
            
            if (!room.penalties) room.penalties = {};
            
            // Clear penalties for safe players
            room.safePlayers.forEach(pid => {
               delete room.penalties[pid];
            });
            
            // Determine the next purely in-memory penalty for the donkey (so local games work without DB)
            let currentPenaltyLevel = 0;
            if (room.penalties[donkeyPlayer.id]) {
               currentPenaltyLevel = room.penalties[donkeyPlayer.id].length;
            }
            
            const nextLevel = Math.min(currentPenaltyLevel, PENALTY_SEQUENCE.length - 1);
            room.penalties[donkeyPlayer.id] = PENALTY_SEQUENCE[nextLevel];

            io.to(roomId).emit('game_over', { 
              donkeyId: donkeyPlayer.id, 
              safePlayers: room.safePlayers 
            });
            
            // Attempt to record to Supabase DB if configured
            recordMatchResult(roomId, donkeyPlayer.id, room.safePlayers).catch(e => console.error("DB Error:", e));
          }
        } 
        
        io.to(roomId).emit('room_update', getPublicRoomState(room));
      }, 2000); // 2 second delay to show the completed trick
      
      // Temporarily mark the turn as null to prevent anyone playing while the trick animation finishes
      room.currentTurnId = null;
      io.to(roomId).emit('room_update', getPublicRoomState(room));

    } else {
      // Move to next active player
      const currentIdx = room.players.findIndex(p => p.id === playerId);
      let nextTurn = null;
      for (let i = 1; i < room.players.length; i++) {
        const idx = (currentIdx + i) % room.players.length;
        const pId = room.players[idx].id;
        if (!room.safePlayers.includes(pId) || (room.safePlayers.includes(pId) && room.hands[pId].length > 0)) {
          // If they just became safe they might have 0 cards and we shouldn't ask them to play
           if (room.hands[pId].length > 0) {
             nextTurn = pId;
             break;
           }
        }
      }
      room.currentTurnId = nextTurn;
      
      // Broadcast public state for non-completed tricks immediately
      io.to(roomId).emit('room_update', getPublicRoomState(room));
    }

    // Send updated hand to the player who played
    io.to(socket.id).emit('deal_cards', { hand: room.hands[playerId] });
    
    // Broadcast public state
    if (room.state === 'playing') {
      io.to(roomId).emit('room_update', getPublicRoomState(room));
    }
  });

  socket.on('disconnect', () => {
    console.log(`User disconnected: ${socket.id}`);
    const roomId = socketRoomMap[socket.id];
    if (roomId && rooms[roomId]) {
      const room = rooms[roomId];
      const player = room.players.find(p => p.socketId === socket.id);
      if (player) {
         player.connected = false;
         io.to(roomId).emit('room_update', getPublicRoomState(room));
      }
    }
    delete socketRoomMap[socket.id];
  });
});

server.listen(PORT, () => {
  console.log(`Socket.io server running on port ${PORT}`);
});
