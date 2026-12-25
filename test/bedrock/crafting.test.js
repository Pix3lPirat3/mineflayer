/* eslint-env mocha */
// Offline test for the Bedrock crafting recipe book: a crafting_data packet is parsed into a queryable index, shaped
// and shapeless recipes are both indexed by their result, requiresTable is derived from the grid size, and recipesFor
// filters by result item and (2x2 vs table) size. Mock packet, no server.
const assert = require('assert')
const { EventEmitter } = require('events')
const injectCrafting = require('../../lib/bedrock_plugins/crafting')
const { bedrockTestedVersions } = require('../../lib/version')

// Minimal fake registry: two items by name/id.
const registry = {
  itemsByName: { oak_planks: { id: 5 }, crafting_table: { id: 58 }, oak_log: { id: 17 }, stick: { id: 280 }, bamboo: { id: 352 } }
}
// Map output network ids back to a canonical item for the test.
const netToItem = { 105: { type: 5, name: 'oak_planks', count: 4 }, 158: { type: 58, name: 'crafting_table', count: 1 } }

// holding: what the bot carries, as [name, count] pairs.
function makeBot (holding = []) {
  const bot = new EventEmitter()
  bot.registry = registry
  const items = holding.map(([name, count], slot) => ({ name, type: registry.itemsByName[name]?.id, count, slot }))
  bot.inventory = { slots: new Array(46).fill(null), items: () => items, updateSlot: () => {} }
  bot._bedrockItemFromNotch = (it) => (it && it.network_id ? netToItem[it.network_id] : null)
  bot._client = new EventEmitter()
  injectCrafting(bot)
  return bot
}

