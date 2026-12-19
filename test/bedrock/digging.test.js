/* eslint-env mocha */
// Offline tests for Bedrock digging. Breaking rides player_auth_input.block_action (verified against the real-client
// capture), so we check that such a packet serializes against the real protocol, and that bot.dig drives the
// start_break -> predict_break sequence through bot._queueBlockAction.
const assert = require('assert')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer')
const registryLoader = require('prismarine-registry')
const injectDigging = require('../../lib/bedrock_plugins/digging')
const { bedrockTestedVersions } = require('../../lib/version')

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} digging`, function () {
    it('a player_auth_input carrying a block_action serializes', function () {
      const serializer = createSerializer(version)
      const packet = {
        pitch: 0,
        yaw: 0,
        position: { x: 0, y: 65.62, z: 0 },
        move_vector: { x: 0, z: 0 },
        head_yaw: 0,
        input_data: ['block_breaking_delay_enabled', 'block_action'],
        input_mode: 'mouse',
        play_mode: 'screen',
        interaction_model: 'touch',
        interact_rotation: { x: 0, z: 0 },
        tick: 1n,
        delta: { x: 0, y: 0, z: 0 },
        analogue_move_vector: { x: 0, z: 0 },
        camera_orientation: { x: 0, y: 0, z: -1 },
        raw_move_vector: { x: 0, z: 0 },
        block_action: [{ action: 'start_break', position: { x: 1, y: 64, z: 2 }, face: 1 }]
      }
      assert.doesNotThrow(() => serializer.createPacketBuffer({ name: 'player_auth_input', params: packet }), 'block_action player_auth_input must serialize')
    })

    it('bot.dig queues start_break then predict_break for the target block', async function () {
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'creative' } // duration 0 -> immediate predict_break, fast test
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot.lookAt = async () => {}
      bot.blockAt = () => ({ name: 'air' }) // pretend the server confirms instantly
      bot._bedrockWorldSupport = { supported: true }
      const queued = []
      bot._queueBlockAction = (...entries) => { for (const e of entries) queued.push(e) }
      injectDigging(bot)

      const ok = await bot.dig({ position: new Vec3(5, 64, 7) })
      assert.strictEqual(ok, true)
      const actions = queued.map(q => q.action)
      assert.ok(actions.includes('start_break'), 'should start the break')
      assert.ok(actions.includes('predict_break'), 'should predict the break at the end')
      const startEntry = queued.find(q => q.action === 'start_break')
      assert.deepStrictEqual(startEntry.position, { x: 5, y: 64, z: 7 })
    })

    it("bot.dig does not turn to the block when asked to ignore the look, as mineflayer's own dig", async function () {
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'creative' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      let looks = 0
      bot.lookAt = async () => { looks++ }
      bot.blockAt = () => ({ name: 'air' })
      bot._bedrockWorldSupport = { supported: true }
      bot._queueBlockAction = () => {}
      injectDigging(bot)

      for (const forceLook of ['ignore', false]) assert.strictEqual(await bot.dig({ position: new Vec3(0, 65, 0) }, forceLook), true)
      assert.strictEqual(looks, 0, 'no look')
      await bot.dig({ position: new Vec3(0, 65, 0) }, true)
      assert.strictEqual(looks, 1, 'a look when asked for one')
    })

    it('bot.dig lets go of the block once the server has broken it', async function () {
      // Without the closing abort_break the server keeps the bot down as breaking that position, and breaks whatever
      // block is put there next. Seen live on a Bedrock Dedicated Server 1.26.63: a hole filled back in was empty
      // again, with the block's item lying in it.
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'creative' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot.lookAt = async () => {}
      bot.blockAt = () => ({ name: 'air' })
      bot._bedrockWorldSupport = { supported: true }
      const queued = []
      bot._queueBlockAction = (...entries) => { for (const e of entries) queued.push(e) }
      injectDigging(bot)

      await bot.dig({ position: new Vec3(5, 64, 7) })
      const actions = queued.map(q => q.action)
      assert.strictEqual(actions[actions.length - 1], 'abort_break', 'the last thing sent lets go of the block')
      assert.ok(actions.indexOf('predict_break') < actions.length - 1, 'after the break was predicted')
      assert.deepStrictEqual(queued[queued.length - 1].position, { x: 5, y: 64, z: 7 })
      assert.strictEqual(actions.filter(a => a === 'abort_break').length, 1)
    })

    it('bot.dig is done when the block turns into water, not only air', async function () {
      // Ice broken over water becomes water. Waiting for air alone, the dig was taken for one the server refused, and
      // threw after the wait although the ice was gone: a bot breaking up through a frozen lake was told every block
      // failed.
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'creative' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot.lookAt = async () => {}
      bot.blockAt = () => ({ name: 'water', boundingBox: 'empty' })
      bot._bedrockWorldSupport = { supported: true }
      bot._queueBlockAction = () => {}
      injectDigging(bot)

      const completed = []
      bot.on('diggingCompleted', block => completed.push(block.name))
      const ok = await bot.dig({ name: 'ice', position: new Vec3(5, 64, 7) })
      assert.strictEqual(ok, true)
      assert.deepStrictEqual(completed, ['ice'])
    })

    it('bot.dig is not done while the block is still solid', async function () {
      // Redstone ore lights up when it is hit, and on Bedrock the lit ore is a block of its own: it isn't broken.
      this.timeout(5000)
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'creative' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot.lookAt = async () => {}
      bot.blockAt = () => ({ name: 'lit_redstone_ore', boundingBox: 'block' })
      bot._bedrockWorldSupport = { supported: true }
      bot._queueBlockAction = () => {}
      injectDigging(bot)

      await assert.rejects(bot.dig({ name: 'redstone_ore', position: new Vec3(5, 64, 7) }), /timed out/)
    })

    it('stopDigging aborts the break', function () {
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'survival' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot.lookAt = async () => {}
      bot.blockAt = () => ({ name: 'dirt' })
      bot._bedrockWorldSupport = { supported: true }
      const queued = []
      bot._queueBlockAction = (...entries) => { for (const e of entries) queued.push(e) }
      injectDigging(bot)
      bot.dig({ position: new Vec3(1, 64, 1) }).catch(() => {}) // do not await; survival duration keeps it running
      assert.strictEqual(bot.isDigging(), true)
      bot.stopDigging()
      assert.strictEqual(bot.isDigging(), false)
      assert.ok(queued.some(q => q.action === 'abort_break'), 'should abort')
    })

    // A bot that is told to stop one dig and start another, as a walk does when its route changes, digs the second
    // block only.
    const twoDigs = () => {
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'survival' }
      bot.entity = { position: new Vec3(0, 64, 0), pitch: 0, yaw: 0, eyeHeight: 1.62 }
      bot._bedrockWorldSupport = { supported: true }
      const queued = []
      bot._queueBlockAction = (...entries) => { for (const e of entries) queued.push(e) }
      // The server breaks the second block when the break is predicted, and never the first
      const first = { name: 'stone', position: new Vec3(1, 64, 1), digTime: () => 200 }
      const second = { name: 'gravel', position: new Vec3(3, 64, 3), digTime: () => 200 }
      bot.blockAt = position => position.x === 3 && queued.some(q => q.action === 'predict_break' && q.position.x === 3)
        ? { name: 'air', boundingBox: 'empty' }
        : { name: position.x === 3 ? 'gravel' : 'stone', boundingBox: 'block' }
      injectDigging(bot)
      return { bot, queued, first, second }
    }

    it('a dig stopped while the bot turns to its block does not begin once another dig has', async function () {
      this.timeout(5000)
      const { bot, queued, first, second } = twoDigs()
      const looks = []
      bot.lookAt = () => new Promise(resolve => looks.push(resolve))
      const stopped = bot.dig(first).catch(error => error)
      bot.stopDigging()
      const dug = bot.dig(second)
      for (const done of looks) done()
      assert.strictEqual(await dug, true, 'the second block is dug')
      assert.strictEqual(await stopped, false, 'the first dig says it did not break its block')
      assert.ok(!queued.some(q => q.action !== 'abort_break' && q.position.x === 1), `nothing is done to the first block: ${JSON.stringify(queued.filter(q => q.position.x === 1))}`)
      assert.strictEqual(bot.isDigging(), false)
    })

    it('a dig stopped while it breaks its block leaves the next dig alone', async function () {
      this.timeout(5000)
      const { bot, queued, first, second } = twoDigs()
      bot.lookAt = async () => {}
      const events = []
      for (const name of ['diggingCompleted', 'diggingAborted']) bot.on(name, block => events.push(`${name} ${block.name}`))
      const stopped = bot.dig(first).then(() => 'dug', error => error)
      // Into the break itself: past the turn to the block and the pause after it
      await new Promise(resolve => setTimeout(resolve, 250))
      assert.ok(queued.some(q => q.action === 'start_break' && q.position.x === 1), 'the first dig was under way')
      bot.stopDigging()
      const sent = queued.length
      const dug = bot.dig(second)
      assert.ok((await stopped) instanceof Error, 'the first dig says it was stopped')
      assert.strictEqual(bot.targetDigBlock, second, 'and the second is still the dig under way')
      assert.strictEqual(await dug, true, 'the second block is dug')
      assert.ok(!queued.slice(sent).some(q => q.position.x === 1), 'nothing more is done to the first block')
      assert.deepStrictEqual(events, ['diggingAborted stone', 'diggingCompleted gravel'])
    })

    // A walk hears that its dig has ended before it begins the next one, a tick later.
    for (const [when, wait] of [['turns to its block', 0], ['breaks its block', 250]]) {
      it(`a dig stopped while the bot ${when} says so at once`, async function () {
        this.timeout(5000)
        const { bot, first } = twoDigs()
        bot.lookAt = () => new Promise(resolve => setTimeout(resolve, wait ? 0 : 1000))
        let settled = false
        bot.dig(first).catch(() => {}).then(() => { settled = true })
        await new Promise(resolve => setTimeout(resolve, wait))
        bot.stopDigging()
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(settled, true)
      })
    }

    it('a dig begun while another is under way stops that one first', async function () {
      this.timeout(5000)
      const { bot, queued, first, second } = twoDigs()
      bot.lookAt = async () => {}
      const events = []
      for (const name of ['diggingCompleted', 'diggingAborted']) bot.on(name, block => events.push(`${name} ${block.name}`))
      const stopped = bot.dig(first).then(() => 'dug', error => error)
      await new Promise(resolve => setTimeout(resolve, 250))
      const dug = bot.dig(second)
      assert.ok((await stopped) instanceof Error, 'the first dig says it was stopped')
      assert.strictEqual(await dug, true, 'the second block is dug')
      assert.ok(queued.some(q => q.action === 'abort_break' && q.position.x === 1), 'the bot let go of the first block')
      assert.deepStrictEqual(events, ['diggingAborted stone', 'diggingCompleted gravel'])
    })

    // A bot standing on the bottom of a pool bobs up off it for a tick now and then. Off the ground a break is five
    // times slower, so a bob as the dig begins must slow that tick alone, not the whole break.
    const iceInWater = offGroundForMs => {
      const bot = new EventEmitter()
      bot.registry = registryLoader('bedrock_' + version)
      bot.game = { gameMode: 'survival' }
      bot.entity = { position: new Vec3(0.5, 64, 0.5), pitch: 0, yaw: 0, eyeHeight: 1.62, isInWater: true, effects: {} }
      const began = Date.now()
      Object.defineProperty(bot.entity, 'onGround', { get: () => Date.now() - began >= offGroundForMs })
      bot.lookAt = async () => {}
      bot._bedrockWorldSupport = { supported: true }
      const queued = []
      bot._queueBlockAction = (...entries) => { for (const e of entries) queued.push(e) }
      // 200 ms standing on the bottom, five times that off it
      const ice = { name: 'ice', position: new Vec3(0, 66, 0), digTime: (held, creative, inWater, notOnGround) => notOnGround ? 1000 : 200 }
      bot.blockAt = () => queued.some(q => q.action === 'predict_break') ? { name: 'air', boundingBox: 'empty' } : ice
      injectDigging(bot)
      return { bot, ice, queued }
    }

    it('a tick off the ground as the dig begins slows that tick, not the whole dig', async function () {
      this.timeout(5000)
      const { bot, ice, queued } = iceInWater(60)
      const began = Date.now()
      assert.strictEqual(await bot.dig(ice, 'ignore'), true)
      const took = Date.now() - began
      assert.ok(took < 600, `the dig took ${took} ms, as if the whole of it were off the ground`)
      assert.strictEqual(queued[0].action, 'start_break')
    })

    it('a dig off the ground the whole way still takes the off-ground time', async function () {
      this.timeout(5000)
      const { bot, ice } = iceInWater(Infinity)
      const began = Date.now()
      assert.strictEqual(await bot.dig(ice, 'ignore'), true)
      const took = Date.now() - began
      assert.ok(took >= 950, `the dig took ${took} ms`)
    })
  })
}
