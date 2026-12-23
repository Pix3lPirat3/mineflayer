// A Bedrock server takes a placement only when the held item sent with the click matches its own record of that
// stack. Items picked up as the bot clicks (the dirt of a pillar it just dug down, say) grow the server's stack
// before the update reaches the bot, and the click, sent with the old count, places nothing. A player clicks
// again. So a refused placement is clicked again when the held stack changed between the click and the refusal,
// or changes just after it: once the stack has stopped changing, and once the bot's body is clear of the cell,
// as it was for the first click (a bot jumping to place under itself may be falling back into it by then). A
// refusal with the stack as it was stands, as before.
module.exports = inject
module.exports.bodyClearOf = bodyClearOf
module.exports.waitFor = waitFor

const STACK_LATE_MS = 500 // how long after a refusal a pickup may still change the stack
const STACK_STEADY_MS = 300 // how long the stack stands still before the click goes again
const STACK_WAIT_MS = 2000 // the longest wait for that, and for the body to be clear
const STACK_RETRIES = 2 // clicks after the first
const FALL_TICKS = 4 // ticks of falling allowed for before the server takes the click

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor (done, ms) {
  const started = Date.now()
  while (!done()) {
    if (Date.now() - started >= ms) return false
    await sleep(50)
  }
  return true
}

// Whether an entity's body is out of the cell, and stays out for the ticks the click takes to reach the server.
function bodyClearOf (entity, dest) {
  if (!entity?.position) return true
  const { x, y, z } = entity.position
  const half = (entity.width ?? 0.6) / 2
  if (x + half <= dest.x || x - half >= dest.x + 1 || z + half <= dest.z || z - half >= dest.z + 1) return true
  const falling = Math.min(entity.velocity?.y ?? 0, 0)
  return y + falling * FALL_TICKS >= dest.y + 1 || y + (entity.height ?? 1.8) <= dest.y
}

function inject (bot) {
  // The shared plugins/place_block.js, loaded before this one, sends the click and reads the server's answer.
  const placeOnce = bot._placeBlockWithOptions
  if (typeof placeOnce !== 'function') return

  const heldNow = () => {
    const item = bot.heldItem
    return item ? `${item.type}:${item.count}:${item.stackId ?? ''}` : 'none'
  }

  async function heldSettled () {
    let last = heldNow()
    let steadySince = Date.now()
    await waitFor(() => {
      const now = heldNow()
      if (now !== last) { last = now; steadySince = Date.now() }
      return Date.now() - steadySince >= STACK_STEADY_MS
    }, STACK_WAIT_MS)
  }

  async function placeBlockWithOptions (referenceBlock, faceVector, options) {
    const dest = referenceBlock.position.plus(faceVector)
    for (let tries = 0; ; tries++) {
      const clickedWith = heldNow()
      try {
        return await placeOnce(referenceBlock, faceVector, options)
      } catch (err) {
        if (!err.refused || tries >= STACK_RETRIES || !bot.heldItem) throw err
        if (heldNow() === clickedWith && !(await waitFor(() => heldNow() !== clickedWith, STACK_LATE_MS))) throw err
        await heldSettled()
        if (!(await waitFor(() => bodyClearOf(bot.entity, dest), STACK_WAIT_MS))) throw err
      }
    }
  }

  async function placeBlock (referenceBlock, faceVector) {
    await placeBlockWithOptions(referenceBlock, faceVector, { swingArm: 'right' })
  }

  bot.placeBlock = placeBlock
  bot._placeBlockWithOptions = placeBlockWithOptions
}