const craftingData = {
  shapeless_recipes: [
    { recipe_id: 'minecraft:oak_planks', network_id: 1300, input: [{ type: 'valid', descriptor_type: 'item_tag', tag: 'minecraft:oak_logs', count: 1 }], output: [{ network_id: 105, count: 4 }] }
  ],
  shaped_recipes: [
    { recipe_id: 'minecraft:crafting_table', network_id: 42, width: 2, height: 2, input: [{ type: 'valid', descriptor_type: 'name', name: 'minecraft:oak_planks', count: 1 }, { type: 'valid', descriptor_type: 'name', name: 'minecraft:oak_planks', count: 1 }, { type: 'valid', descriptor_type: 'name', name: 'minecraft:oak_planks', count: 1 }, { type: 'valid', descriptor_type: 'name', name: 'minecraft:oak_planks', count: 1 }], output: [{ network_id: 158, count: 1 }] },
    { recipe_id: 'minecraft:big', network_id: 99, width: 3, height: 3, input: new Array(9).fill({ type: 'valid', descriptor_type: 'name', name: 'minecraft:oak_planks', count: 1 }), output: [{ network_id: 105, count: 1 }] }
  ]
}

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} crafting plugin`, function () {
    it('parses crafting_data into a recipe index keyed by result', function () {
      const bot = makeBot()
      let ready = 0
      bot.on('craftingRecipesReady', n => { ready = n })
      bot._client.emit('crafting_data', craftingData)
      assert.strictEqual(ready, 3, 'three recipes parsed')
      assert.strictEqual(bot.craftingRecipes.length, 3)
    })

    it('recipesFor returns the shapeless planks recipe with its network id and ingredient', function () {
      const bot = makeBot([['oak_log', 1]])
      bot._client.emit('crafting_data', craftingData)
      const recipes = bot.recipesFor('oak_planks')
      const shapeless = recipes.find(r => r.type === 'shapeless')
      assert.ok(shapeless, 'shapeless planks recipe found')
      assert.strictEqual(shapeless.id, 1300, 'carries the recipe network id')
      assert.strictEqual(shapeless.result.count, 4)
      assert.deepStrictEqual(shapeless.ingredients[0], { tag: 'minecraft:oak_logs', count: 1 })
    })

    it('derives requiresTable from grid size and filters on it', function () {
      const bot = makeBot([['oak_planks', 9]])
      bot._client.emit('crafting_data', craftingData)
      const table2x2 = bot.recipesFor('crafting_table').find(r => r.id === 42)
      assert.strictEqual(table2x2.requiresTable, false, '2x2 fits the inventory grid')
      // the 3x3 planks recipe requires a table, so it is excluded without one
      const withoutTable = bot.recipesFor('oak_planks', null, 1, false).map(r => r.id)
      assert.ok(!withoutTable.includes(99), '3x3 recipe excluded without a table')
      const withTable = bot.recipesFor('oak_planks', null, 1, true).map(r => r.id)
      assert.ok(withTable.includes(99), '3x3 recipe included with a table')
    })

    it('recipesFor counts every ingredient: an unknown item, an aux value, a tag', function () {
      // The server lists a stick from "minecraft:bamboo:0" before the one from planks. Its ingredient was not found in the
      // registry, was skipped when checking what the bot holds, and a bot with planks and no bamboo got it first.
      const named = (name) => ({ type: 'valid', descriptor_type: 'name', name, count: 1 })
      const sticks = {
        shapeless_recipes: [],
        shaped_recipes: [
          { recipe_id: 'minecraft:stick_from_bamboo_item', network_id: 7, width: 1, height: 2, input: [named('minecraft:bamboo:0'), named('minecraft:bamboo:0')], output: [{ network_id: 1280, count: 1 }] },
          { recipe_id: 'minecraft:stick', network_id: 8, width: 1, height: 2, input: [{ type: 'valid', descriptor_type: 'item_tag', tag: 'minecraft:planks', count: 1 }, { type: 'valid', descriptor_type: 'item_tag', tag: 'minecraft:planks', count: 1 }], output: [{ network_id: 1280, count: 4 }] },
          { recipe_id: 'test:stick_from_nothing', network_id: 9, width: 1, height: 1, input: [named('minecraft:no_such_item')], output: [{ network_id: 1280, count: 1 }] }
        ]
      }
      const withSticks = (holding) => {
        const bot = makeBot(holding)
        bot._bedrockItemFromNotch = (it) => (it && it.network_id === 1280 ? { type: 280, name: 'stick', count: it.count } : null)
        bot._client.emit('crafting_data', sticks)
        return bot
      }
      const ids = (holding) => withSticks(holding).recipesFor('stick').map(r => r.id)
      assert.deepStrictEqual(ids([['oak_planks', 2]]), [8], 'planks make sticks; no bamboo, and nothing is made of an unknown item')
      assert.deepStrictEqual(ids([['bamboo', 2]]), [7], 'the aux value is dropped: bamboo is bamboo')
      assert.deepStrictEqual(ids([['oak_planks', 1]]), [], 'one plank is not enough for a recipe that takes two')
      assert.deepStrictEqual(withSticks([]).recipesAll('stick').map(r => r.id), [7, 8, 9], 'recipesAll still lists every recipe')
    })

    it('takes only the members of a tag the registry lists, not every item with its word in the name', async function () {
      const reg = require('prismarine-registry')('bedrock_' + version)
      // A list of its own for this bot: the registry's objects may be shared.
      const registry = Object.create(reg, { itemTags: { value: { 'minecraft:egg': ['minecraft:egg'] } } })
      const placed = []
      const bot = new EventEmitter()
      bot.registry = registry
      const slots = new Array(46).fill(null)
      const hold = (slot, name) => { slots[slot] = { name, type: reg.itemsByName[name].id, count: 1, stackId: slot } }
      hold(36, 'leather_leggings')
      bot.inventory = { slots, items: () => slots.map((it, i) => it && Object.assign({}, it, { slot: i })).filter(Boolean), updateSlot: (i, item) => { slots[i] = item } }
      bot.currentWindow = { id: 0 }
      bot._bedrockItemFromNotch = (it) => ({ type: reg.itemsByName.cake.id, name: 'cake', count: it.count })
      bot._client = new EventEmitter()
      bot._client.queue = (name, params) => {
        const req = params.requests[0]
        for (const a of req.actions) if (a.type_id === 'place') placed.push(a.source.slot)
        setImmediate(() => bot._client.emit('item_stack_response', { responses: [{ request_id: req.request_id, status: 'ok', containers: [] }] }))
      }
      injectCrafting(bot)
      bot._client.emit('crafting_data', { shaped_recipes: [], shapeless_recipes: [{ recipe_id: 'test:cake', network_id: 11, input: [{ type: 'valid', descriptor_type: 'item_tag', tag: 'minecraft:egg', count: 1 }], output: [{ network_id: 1, count: 1 }] }] })
      assert.deepStrictEqual(bot.recipesFor('cake'), [], 'leggings are no egg')
      hold(37, 'egg')
      const [recipe] = bot.recipesFor('cake')
      assert.ok(recipe, 'an egg is')
      await bot.craft(recipe, 1)
      assert.deepStrictEqual(placed, [1], 'and the egg goes into the grid, not the leggings before it')
    })

    it('craft places the ingredient, sends the verified craft actions, and stores the result', async function () {
      const registryLoader = require('prismarine-registry')
      const reg = registryLoader('bedrock_' + version)
      const planksId = reg.itemsByName.oak_planks.id
      const logId = reg.itemsByName.oak_log?.id ?? 17
      const sent = []
      const bot = new (require('events').EventEmitter)()
      bot.registry = reg
      const slots = new Array(46).fill(null)
      slots[36] = { name: 'oak_log', type: logId, count: 4, stackId: 5 } // hotbar slot 0
      bot.inventory = { slots, items: () => slots.map((it, i) => it && Object.assign({}, it, { slot: i })).filter(Boolean), updateSlot: (i, item) => { slots[i] = item } }
      bot.currentWindow = { id: 0 } // pretend the inventory screen is open so craft does not try to open it
      bot._client = new (require('events').EventEmitter)()
      bot._client.queue = (name, params) => {
        sent.push({ name, params })
        if (name !== 'item_stack_request') return
        const req = params.requests[0]
        const isCraft = req.actions.some(a => a.type_id === 'craft_recipe')
        setImmediate(() => bot._client.emit('item_stack_response', {
          // As a server answers: the place names the grid slot's new stack, the craft names the result's (hotbar slot 1).
          responses: [{ request_id: req.request_id, status: 'ok', containers: isCraft ? [{ slot_type: { container_id: 'crafting_input' }, slots: [{ slot: 28, count: 0 }] }, { slot_type: { container_id: 'hotbar' }, slots: [{ slot: 1, count: 4, item_stack_id: 34 }] }] : [{ slot_type: { container_id: 'crafting_input' }, slots: [{ slot: 28, count: 1, item_stack_id: 99 }] }] }]
        }))
      }
      injectCrafting(bot)
      const recipe = { id: 564, type: 'shaped', width: 1, height: 1, result: { type: planksId, id: planksId, count: 4, metadata: 0 }, ingredients: [{ name: 'oak_log', id: logId, count: 1 }], requiresTable: false }
      await bot.craft(recipe, 1)

      const craftReq = sent.map(s => s.params?.requests?.[0]).find(r => r && r.actions.some(a => a.type_id === 'craft_recipe'))
      assert.ok(craftReq, 'a craft_recipe request is sent')
      const cr = craftReq.actions.find(a => a.type_id === 'craft_recipe')
      assert.strictEqual(cr.recipe_network_id, 564)
      const consume = craftReq.actions.find(a => a.type_id === 'consume')
      assert.strictEqual(consume.source.slot_type.container_id, 'crafting_input')
      assert.strictEqual(consume.source.stack_id, 99, 'consume uses the grid stack id from the place response')
      const take = craftReq.actions.find(a => a.type_id === 'take')
      assert.strictEqual(take.source.slot_type.container_id, 'creative_output')
      assert.strictEqual(take.source.slot, 50)
      assert.strictEqual(take.source.stack_id, craftReq.request_id, 'the output stack id is the request id')
      // result stored in the first free slot (hotbar 1 -> player slot 37), log consumed
      assert.ok(slots[37] && slots[37].type === planksId && slots[37].count === 4, 'crafted planks stored')
      assert.strictEqual(slots[37].stackId, 34, 'the crafted stack keeps the id the server gave it, so it can be moved or crafted with')
      assert.strictEqual(slots[36].count, 3, 'one log consumed from the stack')
    })

    it('craft asks for and takes every result of a recipe that gives something back', async function () {
      // A block of honey is made of four bottles of it and gives the bottles back.
      const reg = require('prismarine-registry')('bedrock_' + version)
      const id = name => reg.itemsByName[name].id
      const serializer = require('bedrock-protocol/src/transforms/serializer').createSerializer(version)
      const bot = new EventEmitter()
      bot.registry = reg
      const slots = new Array(46).fill(null)
      for (let i = 0; i < 4; i++) slots[36 + i] = { name: 'honey_bottle', type: id('honey_bottle'), count: 1, stackId: 10 + i }
      bot.inventory = { slots, items: () => slots.map((it, i) => it && Object.assign({}, it, { slot: i })).filter(Boolean), updateSlot: (i, item) => { slots[i] = item } }
      bot.currentWindow = { id: 0 }
      bot._bedrockItemFromNotch = (it) => ({ type: it.network_id, count: it.count })
      bot._client = new EventEmitter()
      let craft
      bot._client.queue = (name, params) => {
        const req = params.requests[0]
        const place = req.actions.find(a => a.type_id === 'place')
        if (!place) craft = { name, params }
        const containers = place
          ? [{ slot_type: { container_id: 'crafting_input' }, slots: [{ slot: place.destination.slot, count: 1, item_stack_id: 99 }] }]
          : req.actions.filter(a => a.type_id === 'take').map((a, i) => ({ slot_type: a.destination.slot_type, slots: [{ slot: a.destination.slot, count: a.count, item_stack_id: 200 + i }] }))
        setImmediate(() => bot._client.emit('item_stack_response', { responses: [{ request_id: req.request_id, status: 'ok', containers }] }))
      }
      injectCrafting(bot)
      const bottle = { type: 'valid', descriptor_type: 'name', name: 'minecraft:honey_bottle', count: 1 }
      bot._client.emit('crafting_data', { shaped_recipes: [{ recipe_id: 'minecraft:honey_block', network_id: 77, width: 2, height: 2, input: [bottle, bottle, bottle, bottle], output: [{ network_id: id('honey_block'), count: 1 }, { network_id: id('glass_bottle'), count: 4 }] }] })
      const [recipe] = bot.recipesAll('honey_block')
      assert.strictEqual(recipe.result.type, id('honey_block'), 'the recipe is known by what it is for')
      await bot.craft(recipe, 1)
      const asked = craft.params.requests[0].actions.slice(5)
      assert.deepStrictEqual(asked.map(a => [a.type_id, a.result_slot_id ?? a.count]), [['create', 0], ['take', 1], ['create', 1], ['take', 4]])
      assert.doesNotThrow(() => serializer.createPacketBuffer(craft), 'the request must serialize')
      assert.deepStrictEqual(slots.filter(Boolean).map(i => [i.type, i.count, i.stackId]), [[id('honey_block'), 1, 200], [id('glass_bottle'), 4, 201]], 'both are in the bag, with the ids the server gave them')
    })

    it('craft on a table places a shaped 3x3 recipe into the right grid cells (skipping gaps)', async function () {
      const { EventEmitter } = require('events')
      const registryLoader = require('prismarine-registry')
      const reg = registryLoader('bedrock_' + version)
      const chestId = reg.itemsByName.chest?.id ?? 54
      const planksId = reg.itemsByName.oak_planks.id
      const sent = []
      const bot = new EventEmitter()
      bot.registry = reg
      const slots = new Array(46).fill(null)
      slots[36] = { name: 'oak_planks', type: planksId, count: 64, stackId: 3 } // hotbar 0, plenty
      bot.inventory = { slots, items: () => slots.map((it, i) => it && Object.assign({}, it, { slot: i })).filter(Boolean), updateSlot: (i, item) => { slots[i] = item } }
      bot.currentWindow = null
      bot.openContainer = () => { bot.currentWindow = { id: 3, type: 'workbench' }; setImmediate(() => bot.emit('windowOpen', bot.currentWindow)) }
      bot._client = new EventEmitter()
      bot._client.queue = (name, params) => {
        sent.push({ name, params })
        if (name !== 'item_stack_request') return
        const req = params.requests[0]
        const isCraft = req.actions.some(a => a.type_id === 'craft_recipe')
        const placeSlot = (req.actions.find(a => a.type_id === 'place')?.destination?.slot)
        setImmediate(() => bot._client.emit('item_stack_response', { responses: [{ request_id: req.request_id, status: 'ok', containers: isCraft ? [] : [{ slot_type: { container_id: 'crafting_input' }, slots: [{ slot: placeSlot, count: 1, item_stack_id: 900 + placeSlot }] }] }] }))
      }
      injectCrafting(bot)
      const p = { name: 'oak_planks', id: planksId, count: 1 }
      const recipe = { id: 1054, type: 'shaped', width: 3, height: 3, result: { type: chestId, id: chestId, count: 1, metadata: 0 }, ingredients: new Array(8).fill(p), shape: [p, p, p, p, null, p, p, p, p], requiresTable: true }
      await bot.craft(recipe, 1, { name: 'crafting_table', position: { x: 0, y: 64, z: 0 } })

      const gridSlots = sent.filter(s => s.name === 'item_stack_request').map(s => s.params.requests[0].actions.find(a => a.type_id === 'place')).filter(Boolean).map(a => a.destination.slot).sort((a, b) => a - b)
      assert.deepStrictEqual(gridSlots, [32, 33, 34, 35, 37, 38, 39, 40], '3x3 ring maps to crafting_input 32-40 skipping the centre (36)')
      const craftReq = sent.map(s => s.params?.requests?.[0]).find(r => r && r.actions.some(a => a.type_id === 'craft_recipe'))
      assert.strictEqual(craftReq.actions.filter(a => a.type_id === 'consume').length, 8, 'consumes all eight grid items')
      assert.ok(slots.some(it => it && it.type === chestId), 'the crafted chest is stored')
    })

    it('craft closes the screen it opened, and closes one left open before opening a table', async function () {
      this.timeout(10000) // three crafts, with the adapter's pauses between places
      const { EventEmitter } = require('events')
      const reg = require('prismarine-registry')('bedrock_' + version)
      const planksId = reg.itemsByName.oak_planks.id
      const log = []
      const bot = new EventEmitter()
      bot.registry = reg
      const slots = new Array(46).fill(null)
      slots[36] = { name: 'oak_planks', type: planksId, count: 64, stackId: 3 }
      bot.inventory = { slots, items: () => slots.map((it, i) => it && Object.assign({}, it, { slot: i })).filter(Boolean), updateSlot: (i, item) => { slots[i] = item } }
      bot.currentWindow = null
      bot._client = new EventEmitter()
      bot.openInventory = () => { log.push('open inventory'); bot.currentWindow = { id: 1, type: 'inventory' } }
      bot.openContainer = () => {
        log.push('open table')
        bot.currentWindow = { id: 2, type: 'workbench' }
        setImmediate(() => bot.emit('windowOpen', bot.currentWindow))
      }
      bot.closeWindow = (w) => {
        log.push(`close ${w.type}`)
        bot.currentWindow = null
        setImmediate(() => bot._client.emit('container_close', { window_id: w.id }))
      }
      bot._client.queue = (name, params) => {
        if (name !== 'item_stack_request') return
        const req = params.requests[0]
        // Places go only into a grid that is open: the 2x2 one with the inventory screen, 32-40 with the table's.
        const place = req.actions.find(a => a.type_id === 'place')
        const ok = !place || (place.destination.slot >= 32 ? bot.currentWindow?.type === 'workbench' : bot.currentWindow?.type === 'inventory')
        setImmediate(() => bot._client.emit('item_stack_response', { responses: [{ request_id: req.request_id, status: ok ? 'ok' : 55, containers: [] }] }))
      }
      injectCrafting(bot)
      const p = { name: 'oak_planks', id: planksId, count: 1 }
      const table = { id: 2001, type: 'shaped', width: 2, height: 2, result: { type: 58, id: 58, count: 1, metadata: 0 }, ingredients: [p, p, p, p], shape: [p, p, p, p], requiresTable: false }
      await bot.craft(table, 1)
      assert.deepStrictEqual(log, ['open inventory', 'close inventory'], 'a craft in the bot\'s own grid closes the inventory screen after it')
      assert.strictEqual(bot.currentWindow, null)

      log.length = 0
      bot.currentWindow = { id: 1, type: 'inventory' } // left open by someone else
      const chest = { id: 2002, type: 'shaped', width: 3, height: 3, result: { type: 54, id: 54, count: 1, metadata: 0 }, ingredients: new Array(8).fill(p), shape: [p, p, p, p, null, p, p, p, p], requiresTable: true }
      await bot.craft(chest, 1, { name: 'crafting_table', position: { x: 0, y: 64, z: 0 } })
      assert.deepStrictEqual(log, ['close inventory', 'open table', 'close workbench'], 'the open screen goes before the table opens, and the table closes after')
      assert.strictEqual(bot.currentWindow, null)

      log.length = 0
      const already = { id: 1, type: 'inventory' }
      bot.currentWindow = already
      await bot.craft(table, 1)
      assert.deepStrictEqual(log, [], 'a screen open before a craft in the bot\'s own grid is left open')
      assert.strictEqual(bot.currentWindow, already)
    })

    it('craft throws for a table recipe without a table, and for a missing ingredient', async function () {
      const bot = makeBot()
      bot.inventory = { slots: new Array(46).fill(null), items: () => [], updateSlot: () => {} }
      bot.currentWindow = { id: 0 }
      bot._client.emit('crafting_data', craftingData)
      await assert.rejects(() => bot.craft({ id: 99, requiresTable: true, result: { type: 5, count: 1 }, ingredients: [] }), /crafting table/)
      await assert.rejects(() => bot.craft({ id: 1, requiresTable: false, result: { type: 5, count: 1 }, ingredients: [{ name: 'diamond' }] }), /missing ingredient/)
    })
  })
}
