module.exports = inject

// Bedrock block breaking, matching what a real 1.26 client sends (verified against the relay capture in
// reviews/bedrock-in-mineflayer): breaking rides player_auth_input.block_action, not a standalone packet. The
// sequence is start_break, then continue_break every tick, then continue_break + predict_break on the final tick,
// then abort_break once the server has answered, which lets go of the block; abort_break also cancels. client_input drains bot._queueBlockAction into each auth-input tick and sets the block_action
// input flag. The server is authoritative: it simulates the break from start_break and turns the block to air, which
// we wait for as confirmation.
function inject (bot) {
  let digging = null

  const toPos = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })

  function digDurationMs (block) {
    if (bot.game && bot.game.gameMode === 'creative') return 0
    try {
      if (typeof block.digTime === 'function') {
        const held = bot.heldItem ? bot.heldItem.type : null
        // Java-parity args so tool enchantments (Efficiency), being underwater, being airborne and status effects
        // (Haste/Mining Fatigue) all factor into the predicted break time, keeping the fixed-tick break loop in sync
        // with the server instead of always using the bare tool time.
        const inWater = !!(bot.entity && bot.entity.isInWater)
        const notOnGround = !!(bot.entity && bot.entity.onGround === false)
        const heldEnch = (bot.heldItem && bot.heldItem.enchants) || []
        let headEnch = []
        try {
          const headSlot = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot('head') : null
          const helmet = (headSlot != null && bot.inventory) ? bot.inventory.slots[headSlot] : null
          headEnch = (helmet && helmet.enchants) || []
        } catch { /* no helmet */ }
        const enchantments = [...heldEnch, ...headEnch]
        const effects = (bot.entity && bot.entity.effects) || {}
        const ms = block.digTime(held, false, inWater, notOnGround, enchantments, effects)
        if (Number.isFinite(ms) && ms >= 0) return ms
      }
    } catch (e) { /* fall through to default */ }
    return 1000
  }

  // Public dig helpers matching mineflayer-java (used by pathfinder, mineflayer-tool, collectblock). digTime returns the
  // ms to break `block` with the current held item; canDigBlock is diggable + within reach. Bedrock has no server reach
  // attribute (Geyser #4864), so reach is the gamemode constant 5.1 that Java also hardcodes in digging.js.
  bot.lastDigTime = null
  bot.digTime = (block) => digDurationMs(block)
  bot.canDigBlock = (block) => !!(block && block.diggable && block.position &&
    block.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.65, 0)) <= 5.1)
  // The block/face currently being dug (mineflayer-java parity), or null when idle.
  Object.defineProperty(bot, 'targetDigBlock', { configurable: true, get: () => (digging ? digging.block : null) })
  Object.defineProperty(bot, 'targetDigFace', { configurable: true, get: () => (digging ? digging.face : null) })

  // vecPosition is a Vec3 (bot.blockAt / world.getBlock needs .floored()); the plain {x,y,z} above is only for packets.
  // A dug block doesn't always become air: ice over water and a block with water in it become water. Waiting for air
  // alone, such a dig was taken for one the server refused, and threw after the wait although the block was gone. A
  // block of another kind that can be walked through counts as broken too; one that is still solid doesn't (redstone
  // ore that lights up when hit is a block of its own on Bedrock).
  function waitBroken (dug, timeoutMs) {
    const vecPosition = dug.position
    const isGone = () => {
      const b = bot.blockAt(vecPosition)
      if (!b || b.name === 'air') return true
      return dug.name != null && b.name !== dug.name && b.boundingBox === 'empty'
    }
    return new Promise((resolve) => {
      if (isGone()) return resolve(true)
      const start = Date.now()
      const iv = setInterval(() => {
        if (isGone()) { clearInterval(iv); resolve(true) } else if (Date.now() - start > timeoutMs) { clearInterval(iv); resolve(false) }
      }, 50)
      iv.unref?.()
    })
  }

  // Map a Java digFace (a Vec3 face normal, the string 'raycast', or a numeric bedrock face) to a bedrock face id.
  // Bedrock faces: 0 down(-y), 1 up(+y), 2 north(-z), 3 south(+z), 4 west(-x), 5 east(+x).
  const FACE_VECTORS = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]]
  function faceFromArg (digFace) {
    if (digFace == null) return 1
    if (typeof digFace === 'number') return digFace
    if (digFace === 'raycast') {
      try { const c = bot.blockAtCursor && bot.blockAtCursor(6); if (c && c.face != null) return c.face } catch { /* fall through */ }
      return 1
    }
    let best = 1; let bestDot = -Infinity
    for (let i = 0; i < FACE_VECTORS.length; i++) { const [x, y, z] = FACE_VECTORS[i]; const dot = (digFace.x || 0) * x + (digFace.y || 0) * y + (digFace.z || 0) * z; if (dot > bestDot) { bestDot = dot; best = i } }
    return best
  }

  // dig(block, forceLook = true, digFace) - Java signature: forceLook is a boolean (look at the block first), or
  // 'ignore' (as false here: dig without turning to the block); digFace is a face-normal Vec3 or 'raycast'. The legacy bedrock form dig(block, numericFace) is still accepted (a numeric second
  // arg is treated as the face). Resolves true when the server confirms the block is gone (air, or water where it turns into water).
  bot.dig = async (block, forceLook = true, digFace) => {
    if (!block || !block.position) throw new Error('dig: a block with a position is required')
    if (bot._bedrockWorldSupport && !bot._bedrockWorldSupport.supported) throw new Error('dig: world block data is unavailable')
    let face
    if (typeof forceLook === 'number') { face = forceLook; forceLook = true } // legacy dig(block, numericFace)
    else face = faceFromArg(digFace)
    const position = toPos(block.position)
    // One dig at a time, as on Java: a dig begun while another is under way stops that one first.
    if (digging) bot.stopDigging()
    // Enter the digging state before the async look so isDigging()/stopDigging() are correct immediately.
    // The state is this dig's own: once it was stopped, the state is gone or belongs to a dig begun since, and this
    // dig does nothing more to its block or to that state.
    // It hears of being stopped the moment it is, whatever it is waiting for, so that whoever asked for it hears
    // it has ended before they begin another.
    let stop
    const whenStopped = new Promise(resolve => { stop = resolve })
    const mine = digging = { block, position, face, stop }
    const stopped = () => digging !== mine
    bot.emit('diggingStarted', block)
    if (forceLook !== false && forceLook !== 'ignore' && bot.lookAt) {
      const look = (async () => {
        try { await bot.lookAt(block.position.offset(0.5, 0.5, 0.5)); await new Promise(resolve => setTimeout(resolve, 150)) } catch (e) { /* look is best-effort */ }
      })()
      await Promise.race([look, whenStopped])
    }
    if (stopped()) return false // stopped during the look
    bot._queueBlockAction({ action: 'start_break', position, face })

    // The break builds up a tick at a time, each for the time it really took and at the speed the bot has then (in
    // water or not, on the ground or not, its tool and effects), as a player's client counts it: a tick bobbing off
    // the bottom of a pool slows that tick alone.
    let progress = 0
    let last = Date.now()
    await new Promise((resolve) => {
      const iv = setInterval(() => {
        if (stopped()) return
        const now = Date.now()
        const ms = digDurationMs(block)
        progress = ms > 0 ? progress + (now - last) / ms : 1
        last = now
        if (progress >= 1) {
          bot._queueBlockAction({ action: 'continue_break', position, face }, { action: 'predict_break', position, face })
          clearInterval(iv)
          resolve()
        } else {
          bot._queueBlockAction({ action: 'continue_break', position, face })
        }
      }, 50)
      iv.unref?.()
      whenStopped.then(() => { clearInterval(iv); resolve() })
    })

    // A dig that was stopped has sent its abort and said so (stopDigging): there is nothing to wait for.
    if (stopped()) throw new Error('dig: stopped before the block was broken')
    const broken = await Promise.race([waitBroken(block, 2000), whenStopped])
    if (stopped()) throw new Error('dig: stopped before the block was broken')
    // Let go of the block, as a client does when the button is released. Until then the server has the bot down as
    // still breaking this position: a block that turns up there again (put back by the bot, by another player or by a
    // command) is broken straight away and drops its item.
    bot._queueBlockAction({ action: 'abort_break', position, face })
    digging = null
    bot.lastDigTime = Date.now()
    bot.emit(broken ? 'diggingCompleted' : 'diggingAborted', block)
    if (!broken) throw new Error('dig: the server did not break the block (timed out)')
    return broken
  }

  bot.stopDigging = () => {
    if (!digging) return
    const was = digging
    digging = null
    bot._queueBlockAction({ action: 'abort_break', position: was.position, face: was.face })
    bot.emit('diggingAborted', was.block)
    was.stop()
  }

  bot.isDigging = () => digging !== null
}
