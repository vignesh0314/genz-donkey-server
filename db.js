require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY; // or service_role key for backend

let supabase = null;
if (supabaseUrl && supabaseKey) {
  supabase = createClient(supabaseUrl, supabaseKey);
} else {
  console.warn("Supabase credentials not found in env. DB integration will be skipped.");
}

const PENALTY_SEQUENCE = [
  ['A♠'],
  ['A♠', 'A♣'],
  ['A♠', 'A♣', 'A♦'],
  ['A♠', 'A♣', 'A♦', 'A♥'] // Donkey Pro
];

async function recordMatchResult(roomId, donkeyId, safePlayers) {
  if (!supabase) return null;

  try {
    // 1. Fetch current donkey profile
    const { data: profile, error: fetchErr } = await supabase
      .from('profiles')
      .select('donkey_count, penalty_streak')
      .eq('id', donkeyId)
      .single();

    let newStreak = 1;
    let newDonkeyCount = 1;

    if (!fetchErr && profile) {
      newStreak = (profile.penalty_streak || 0) + 1;
      newDonkeyCount = (profile.donkey_count || 0) + 1;
    }

    // Determine penalty based on streak
    // Cap at 4th loss (index 3)
    const penaltyIndex = Math.min(newStreak - 1, PENALTY_SEQUENCE.length - 1);
    const assignedPenalty = PENALTY_SEQUENCE[penaltyIndex];

    // 2. Update Donkey profile 
    await supabase.from('profiles').upsert({
      id: donkeyId,
      donkey_count: newDonkeyCount,
      penalty_streak: newStreak
    });

    // 3. Reset streak for safe players
    for (const playerId of safePlayers) {
      await supabase.from('profiles').upsert({
        id: playerId,
        penalty_streak: 0
      });
    }

    // 4. Record match history
    await supabase.from('match_history').insert({
      room_id: roomId,
      donkey_id: donkeyId,
      safes: safePlayers,
      created_at: new Date().toISOString()
      // You can also store the assigned penalty if needed
    });

    return assignedPenalty;

  } catch (err) {
    console.error("Error recording match result to Supabase:", err);
    return null;
  }
}

module.exports = {
  recordMatchResult,
  PENALTY_SEQUENCE
};
