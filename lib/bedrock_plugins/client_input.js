const conv = require('../conversions')
const Vec3 = require('vec3')
const { Physics, PlayerState } = require('prismarine-physics')
const { PLAYER_POSITION_HEIGHT } = require('../bedrock_player_position')

module.exports = inject

function inject (bot) {
  // World view the physics engine queries for collision (loaded chunks only; unloaded reads null and the server reconciles).
  const world = { getBlock: (pos) => (typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null) }
  let timer
  let spawned = false
  let movementAuthority = 'server'
  // While riding a vehicle the server drives the passenger's position (via move_player for the bot's own runtime id).
  // Running the self physics simulation would apply gravity locally and overwrite that server position each tick,
  // sinking the bot through the world and leaving it underground on dismount. Java suspends physics on 'mount' and
  // resumes it from the server's authoritative position; mirror that here so the boat position stands.
  let ridingSuspended = false

  // Bedrock server-authoritative movement uses a rewind buffer (start_game.rewind_history_size, e.g. 40 ticks) and
  // correlates each player_auth_input to a server tick. An input whose tick is outside that window is dropped, so the
  // player never moves. Two things make a simple `tick++` per send drift out of the window: the server's tick is not
  // zero at join (start_game.current_tick), and our send timer does not fire at exactly 20 Hz (event-loop jitter drops
  // it to ~16 Hz under load), so counting sends falls behind the server's real tick by tens of ticks within seconds.
  // Instead we anchor to a known (serverTick, wall-clock) pair and derive each input's tick from elapsed real time, and
  // re-anchor from correct_player_move_prediction.tick (the server's authoritative tick), which keeps us in the window.
  const toTick = (v) => {
    if (v == null) return 0n
    if (typeof v === 'bigint') return v
    if (typeof v === 'number') return BigInt(Math.floor(v))
    if (Array.isArray(v)) return (BigInt(v[0] >>> 0) << 32n) | BigInt(v[1] >>> 0) // [high, low]
    try { return BigInt(v) } catch { return 0n }
  }
  let anchorTick = 0n
  let anchorTime = Date.now()
  let lastEmittedTick = null
  // Where each recent input said the player's eyes were, by tick, to tell a correction that agrees with it, and what
  // went into the physics step before it (the keys, the look, a jump waiting), to play the ticks after a correction
  // again from where the server had the player.
  const sentAt = new Map()
  const inputAt = new Map()
  const currentTick = () => anchorTick + BigInt(Math.max(0, Math.round((Date.now() - anchorTime) / 50)))
  bot._client.once('start_game', packet => {
    movementAuthority = packet.movement_authority ?? 'server'
    if (packet.current_tick != null) { anchorTick = toTick(packet.current_tick); anchorTime = Date.now() }
  })
  bot._client.on('set_movement_authority', packet => {
    movementAuthority = packet.movement_authority
    if (movementAuthority === 'client') stop()
    else if (spawned) start()
  })
  bot.on('spawn', () => {
    spawned = true
    if (movementAuthority !== 'client') start()
  })
  // Suspend self-simulation while mounted; the server keeps bot.entity on the vehicle via move_player. On dismount the
  // server has already placed the bot at the exit position (surface, not underground) - clear leftover velocity so the
  // resumed engine continues from there instead of flinging the bot with a stale downward delta.
  bot.on('mount', () => { ridingSuspended = true; if (bot.entity && bot.entity.velocity) bot.entity.velocity.set(0, 0, 0) })
  bot.on('dismount', () => { ridingSuspended = false; if (bot.entity && bot.entity.velocity) bot.entity.velocity.set(0, 0, 0) })
  bot._client.once('close', stop)

  function start () {
    if (timer) return
    send()
    timer = setInterval(send, 50)
    timer.unref?.()
  }

  function stop () {
    clearInterval(timer)
    timer = undefined
  }

  // 1.26.40 to 1.26.45 wrap the optional fields in an outer presence bool that the vanilla client always sends as
  // true; 1.26.50 dropped it. Read the schema instead of hardcoding the version range.
  const inputFields = (bot.registry.protocol?.types?.packet_player_auth_input?.[1] || []).map(f => f && f.name).filter(n => typeof n === 'string')
  const presenceFlags = Object.fromEntries(inputFields.filter(n => n.endsWith('_presence')).map(n => [n, true]))
  const modern = bot.registry.version['>=']('1.26.40')

  // Block breaking on 1.26 rides the auth input, not a standalone packet: the real client puts start_break /
  // continue_break / predict_break / abort_break entries in block_action and sets the matching input_data flag (see
  // reviews capture). Other plugins (digging) enqueue actions here; send() drains them into the next tick.
  const pendingBlockActions = []
  bot._queueBlockAction = (...entries) => { for (const e of entries) if (e) pendingBlockActions.push(e) }

  // Movement. Bedrock 1.26 is server-authoritative: the client reports its input each tick (a local-frame move_vector
  // plus input-flag presses) and the server simulates and returns the authoritative position in correct_player_move_
  // prediction, which we apply. So setControlState only records intent; send() turns it into the move_vector/flags and
  // the server drives the actual motion. Verified live: forward input walks the bot and the corrections track it.
  const controlStateValues = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
  bot.setControlState = (control, state) => {
    if (!(control in controlStateValues)) throw new Error(`unknown control state: ${control}`)
    state = !!state
    const wasPressed = controlStateValues[control]
    controlStateValues[control] = state
    // Jump is an impulse the physics engine consumes via jumpQueued (as mineflayer's Java controlState setter does).
    if (control === 'jump' && state && !wasPressed) bot.jumpQueued = true
  }
  bot.getControlState = (control) => {
    if (!(control in controlStateValues)) throw new Error(`unknown control state: ${control}`)
    return controlStateValues[control]
  }
  bot.clearControlStates = () => { for (const k of Object.keys(controlStateValues)) controlStateValues[k] = false }
  // Live proxy (Java parity): bot.controlState.jump = true routes through setControlState, so a direct assignment also
  // queues the jump impulse rather than silently not being consumed by the physics engine.
  bot.controlState = {}
  for (const k of Object.keys(controlStateValues)) {
    Object.defineProperty(bot.controlState, k, { enumerable: true, get: () => controlStateValues[k], set: (v) => bot.setControlState(k, v) })
  }

  // Wait for N physics ticks (mineflayer-java parity; used across the ecosystem to pace actions to the 20 Hz tick).
  bot.waitForTicks = async (ticks) => {
    if (!(ticks > 0)) return
    let remaining = ticks
    await new Promise((resolve) => {
      const onTick = () => { if (--remaining <= 0) { bot.removeListener('physicsTick', onTick); resolve() } }
      bot.on('physicsTick', onTick)
    })
  }

  // Steer the current vehicle (mineflayer-java parity). left/forward are -1..1; on Bedrock a ridden mount is driven by
  // the same move_vector the control states produce (verified: a saddled horse walks on forward), so map the analog
  // intent onto the control states. No-op with no vehicle.
  bot.moveVehicle = (left, forward) => {
    if (!bot.vehicle) return
    bot.setControlState('forward', forward > 0)
    bot.setControlState('back', forward < 0)
    bot.setControlState('left', left > 0)
    bot.setControlState('right', left < 0)
  }

  // Look control (mirrors the Java physics plugin). Bedrock transmits yaw/pitch on every player_auth_input tick, so
  // setting the entity look is enough; we keep vanilla's sensitivity rounding for anticheat parity. bot.lookAt/look are
  // what pathfinder and the interaction plugins call to aim before moving/placing/digging.
  bot.look = async (yaw, pitch, force) => {
    const sensitivity = conv.fromNotchianPitch(0.15) // 100% vanilla sensitivity
    const yawChange = Math.round((yaw - (bot.entity.yaw || 0)) / sensitivity) * sensitivity
    const pitchChange = Math.round((pitch - (bot.entity.pitch || 0)) / sensitivity) * sensitivity
    if (yawChange === 0 && pitchChange === 0) return
    bot.entity.yaw = (bot.entity.yaw || 0) + yawChange
    bot.entity.pitch = (bot.entity.pitch || 0) + pitchChange
    // Unless forced/ignored, await one send tick so the new orientation is transmitted in a player_auth_input before the
    // caller acts (Java's bot.look resolves only once the rotation has been applied). This keeps a look-then-attack /
    // useOn from firing with the pre-look yaw. force === 'ignore' (or true) resolves immediately, matching Java.
    if (force === 'ignore' || force === true) return
    if (typeof bot.waitForTicks === 'function' && bot.physicsEnabled !== false) await bot.waitForTicks(1)
  }
  bot.lookAt = async (point, force) => {
    const p = (point && typeof point.minus === 'function') ? point : new Vec3(point.x, point.y, point.z)
    const delta = p.minus(bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0))
    const yaw = Math.atan2(-delta.x, -delta.z)
    const groundDistance = Math.sqrt(delta.x * delta.x + delta.z * delta.z)
    const pitch = Math.atan2(delta.y, groundDistance)
    await bot.look(yaw, pitch, force)
  }

  // Physics. Bedrock movement is server-authoritative, but BDS accepts a client that self-simulates and reports its
  // position (verified: near-vanilla walk/sprint on open ground with zero corrections). So we run the shared
  // prismarine-physics engine each tick - the same collision, step-up, gravity and jump that Java uses, now edition-aware
  // for Bedrock - and report the result over player_auth_input; correct_player_move_prediction is the authoritative
  // correction. Running the shared engine also gives bot.physics, bot.entity.onGround and a physicsTick, which is what
  // mineflayer-pathfinder consumes, so pathfinder works on Bedrock without a bespoke movement model.
  bot.physics = Physics(bot.registry, world)
  if (bot.physicsEnabled === undefined) bot.physicsEnabled = true
  bot.jumpTicks = bot.jumpTicks || 0
  bot.jumpQueued = false
  bot.fireworkRocketDuration = bot.fireworkRocketDuration || 0
  bot._glideQueued = false

  // Elytra flight (mineflayer-java bot.elytraFly). On Bedrock, gliding is a player_auth_input intent: send the
  // 'start_gliding' input flag while airborne with an elytra worn, and the server flips the 'gliding' actor flag, which
  // entities.js mirrors to bot.entity.elytraFlying + entityElytraFlew. Fire a firework while gliding (bot.activateItem
  // with a firework in hand) to boost, as on Java.
  bot.elytraFly = async () => {
    if (!bot.entity) throw new Error('elytraFly: no entity to glide')
    if (bot.entity.onGround) throw new Error('elytraFly: the bot must be airborne (jump or fall first)')
    if (bot.entity.isInWater) throw new Error('elytraFly: cannot start gliding in water')
    const torsoSlot = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot('torso') : null
    const chest = (torsoSlot != null && bot.inventory) ? bot.inventory.slots[torsoSlot] : null
    if (!chest || !/elytra/.test(chest.name || '')) throw new Error('elytraFly: an elytra must be equipped in the torso slot')
    if (bot.entity.elytraFlying) return
    bot._glideQueued = true
    return new Promise((resolve, reject) => {
      let done = false
      const onFlew = (e) => { if (e === bot.entity) finish(null) }
      const finish = (err) => { if (done) return; done = true; clearTimeout(to); bot.removeListener('entityElytraFlew', onFlew); if (err) reject(err); else resolve() }
      const to = setTimeout(() => finish(bot.entity.elytraFlying ? null : new Error('elytraFly: server did not confirm gliding')), 2500)
      bot.on('entityElytraFlew', onFlew)
    })
  }

  // prismarine-physics reads these entity fields; the Bedrock entity may not carry them yet, so default them in place.
  function ensurePhysicsEntity () {
    const e = bot.entity
    if (!e) return false
    if (!e.velocity) e.velocity = new Vec3(0, 0, 0)
    if (e.onGround === undefined) e.onGround = false
    if (!e.effects) e.effects = {}
    if (!e.attributes) e.attributes = {}
    for (const f of ['isInWater', 'isInLava', 'isInWeb', 'isCollidedHorizontally', 'isCollidedVertically', 'elytraFlying']) {
      if (e[f] === undefined) e[f] = false
    }
    if (!bot.inventory || !bot.inventory.slots) return false // PlayerState reads inventory slots; wait until it exists
    return true
  }

  bot._client.on('correct_player_move_prediction', (packet) => {
    // Re-anchor our tick to the server's authoritative tick so send-rate jitter never drifts us out of the rewind window.
    if (packet.tick != null) { anchorTick = toTick(packet.tick); anchorTime = Date.now() }
    const pos = packet.position
    if (!pos || !bot.entity) return
    // The correction is for the tick it names, a few ticks back. Where the server has the player just where this bot
    // said it was on that tick, there is nothing to put right: the bot has moved on from there since, as the server
    // will see from the inputs after it. Taking the position anyway put the bot back those few ticks, mid-jump down
    // to the ground it had left, and the jump was lost. A server sends such corrections often, a few a second on a
    // climb; they come to agree on something other than the position.
    const said = packet.tick != null ? sentAt.get(toTick(packet.tick)) : undefined
    if (said && !ridingSuspended && Math.abs(said.x - pos.x) < 0.01 && Math.abs(said.y - pos.y) < 0.01 && Math.abs(said.z - pos.z) < 0.01) return
    // While riding, the passenger position is driven from the vehicle (see send()); the standing-eye conversion below
    // does not apply to a seated player and would bury it, so ignore corrections until dismount.
    if (ridingSuspended) return
    // During creative flight we drive the position ourselves; ignore the server's ground-anchored correction so it does
    // not pull the bot back to the floor. (BDS keeps may_fly=false in the ability flags even in creative, so it treats an
    // ascent as an illegal move and would snap it down; a real creative client flies client-side the same way.)
    if (bot._creativeFlying) { if (packet.tick != null) { anchorTick = toTick(packet.tick); anchorTime = Date.now() } return }
    // Otherwise the server had the player somewhere else on that tick. Take its place and speed for that tick, and play
    // the bot's own ticks since then again from there, with the keys and the look each one had, as the game's client
    // does: the server is doing the same with those ticks' inputs. Setting the bot down where the server had it a few
    // ticks ago, and going on from there, put the bot those ticks behind the server; mid-jump the two then disagreed
    // again at once, and the server corrected the bot over and over, often more than a block at a time.
    if (replayFrom(packet)) return
    // No record of that tick (it is too old, or the bot has not stepped its own physics since): take the server's word
    // as it stands.
    // The engine predicts collision, so on valid terrain we track the server and it rarely corrects. When it does (real
    // divergence: knockback, a mis-predicted edge), take the server position and Y authoritatively and reset velocity.
    const oldPos = new Vec3(bot.entity.position.x, bot.entity.position.y, bot.entity.position.z)
    const feetY = pos.y - PLAYER_POSITION_HEIGHT
    const drift = Math.hypot(pos.x - bot.entity.position.x, pos.z - bot.entity.position.z)
    bot.entity.position.y = feetY
    if (drift > 0.5) {
      bot.entity.position.x = pos.x
      bot.entity.position.z = pos.z
      if (bot.entity.velocity) { bot.entity.velocity.x = 0; bot.entity.velocity.z = 0 }
    }
    if (packet.velocity) bot.entity.velocity = new Vec3(packet.velocity.x || 0, packet.velocity.y || 0, packet.velocity.z || 0)
    bot.emit('move', bot.entity.position)
    // Java fires 'forcedMove' when the server teleports the player; a large correction here (a real server-authoritative
    // move: teleport, knockback, anti-cheat pullback) is that signal. A threshold keeps routine reconciliation from
    // spamming it. Bots that watch forcedMove to detect an unexpected server move now see it on bedrock too.
    const displacement = Math.hypot(bot.entity.position.x - oldPos.x, bot.entity.position.y - oldPos.y, bot.entity.position.z - oldPos.z)
    if (displacement > 1) bot.emit('forcedMove')
  })

  function replayFrom (packet) {
    const tick = packet.tick != null ? toTick(packet.tick) : null
    if (tick == null || !inputAt.has(tick) || lastEmittedTick == null || tick > lastEmittedTick) return false
    if (bot.physicsEnabled === false || !ensurePhysicsEntity()) return false
    const e = bot.entity
    const oldPos = e.position.clone()
    const now = { yaw: e.yaw, pitch: e.pitch, jumpQueued: bot.jumpQueued }
    e.position.set(packet.position.x, packet.position.y - PLAYER_POSITION_HEIGHT, packet.position.z)
    // The player's speed on that tick comes as `delta` (the protocol notes call it a change of position, but it is the
    // speed: on the ground its y is gravity's -0.0784 every time).
    const v = packet.delta || packet.velocity || { x: 0, y: 0, z: 0 }
    e.velocity = new Vec3(v.x || 0, v.y || 0, v.z || 0)
    if (packet.on_ground != null) e.onGround = !!packet.on_ground
    sentAt.set(tick, { x: e.position.x, y: e.position.y + PLAYER_POSITION_HEIGHT, z: e.position.z })
    for (let t = tick + 1n; t <= lastEmittedTick; t++) {
      const input = inputAt.get(t)
      if (!input) continue
      e.yaw = input.yaw
      e.pitch = input.pitch
      bot.jumpQueued = input.jumpQueued
      bot.jumpTicks = input.jumpTicks
      bot.physics.simulatePlayer(new PlayerState(bot, input.controls), world).apply(bot)
      sentAt.set(t, { x: e.position.x, y: e.position.y + PLAYER_POSITION_HEIGHT, z: e.position.z })
    }
    e.yaw = now.yaw
    e.pitch = now.pitch
    bot.jumpQueued = now.jumpQueued
    bot.emit('move', oldPos)
    if (e.position.distanceTo(oldPos) > 1) bot.emit('forcedMove')
    return true
  }

  // Local-frame move vector and the matching input flags for the current controls (Bedrock: +z forward, +x left).
  // Server-authoritative movement needs the edge/action flags (start_sprinting / start_sneaking / start_jumping and
  // their stop_* counterparts) to change the player's movement state, plus the sustained state flags (sprinting,
  // sneaking, sprint_down). Sending only the sustained flags leaves the server never entering the sprint/walk state,
  // so it holds the player in place. We latch the previous controls and emit the matching start_/stop_ flag on each edge.
  // The server goes on sprinting a player who lets go of sprint for as long as forward is held, as the game does (a
  // player stops sprinting by letting go of forward): after one tick of sprint it stepped the player at sprinting
  // speed until the bot stopped, ahead of a bot that took itself to be walking, and put the bot forward by half a
  // block every seven ticks. So the tick sprint is let go on, with forward still held, goes out with forward let go
  // too, which ends the sprint on the server, and the bot's own step for that tick is taken the same way.
  const prev = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
  function movementInput () {
    const held = bot.controlState
    const endsSprint = !held.sprint && prev.sprint && held.forward
    const cs = endsSprint ? { ...held, forward: false } : held
    let x = 0; let z = 0; const flags = []
    if (cs.forward) { z += 1; flags.push('up') }
    if (cs.back) { z -= 1; flags.push('down') }
    if (cs.left) { x += 1; flags.push('left') }
    if (cs.right) { x -= 1; flags.push('right') }
    if (cs.jump) { flags.push('jumping'); flags.push('want_up') }
    if (cs.jump && !prev.jump) flags.push('start_jumping')
    if (cs.sneak) { flags.push('sneaking'); flags.push('sneak_down') }
    if (cs.sneak && !prev.sneak) flags.push('start_sneaking')
    if (!cs.sneak && prev.sneak) flags.push('stop_sneaking')
    if (cs.sprint) { flags.push('sprinting'); flags.push('sprint_down') }
    if (cs.sprint && !prev.sprint) flags.push('start_sprinting')
    if (!cs.sprint && prev.sprint) flags.push('stop_sprinting')
    // Elytra: request gliding while queued and airborne; stop once the server confirms it (elytraFlying) or we land.
    // Bedrock's glide is jump-initiated, so pair start_gliding with a jump press on the first trigger tick.
    if (bot._glideQueued) {
      if (bot.entity.elytraFlying || bot.entity.onGround) { bot._glideQueued = false; bot._glideSent = false } else {
        flags.push('start_gliding')
        if (!bot._glideSent) { if (!flags.includes('jumping')) flags.push('jumping'); if (!flags.includes('want_up')) flags.push('want_up'); if (!flags.includes('start_jumping')) flags.push('start_jumping'); bot._glideSent = true }
      }
    }
    for (const k of Object.keys(prev)) prev[k] = cs[k]
    return { vector: { x, z }, flags, controls: cs }
  }

  // One player_auth_input for each server tick, each after one step of the physics. The server moves the player one
  // step for each input it gets, and checks it against the position that input reports. The send timer can't keep to
  // the tick: it runs slow when the event loop is busy (about 16 a second), and the clock it reads is put back when a
  // correction comes. Sending once per timer call, with as many steps of physics as ticks had passed (zero, one or
  // two), left about a third of the ticks with no input and put two steps in some inputs: the server moved the player
  // fewer steps than the bot, and on a jump the two were a block apart. It pulled the bot back to where it had it,
  // over a block at a time, up to once a second on a climb. Now each tick the timer finds has passed gets its own
  // input, in order, as the game's client sends them, and a call that finds no new tick sends nothing.
  // After a long stall (the event loop busy for half a second or more), only the last ticks are made up: the server
  // drops inputs older than its rewind window, and makes up the rest by holding the player still, as before.
  const MAX_CATCH_UP = 10n
  function send () {
    if (!bot.entity) return
    const target = currentTick()
    let from = lastEmittedTick == null ? target : lastEmittedTick + 1n
    // A correction can put the clock back a little: wait for it to pass the ticks already sent. Put back a long way
    // (a server that restarted its count, say), start again from the clock.
    if (lastEmittedTick != null && lastEmittedTick - target > 40n) from = target
    if (from > target) return
    if (target - from >= MAX_CATCH_UP) from = target - MAX_CATCH_UP + 1n
    for (let tick = from; tick <= target; tick++) sendTick(tick)
  }

  function sendTick (tick) {
    const pitch = conv.toNotchianPitch(bot.entity.pitch || 0)
    const yaw = conv.toNotchianYaw(bot.entity.yaw || 0)
    const cosPitch = Math.cos(bot.entity.pitch || 0)
    const blockActions = pendingBlockActions.splice(0)
    const move = movementInput()
    const flags = modern ? ['block_breaking_delay_enabled'] : { block_breaking_delay_enabled: true }
    if (blockActions.length) {
      if (Array.isArray(flags)) flags.push('block_action')
      else flags.block_action = true
    }
    for (const f of move.flags) {
      if (Array.isArray(flags)) flags.push(f)
      else flags[f] = true
    }
    // Advance the shared physics engine one step, for this tick (see send()), then report the resulting position and
    // per-tick delta. Gravity, jump, step-up and collision all come from the engine; move_vector/flags below still carry
    // the raw intent the server also reads.
    const steps = 1
    // Skip the self-simulation while riding (ridingSuspended): the server owns the passenger position and any local
    // gravity step would overwrite it and bury the bot. We still send player_auth_input below so the input stream and
    // steering stay alive.
    if (bot._creativeFlying) {
      // Creative flight: the bot's position is driven by bot.creative (startFlying/flyTo), so skip gravity/collision but
      // keep the tick alive so physicsTick-based timers (waitForTicks, ecosystem loops) still fire while hovering.
      for (let i = 0; i < steps; i++) { bot.emit('physicsTick'); bot.emit('physicTick') }
    } else if (bot.physicsEnabled !== false && !ridingSuspended && ensurePhysicsEntity()) {
      for (let i = 0; i < steps; i++) {
        inputAt.set(tick, { controls: { ...move.controls }, yaw: bot.entity.yaw, pitch: bot.entity.pitch, jumpQueued: bot.jumpQueued, jumpTicks: bot.jumpTicks })
        if (inputAt.size > 100) inputAt.delete(inputAt.keys().next().value)
        bot.physics.simulatePlayer(new PlayerState(bot, move.controls), world).apply(bot)
        // Firework-boost countdown (Java parity): decrement each tick, and clear on landing.
        if (bot.fireworkRocketDuration > 0) { bot.fireworkRocketDuration--; if (bot.entity.onGround) bot.fireworkRocketDuration = 0 }
        bot.emit('physicsTick')
        bot.emit('physicTick') // deprecated alias, matches the Java plugin; ecosystem plugins (e.g. mineflayer-pvp) use it
      }
    } else if (ridingSuspended && bot.vehicle && bot.vehicle.position) {
      // A passenger's position is DERIVED from the vehicle, not self-simulated. Track the vehicle's feet position so the
      // bot rides at the boat/mount level (and follows it if it moves) instead of the server's standing-eye correction,
      // which subtracts a 1.62 eye height meant for a standing player and would seat the bot ~1.6 blocks underground.
      bot.entity.position.set(bot.vehicle.position.x, bot.vehicle.position.y, bot.vehicle.position.z)
      if (bot.entity.velocity) bot.entity.velocity.set(0, 0, 0)
      // A real client marks a ridden input with client_predicted_vehicle (verified in a 1.26.51 relay capture of boats +
      // a horse); without it the server treats the auth-input as a walking player asserting the seat position and the
      // ride reads as "weird". The predicted_vehicle unique id + vehicle_rotation fields are attached to the packet below.
      if (Array.isArray(flags)) flags.push('client_predicted_vehicle')
      else flags.client_predicted_vehicle = true
    }
    lastEmittedTick = tick
    const vel = bot.entity.velocity || { x: 0, y: 0, z: 0 }
    // Mirror the real client's collision flags from the engine's state.
    if (Array.isArray(flags)) {
      if (bot.entity.onGround) flags.push('vertical_collision')
      if (bot.entity.isCollidedHorizontally) flags.push('horizontal_collision')
    } else {
      if (bot.entity.onGround) flags.vertical_collision = true
      if (bot.entity.isCollidedHorizontally) flags.horizontal_collision = true
    }
    const packet = {
      pitch,
      yaw,
      position: {
        x: bot.entity.position.x,
        y: bot.entity.position.y + PLAYER_POSITION_HEIGHT,
        z: bot.entity.position.z
      },
      move_vector: move.vector,
      head_yaw: yaw,
      input_data: flags,
      input_mode: 'mouse',
      play_mode: 'screen',
      interaction_model: 'touch',
      interact_rotation: { x: pitch, z: yaw },
      tick,
      delta: { x: vel.x, y: vel.y, z: vel.z },
      ...presenceFlags,
      analogue_move_vector: { x: 0, z: 0 },
      camera_orientation: {
        x: -Math.sin(bot.entity.yaw || 0) * cosPitch,
        y: Math.sin(bot.entity.pitch || 0),
        z: -Math.cos(bot.entity.yaw || 0) * cosPitch
      },
      raw_move_vector: move.vector
    }
    if (blockActions.length) packet.block_action = blockActions
    sentAt.set(tick, { ...packet.position })
    if (sentAt.size > 100) sentAt.delete(sentAt.keys().next().value)
    // When riding, the auth-input must name the predicted vehicle (its unique id) and carry the vehicle's rotation - a
    // real 1.26.51 client sends both alongside the client_predicted_vehicle flag. move_vector then drives the vehicle
    // (e.g. a horse walks forward on move_vector.z=1 + 'up'), so bot.setControlState still steers a mount.
    if (ridingSuspended && bot.vehicle) {
      const uid = bot.vehicle.uniqueId
      packet.predicted_vehicle = typeof uid === 'bigint' ? uid : BigInt(uid ?? 0)
      packet.vehicle_rotation = { x: conv.toNotchianPitch(bot.vehicle.pitch || 0), z: conv.toNotchianYaw(bot.vehicle.yaw || bot.entity.yaw || 0) }
    }
    bot._client.queue('player_auth_input', packet)
  }
}
