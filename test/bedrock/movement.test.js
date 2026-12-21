/* eslint-env mocha */
// Offline test for the Bedrock movement controls in client_input: setControlState records intent, the per-tick
// player_auth_input carries the matching local-frame move_vector and input flags (and serializes), and a
// correct_player_move_prediction applies the server's authoritative position to bot.entity. Server-authoritative
// movement itself is verified live; this guards the packet the client sends and the correction it applies.
const assert = require('assert')
const { EventEmitter } = require('events')
const Vec3 = require('vec3')
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer')
const registryLoader = require('prismarine-registry')
const injectInput = require('../../lib/bedrock_plugins/client_input')
const { bedrockTestedVersions } = require('../../lib/version')

// A bot whose physics engine runs, so each send steps it: it needs a Vec3 position, an inventory and a world.
function makeWalkingBot (version) {
  const bot = new EventEmitter()
  bot.registry = registryLoader('bedrock_' + version)
  bot._client = new EventEmitter()
  bot._client.queue = () => {}
  bot.entity = { position: new Vec3(0, 64, 0), eyeHeight: 1.62, yaw: 0, pitch: 0 }
  bot.inventory = { slots: [] }
  bot.blockAt = () => null
  injectInput(bot)
  return bot
}

function makeBot (version) {
  const bot = new EventEmitter()
  bot.registry = registryLoader('bedrock_' + version)
  const sent = []
  bot._client = new EventEmitter()
  bot._client.queue = (name, params) => sent.push({ name, params })
  bot.entity = { position: { x: 0, y: 64, z: 0 }, eyeHeight: 1.62, yaw: 0, pitch: 0 }
  injectInput(bot)
  return { bot, sent }
}

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} movement controls`, function () {
    const serializer = createSerializer(version)

    afterEach(function () { /* timers are unref'd; nothing to clean */ })

    it('setControlState / getControlState / clearControlStates and unknown control throws', function () {
      const { bot } = makeBot(version)
      assert.strictEqual(bot.getControlState('forward'), false)
      bot.setControlState('forward', true)
      assert.strictEqual(bot.getControlState('forward'), true)
      bot.clearControlStates()
      assert.strictEqual(bot.getControlState('forward'), false)
      assert.throws(() => bot.setControlState('teleport', true))
    })

    it('the auth-input tick carries the move_vector and input flags for the active controls, and serializes', function () {
      const { bot, sent } = makeBot(version)
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
      bot.emit('spawn') // starts the input loop; send() runs once synchronously
      const pkt = sent.find(p => p.name === 'player_auth_input')
      assert.ok(pkt, 'a player_auth_input is sent')
      assert.deepStrictEqual(pkt.params.move_vector, { x: 0, z: 1 }, 'forward is +z in the local frame')
      const flags = Array.isArray(pkt.params.input_data) ? pkt.params.input_data : Object.keys(pkt.params.input_data).filter(k => pkt.params.input_data[k])
      assert.ok(flags.includes('up'), 'forward sets the up flag')
      assert.ok(flags.includes('sprinting'), 'sprint sets the sprinting flag')
      assert.doesNotThrow(() => serializer.createPacketBuffer(pkt), 'player_auth_input must serialize')
      bot._client.emit('close')
    })

    it('the tick sprint is let go on, with forward still held, goes out and is stepped with forward let go too', function () {
      // The server goes on sprinting a player for as long as forward is held, whatever the sprint key does: a bot
      // that sprinted one tick and walked on was put forward half a block every seven ticks. One tick without
      // forward ends the sprint there. Seen live on a Bedrock Dedicated Server 1.26.60.
      const bot = makeWalkingBot(version)
      const sent = []
      const stepped = []
      bot._client.queue = (name, params) => { if (name === 'player_auth_input') sent.push(params) }
      bot.on('physicsTick', () => stepped.push(bot.entity.velocity.z))
      const flagsOf = params => Array.isArray(params.input_data) ? params.input_data : Object.keys(params.input_data).filter(k => params.input_data[k])
      const realNow = Date.now
      const realSetInterval = global.setInterval
      let now = realNow()
      let send = null
      Date.now = () => now
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      const tick = () => { now += 50; send() }
      try {
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        bot.emit('spawn') // the first send runs at once
        tick()
        bot.setControlState('sprint', false)
        tick()
        tick()
        const [, sprinting, letGo, walking] = sent
        assert.ok(flagsOf(sprinting).includes('up') && flagsOf(sprinting).includes('sprinting'), 'it sprints forward')
        assert.ok(flagsOf(letGo).includes('stop_sprinting'), 'the sprint ends on this tick')
        assert.ok(!flagsOf(letGo).includes('up'), 'and forward is let go for it')
        assert.deepStrictEqual(letGo.move_vector, { x: 0, z: 0 }, 'with no push forward')
        assert.ok(flagsOf(walking).includes('up') && !flagsOf(walking).includes('sprinting'), 'the tick after walks forward')
        assert.deepStrictEqual(walking.move_vector, { x: 0, z: 1 })
        assert.ok(Math.abs(stepped[2]) < Math.abs(stepped[1]), 'the bot slowed on the tick it let go, as the server has it')
        assert.strictEqual(bot.getControlState('forward'), true, 'forward is still held as far as the bot is told')
      } finally {
        Date.now = realNow
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })

    it('applies correct_player_move_prediction to bot.entity.position (feet from eye level)', function () {
      const { bot } = makeBot(version)
      bot._client.emit('correct_player_move_prediction', { position: { x: 10, y: 65.62, z: -4 } })
      assert.strictEqual(bot.entity.position.x, 10)
      assert.ok(Math.abs(bot.entity.position.y - 64) < 1e-6, 'feet = eye - eyeHeight')
      assert.strictEqual(bot.entity.position.z, -4)
    })

    it('each tick gets one input of its own, after one physics step, and a send in a tick already sent sends nothing', function () {
      // The server moves the player one step for each input it gets. Sending once per timer call, with as many steps as
      // ticks had passed, left about a third of the ticks with no input and put two steps in others: on a jump the
      // server's player and the bot ended a block apart, and the server pulled the bot back, up to once a second on a
      // climb. Seen live on a Bedrock Dedicated Server 1.26.63.
      const bot = makeWalkingBot(version)
      const sent = []
      let steps = 0
      bot._client.queue = (name, params) => { if (name === 'player_auth_input') sent.push({ tick: params.tick, steps }) }
      bot.on('physicsTick', () => steps++)
      bot.setControlState('forward', true)
      const realNow = Date.now
      const realSetInterval = global.setInterval
      let now = realNow()
      let send = null
      Date.now = () => now
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      try {
        bot.emit('spawn') // the first send runs at once
        // The timer calls at uneven times, as it does when the event loop is busy: twice in one tick, then late.
        for (const ms of [20, 20, 30, 90, 10, 10, 120, 70, 50, 260]) { now += ms; send() }
        const ticks = sent.map(p => p.tick)
        for (let i = 1; i < ticks.length; i++) assert.strictEqual(ticks[i], ticks[i - 1] + 1n, `tick ${ticks[i]} follows ${ticks[i - 1]}`)
        for (let i = 0; i < sent.length; i++) assert.strictEqual(sent[i].steps, i + 1, 'one physics step before each input')
        assert.strictEqual(sent.length, 1 + Math.round(680 / 50), 'one input for each tick that passed')
      } finally {
        Date.now = realNow
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })

    it('a correction that agrees with what the bot said for its tick leaves the bot where it has moved on to', function () {
      // The correction names a tick a few back. Taking its position put a jumping bot back on the ground it had left.
      const bot = makeWalkingBot(version)
      const sent = []
      bot._client.queue = (name, params) => { if (name === 'player_auth_input') sent.push({ tick: params.tick, position: { ...params.position } }) }
      const realNow = Date.now
      const realSetInterval = global.setInterval
      let now = realNow()
      let send = null
      Date.now = () => now
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      try {
        bot.emit('spawn')
        for (let i = 0; i < 3; i++) { now += 50; send() }
        const then = sent[1]
        bot.entity.position.set(5, 70, 5) // where the bot has got to since
        bot._client.emit('correct_player_move_prediction', { tick: then.tick, position: then.position })
        assert.deepStrictEqual([bot.entity.position.x, bot.entity.position.y, bot.entity.position.z], [5, 70, 5])
      } finally {
        Date.now = realNow
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })

    it('a sneaking bot says where it is, and is put where the server has it, by the feet + 1.62 as when it stands', function () {
      // The eyes come down to 1.27 with a sneak, but a player's position in a packet does not: read with 1.27, each of
      // the server's answers lifted the bot 0.35 off the ground, and sneaking doesn't hold a body in the air at an edge.
      const { bot, sent } = makeBot(version)
      bot.entity.eyeHeight = 1.27
      bot._client.emit('correct_player_move_prediction', { position: { x: 10, y: 65.62, z: -4 } })
      assert.ok(Math.abs(bot.entity.position.y - 64) < 1e-9, `feet at 64, not ${bot.entity.position.y}`)
      bot.physicsEnabled = false
      const realSetInterval = global.setInterval
      let send = null
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      try {
        bot.emit('spawn')
        send()
        const input = sent.find(p => p.name === 'player_auth_input')
        assert.ok(Math.abs(input.params.position.y - 65.62) < 1e-9, `says 65.62, not ${input.params.position.y}`)
      } finally {
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })

    it('a correction that differs is taken for its tick, and the ticks since are played again from there', function () {
      // The server plays the inputs after that tick from its own place for the player. Setting the bot down where the
      // server had it ticks ago put the bot behind the server, and mid-jump they disagreed again at once.
      const bot = makeWalkingBot(version)
      const sent = []
      bot._client.queue = (name, params) => { if (name === 'player_auth_input') sent.push({ tick: params.tick, position: { ...params.position }, delta: { ...params.delta } }) }
      bot.setControlState('forward', true)
      bot.setControlState('jump', true)
      const realNow = Date.now
      const realSetInterval = global.setInterval
      let now = realNow()
      let send = null
      Date.now = () => now
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      try {
        bot.emit('spawn')
        for (let i = 0; i < 6; i++) { now += 50; send() }
        const then = sent[2]
        const here = bot.entity.position.clone()
        const moves = []
        bot.on('move', () => moves.push(bot.entity.position.clone()))
        // The server had the player a block further east on that tick, at the same speed.
        bot._client.emit('correct_player_move_prediction', { tick: then.tick, position: { ...then.position, x: then.position.x + 1 }, delta: then.delta, on_ground: false })
        assert.ok(Math.abs(bot.entity.position.x - (here.x + 1)) < 1e-9, `x ${bot.entity.position.x} is the bot's own ${here.x} moved one east`)
        assert.ok(Math.abs(bot.entity.position.y - here.y) < 1e-9, 'and as high as the ticks since have taken it')
        assert.ok(Math.abs(bot.entity.position.z - here.z) < 1e-9)
        assert.strictEqual(moves.length, 1)
      } finally {
        Date.now = realNow
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })

    it('after the event loop stalls for long, a send makes up no more than ten ticks', function () {
      // The server drops an input older than its rewind window, and holds the player still in ticks it got none for.
      const bot = makeWalkingBot(version)
      const sent = []
      bot._client.queue = (name, params) => { if (name === 'player_auth_input') sent.push(params.tick) }
      const realNow = Date.now
      const realSetInterval = global.setInterval
      let now = realNow()
      let send = null
      Date.now = () => now
      global.setInterval = (fn) => { send = fn; return { unref () {} } }
      try {
        bot.emit('spawn')
        now += 3000 // sixty ticks go by
        send()
        assert.strictEqual(sent.length, 1 + 10)
        assert.strictEqual(sent[10] - sent[1], 9n, 'the last ten, in order')
        assert.strictEqual(sent[10] - sent[0], 60n, 'up to the tick it is now')
      } finally {
        Date.now = realNow
        global.setInterval = realSetInterval
        bot._client.emit('close')
      }
    })
  })
}
