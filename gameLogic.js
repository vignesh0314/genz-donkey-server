module.exports = {
  createDeck,
  shuffle,
  dealCards,
  evaluateTrick,
  getValidPlays
};

const SUITS = ['♠', '♣', '♦', '♥'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

// Rank value for evaluating tricks
function getRankValue(rank) {
  return RANKS.indexOf(rank);
}

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, rank, code: `${rank}${suit}` });
    }
  }
  return deck;
}

function shuffle(deck) {
  const shuffled = [...deck];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// Deals cards based on number of players and their current penalties
// penalties: mapping of playerId -> array of card codes (e.g. ['A♠'])
function dealCards(players, penalties) {
  const fullDeck = createDeck();
  
  // Hand out penalty cards first
  const hands = {};
  players.forEach(p => hands[p.id] = []);
  
  const remainingDeck = [];
  const allocatedPenalties = [];
  
  // Extract and assign penalty cards
  Object.keys(penalties).forEach(playerId => {
    penalties[playerId].forEach(cardCode => {
      const card = fullDeck.find(c => c.code === cardCode);
      if (card && Object.keys(hands).includes(playerId)) {
        hands[playerId].push(card);
        allocatedPenalties.push(cardCode);
      }
    });
  });
  
  // Collect remaining cards
  fullDeck.forEach(card => {
    if (!allocatedPenalties.includes(card.code)) {
      remainingDeck.push(card);
    }
  });
  
  const shuffled = shuffle(remainingDeck);
  
  // Distribute remaining cards to all players in rotation
  let currentPlayerIdx = 0;
  while (shuffled.length > 0) {
    hands[players[currentPlayerIdx].id].push(shuffled.pop());
    currentPlayerIdx = (currentPlayerIdx + 1) % players.length;
  }
  
  // Determine who starts (holder of A♠)
  let startingPlayerId = players[0].id;
  for (const playerId in hands) {
    if (hands[playerId].find(c => c.code === 'A♠')) {
      startingPlayerId = playerId;
      break;
    }
  }
  
  return { hands, startingPlayerId };
}

// Check what cards a player can legally play
function getValidPlays(hand, currentTrick, isFirstRound) {
  if (isFirstRound && currentTrick.length === 0) {
    // Very first card of the match MUST be A♠
    const aceSpades = hand.find(c => c.code === 'A♠');
    if (aceSpades) return [aceSpades];
  }
  
  if (currentTrick.length === 0) {
    // Lead player can play any card
    return [...hand];
  }
  
  const leadSuit = currentTrick[0].card.suit;
  const cardsInSuit = hand.filter(c => c.suit === leadSuit);
  
  if (cardsInSuit.length > 0) {
    // Must follow suit
    return cardsInSuit;
  }
  
  // Can't follow suit, can play anything
  return [...hand];
}

// Evaluates a completed trick (or trick in progress if needed, but usually completed)
// trick: array of { playerId, card }
function evaluateTrick(trick) {
  if (trick.length === 0) return null;
  
  const leadSuit = trick[0].card.suit;
  let highestLeadPlay = trick[0];
  let hitPlay = null;
  
  for (let i = 1; i < trick.length; i++) {
    const play = trick[i];
    
    if (play.card.suit === leadSuit) {
      if (getRankValue(play.card.rank) > getRankValue(highestLeadPlay.card.rank)) {
         highestLeadPlay = play;
      }
    } else {
      // Suit broken - this is a hit (Donkey rule)
      if (!hitPlay) {
         hitPlay = play;
      }
    }
  }
  
  // If there's a hit, the person who played the highest card of the LEAD suit has to pick up the cards
  if (hitPlay) {
    return {
      winnerId: highestLeadPlay.playerId, // Highest lead suit holder gets the hit (cards added to hand)
      isHit: true,
      hitCard: hitPlay.card,
      hitPlayerId: hitPlay.playerId // Player who broke the suit
    };
  }
  
  // Normal trick win (highest lead suit wins the trick and gets to lead next)
  return {
    winnerId: highestLeadPlay.playerId,
    isHit: false
  };
}
