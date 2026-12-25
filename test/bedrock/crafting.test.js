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

// A bot in front of a stand-in for the server that keeps an inventory and the crafting grids as a real one does (seen on
// 1.26.70): a place onto a taken cell is refused with 50, a stack that isn't where a request says with 49, and a grid
// whose screen isn't open with 65; a stack goes by its request's id until the answer; and neither closing a screen nor
// dying empties a grid. `holding` is [slot, name, count] of the inventory, by the server's slots.
function craftingBot (version, holding = []) {
  const reg = require('prismarine-registry')('bedrock_' + version)
  const Item = require('prismarine-item')(reg)
  const windows = require('prismarine-windows')(reg)
  const bot = new EventEmitter()
  const javaSlot = slot => slot < 9 ? 36 + slot : slot
  let ids = 100
  const stack = (name, count) => ({ name, count, id: ids++ })
  const server = { bag: new Array(36).fill(null), grid: {}, screen: null, dropped: [], placed: 0, onPlaced: () => {} }
  const at = ({ slot_type: { container_id: container }, slot }) => container === 'crafting_input' ? [server.grid, slot] : [server.bag, slot]
  const itemOf = s => s ? Object.assign(new Item(reg.itemsByName[s.name].id, s.count), { stackId: s.id }) : null
  const recipes = new Map()
  server.sendBag = () => {
    server.bag.forEach((s, slot) => bot.inventory.updateSlot(javaSlot(slot), itemOf(s)))
    bot._client.emit('inventory_content', { window_id: 'ui', input: Array.from({ length: 54 }, (_, cell) => server.grid[cell] ? { stack: server.grid[cell] } : { network_id: 0 }) })
  }
  const run = (request) => {
    const changed = new Map()
    let made = null
    const note = (where) => changed.set(where.slot_type.container_id + where.slot, where)
    for (const a of request.actions) {
      if (a.type_id === 'craft_recipe') { made = { ...recipes.get(a.recipe_network_id) }; continue }
      if (a.type_id === 'take') {
        const [to, slot] = at(a.destination)
        if (a.source.stack_id !== request.request_id || !made || made.count < a.count) return 49
        if ((to[slot]?.id ?? 0) !== a.destination.stack_id) return 50
        made.count -= a.count
        if (to[slot]) to[slot].count += a.count
        else to[slot] = stack(made.name, a.count)
        note(a.destination)
        continue
      }
      for (const where of [a.source, a.destination]) {
        if (where?.slot_type.container_id === 'crafting_input' && server.screen !== (where.slot < 32 ? 'inventory' : 'workbench')) return 65
      }
      const [from, slot] = at(a.source)
      const there = from[slot]
      if (!there || (there.id !== a.source.stack_id && there.request !== a.source.stack_id) || there.count < a.count) return 49
      if (a.type_id === 'place') {
        const [to, dest] = at(a.destination)
        if ((to[dest]?.id ?? 0) !== a.destination.stack_id && to[dest]?.request !== a.destination.stack_id) return 50
        if (to[dest]) to[dest].count += a.count
        else to[dest] = { ...(there.count === a.count ? there : stack(there.name, a.count)), count: a.count, request: request.request_id }
        note(a.destination)
      } else if (a.type_id === 'drop') server.dropped.push([there.name, a.count])
      there.count -= a.count
      if (!there.count) from[slot] = null
      note(a.source)
    }
    return [...changed.values()].map(where => {
      const [box, slot] = at(where)
      return { slot_type: where.slot_type, slots: [{ slot, count: box[slot]?.count ?? 0, item_stack_id: box[slot]?.id }] }
    })
  }
  bot.registry = reg
  bot.isAlive = true
  bot.inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  bot.currentWindow = null
  bot._client = new EventEmitter()
  bot._bedrockItemFromNotch = it => it?.stack ? itemOf(it.stack) : it?.network_id ? new Item(it.network_id, it.count) : null
  bot._client.queue = (name, params) => {
    if (name !== 'item_stack_request') return
    const request = JSON.parse(JSON.stringify(params.requests[0]))
    if (server.silent) return
    const craft = request.actions.some(a => a.type_id === 'craft_recipe')
    if (craft && server.beforeCraft) server.beforeCraft()
    const before = JSON.stringify([server.bag, server.grid])
    const outcome = run(request)
    const ok = Array.isArray(outcome)
    if (!ok) [server.bag, server.grid] = JSON.parse(before)
    setImmediate(() => {
      bot._client.emit('item_stack_response', { responses: [{ request_id: request.request_id, status: ok ? 'ok' : outcome, containers: ok ? outcome : [] }] })
      if (ok && !craft && request.actions[0].destination?.slot_type.container_id === 'crafting_input') server.onPlaced(++server.placed)
    })
  }
  const open = (type) => { server.screen = type; bot.currentWindow = { id: 1, type }; bot.emit('windowOpen', bot.currentWindow) }
  bot.openInventory = () => open('inventory')
  bot.openContainer = async () => { setImmediate(() => { open('workbench'); server.sendBag() }) }
  bot.closeWindow = (window) => { server.screen = null; bot.currentWindow = null; bot.emit('windowClose', window) }
  injectCrafting(bot)
  for (const [slot, name, count] of holding) server.bag[slot] = stack(name, count)
  server.sendBag()
  const recipe = (id, output, count, input) => {
    recipes.set(id, { name: output, count })
    const cells = input.map(name => name ? { type: 'valid', descriptor_type: 'name', name: 'minecraft:' + name, count: 1 } : { type: 'invalid' })
    const width = Math.ceil(Math.sqrt(input.length))
    return { recipe_id: 'test:' + output, network_id: id, width, height: input.length / width, input: cells, output: [{ network_id: reg.itemsByName[output].id, count }] }
  }
  bot._client.emit('crafting_data', { shaped_recipes: [recipe(1, 'oak_planks', 4, ['oak_log']), recipe(2, 'crafting_table', 1, new Array(4).fill('oak_planks')), recipe(3, 'chest', 1, ['oak_planks', 'oak_planks', 'oak_planks', 'oak_planks', null, 'oak_planks', 'oak_planks', 'oak_planks', 'oak_planks'])] })
  const counted = list => list.filter(Boolean).reduce((sum, { name, count }) => ({ ...sum, [name]: (sum[name] ?? 0) + count }), {})
  return {
    bot,
    server,
    craft: (name, count) => bot.craft(bot.recipesAll(name)[0], count, name === 'chest' ? { name: 'crafting_table' } : null),
    // What the server holds; the bot's own copy has to be the same, slot for slot and id for id.
    held: () => {
      server.bag.forEach((s, slot) => {
        const mine = bot.inventory.slots[javaSlot(slot)]
        assert.deepStrictEqual(mine && [mine.name, mine.count, mine.stackId], s && [s.name, s.count, s.id], `the bot's own copy of slot ${slot}`)
      })
      return counted(server.bag)
    },
    inGrid: () => counted(Object.values(server.grid))
  }
}
// Every slot but the first `from` taken, by things that don't stack.
const swords = (from, to = 36) => Array.from({ length: to - from }, (_, i) => [from + i, 'wooden_sword', 1])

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

    describe('the crafting grid', function () {
      this.timeout(10000) // the adapter waits a moment after every place

      it('a craft with no room for the result says so before it puts anything in the grid', async function () {
        const { server, craft, held, inGrid } = craftingBot(version, [[0, 'oak_log', 2], ...swords(1)])
        for (let i = 0; i < 2; i++) await assert.rejects(() => craft('oak_planks'), /no free inventory slot for the result/)
        assert.strictEqual(server.placed, 0)
        assert.deepStrictEqual(inGrid(), {})
        assert.deepStrictEqual(held(), { oak_log: 2, wooden_sword: 35 })
        server.bag[5] = null
        server.sendBag()
        await craft('oak_planks')
        assert.deepStrictEqual(held(), { oak_log: 1, wooden_sword: 34, oak_planks: 4 }, 'and goes through once there is room')
      })

      it('the slot the ingredients leave empty is room, and so is a stack of the same thing', async function () {
        const last = craftingBot(version, [[0, 'oak_log', 1], ...swords(1)])
        await last.craft('oak_planks')
        assert.deepStrictEqual(last.held(), { wooden_sword: 35, oak_planks: 4 })
        const joined = craftingBot(version, [[0, 'oak_log', 3], [1, 'oak_planks', 62], [2, 'oak_planks', 60], ...swords(3)])
        await joined.craft('oak_planks')
        assert.deepStrictEqual(joined.held(), { oak_log: 2, wooden_sword: 33, oak_planks: 126 }, 'over two stacks')
        await assert.rejects(() => joined.craft('oak_planks'), /no free inventory slot/, 'room for two of four is not enough')
      })

      it('a missing ingredient is told before anything is placed', async function () {
        const { bot, server, held } = craftingBot(version, [[0, 'oak_planks', 3]])
        await assert.rejects(() => bot.craft(bot.recipesAll('crafting_table')[0], 1), /missing ingredient/)
        assert.strictEqual(server.placed, 0)
        assert.deepStrictEqual(held(), { oak_planks: 3 })
      })

      it('a craft the server refuses leaves nothing in the grid, on the ground when the inventory is full', async function () {
        const { server, craft, held, inGrid } = craftingBot(version, [[0, 'oak_log', 1], ...swords(1)])
        // Something is picked up into the slot the log left, just before the craft.
        server.beforeCraft = () => { server.bag[0] = { name: 'diamond', count: 1, id: 7 }; server.sendBag() }
        await assert.rejects(() => craft('oak_planks'), /rejected \(status 50\)/)
        assert.deepStrictEqual(inGrid(), {})
        assert.deepStrictEqual(server.dropped, [['oak_log', 1]])
        assert.deepStrictEqual(held(), { diamond: 1, wooden_sword: 35 })
        server.beforeCraft = null
        server.bag[0] = { name: 'oak_log', count: 1, id: 8 }
        server.sendBag()
        await craft('oak_planks')
        assert.deepStrictEqual(held(), { oak_planks: 4, wooden_sword: 35 }, 'and the next one goes through')
      })

      for (const [product, needs] of [['crafting_table', 4], ['chest', 8]]) {
        it(`a ${product} whose screen is closed partway gives its ingredients back`, async function () {
          for (const during of ['between two places', 'while a place is on its way']) {
            const { bot, server, craft, held, inGrid } = craftingBot(version, [[0, 'oak_planks', needs]])
            server.onPlaced = (n) => {
              if (n !== 3) return
              if (during === 'between two places') return bot.closeWindow(bot.currentWindow)
              const queue = bot._client.queue
              bot._client.queue = (...args) => { bot._client.queue = queue; queue(...args); Promise.resolve().then(() => bot.closeWindow(bot.currentWindow)) }
            }
            await assert.rejects(() => craft(product), /the crafting screen was closed/, during)
            await new Promise(resolve => setTimeout(resolve, 20))
            assert.deepStrictEqual(inGrid(), {}, during)
            assert.deepStrictEqual(held(), { oak_planks: needs }, during)
            server.onPlaced = () => {}
            await craft(product)
            assert.deepStrictEqual(held(), { [product]: 1 }, 'and the next one goes through')
          }
        })
      }

      it('what a death leaves in the grid is taken back by the next craft', async function () {
        const { bot, server, craft, held, inGrid } = craftingBot(version, [[0, 'oak_planks', 9]])
        server.onPlaced = (n) => { if (n === 2) { bot.isAlive = false; server.bag.fill(null); server.sendBag(); bot.emit('death') } }
        await assert.rejects(() => craft('crafting_table'), /the bot died/)
        assert.deepStrictEqual(inGrid(), { oak_planks: 2 }, 'a dead player takes nothing back')
        bot.isAlive = true
        server.bag[4] = { name: 'oak_planks', count: 4, id: 9 }
        server.sendBag()
        await craft('crafting_table')
        assert.deepStrictEqual(inGrid(), {})
        assert.deepStrictEqual(held(), { crafting_table: 1, oak_planks: 2 })
      })

      it('what the server says is in the grid is taken back before a craft', async function () {
        const { server, craft, held, inGrid } = craftingBot(version, [[0, 'oak_log', 1], [1, 'stick', 64]])
        server.grid[28] = { name: 'stick', count: 3, id: 50 }
        server.grid[33] = { name: 'diamond', count: 1, id: 51 }
        server.sendBag()
        await craft('oak_planks')
        assert.deepStrictEqual(held(), { oak_planks: 4, stick: 67 })
        assert.deepStrictEqual(inGrid(), { diamond: 1 }, 'the grid of a table opens with a table only')
      })

      it('a craft the server never answers fails', async function () {
        const { server, craft } = craftingBot(version, [[0, 'oak_log', 1]])
        server.silent = true
        await assert.rejects(() => craft('oak_planks'), /no answer from the server/)
      })
    })
  })
}
