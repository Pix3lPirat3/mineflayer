// A Bedrock packet gives a player's position as a point 1.62 above the feet, the eyes of a player standing. It is the
// same 1.62 while the player sneaks, though the eyes are then at 1.27: verified live, a server answers the inputs of a
// sneaking bot, and shows it to others, at the feet + 1.62. So where the eyes are (entity.eyeHeight) is for looking,
// reaching and aiming, and this is for every position read from a packet or put in one.
const PLAYER_POSITION_HEIGHT = 1.62

module.exports = { PLAYER_POSITION_HEIGHT }
