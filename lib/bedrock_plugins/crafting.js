module.exports = inject

// Recipe book. The server sends every recipe in a crafting_data packet at login, split by type (shaped_recipes,
// shapeless_recipes, ...), each carrying its ingredients, its output (by item network id) and a recipe network id that
// the craft action references. This plugin parses the shaped and shapeless recipes into a queryable index and exposes
// bot.recipesFor / bot.recipesAll, matching the Java plugin's read surface. Executing a craft (placing ingredients in
// the grid and sending the item_stack_request) is a separate, server-authoritative step verified live; it is not done
// here. Packet shape verified against a real-client relay capture.
function inject (bot) {
  bot.craftingRecipes = []
  const byResult = new Map() // canonical item id -> recipe[]

  // What a recipe makes. Most make one thing; a few give something back as well (a cake its three buckets, a block of
  // honey its four bottles), after what they are for.
  const resultItems = (output) => (output || []).filter(o => o && o.network_id).map(o => {
    if (typeof bot._bedrockItemFromNotch === 'function') return bot._bedrockItemFromNotch(o)
    return { networkId: o.network_id, count: o.count }
  })

  const ingredient = (entry) => {
    if (!entry || entry.type === 'invalid' || entry.descriptor_type == null) return null
    if (entry.descriptor_type === 'item_tag') return { tag: entry.tag, count: entry.count ?? 1 }
    // A few ingredients are named with an aux value after them ("minecraft:bamboo:0"); the item is the name without it.
    const name = typeof entry.name === 'string' ? entry.name.replace(/^minecraft:/, '').replace(/:\d+$/, '') : entry.name
    const id = bot.registry?.itemsByName?.[name]?.id
    return { name, id, count: entry.count ?? 1 }
  }

  const parse = (raw, type) => {
    const results = resultItems(raw.output)
    const result = results[0]
    if (!result) return null
    const ingredients = (raw.input || []).map(ingredient).filter(Boolean)
    if (!ingredients.length) return null
    const width = raw.width
    const height = raw.height
    // Shaped recipes keep their positioned grid (row-major, nulls for empty cells) so craft can place each ingredient in
    // the right slot; shapeless recipes just list the ingredients.
    const shape = type === 'shaped' ? (raw.input || []).map(ingredient) : null
    // A 2x2 grid (the player inventory) can only make recipes up to 2x2 / 4 loose ingredients; larger needs a table.
    const requiresTable = type === 'shaped' ? (width > 2 || height > 2) : ingredients.length > 4
    return { id: raw.network_id, recipeId: raw.recipe_id, type, width, height, result, results, ingredients, shape, requiresTable }
  }

  bot._client.on('crafting_data', (packet) => {
    const recipes = []
    for (const raw of packet.shaped_recipes || []) { const r = parse(raw, 'shaped'); if (r) recipes.push(r) }
    for (const raw of packet.shapeless_recipes || []) { const r = parse(raw, 'shapeless'); if (r) recipes.push(r) }
    bot.craftingRecipes = recipes
    // Smithing-table recipes (netherite upgrades + armor trims) carry their own network_id, used as the craft_recipe id at
    // a smithing table (see bot.smithing in stations.js). Kept raw - each has {recipe_id, template, base, addition, network_id}.
    bot.smithingRecipes = packet.smithing_transform_recipes || []
    byResult.clear()
    for (const r of recipes) {
      const key = r.result.type ?? r.result.id ?? r.result.networkId
      if (key == null) continue
      if (!byResult.has(key)) byResult.set(key, [])
      byResult.get(key).push(r)
    }
    bot.emit('craftingRecipesReady', recipes.length)
  })

  // Which items fit a tag ingredient: the registry's members of the tag when it lists them, and otherwise a
  // name-substring match (planks/logs/wool-style tags). A listed tag goes by its list alone: "egg" is in the name of
  // every pair of leggings. Bedrock crafting_data usually lists concrete items, but a few recipes take a tag ("any planks").
  const tagMatcher = (rawTag) => {
    const tag = rawTag.replace(/^minecraft:/, '')
    const tags = bot.registry.itemTags || bot.registry.tags?.item || null
    const members = tags && (tags[rawTag] || tags[tag])
    if (Array.isArray(members)) {
      const names = new Set(members.map(n => String(n).replace(/^minecraft:/, '')))
      return (i) => names.has(i.name)
    }
    const base = tag.replace(/s$/, '')
    return (i) => Boolean(i.name && i.name.includes(base))
  }

  // Recipes producing itemType (a numeric item id or an item name). craftingTable=false keeps only 2x2 recipes. Mirrors
  // the Java plugin's shape closely enough for callers that select a recipe to then craft.
  // Whether the bot currently holds enough of every ingredient to craft the recipe (mineflayer-java's recipesFor only
  // returns craftable recipes; recipesAll ignores inventory).
  // Every ingredient counts: a named one the registry has no item for is never held, and a tag is held by the items
  // findIngredient would place for it. Skipping either let through a recipe the bot can't make (the server lists a
  // stick from bamboo before the one from planks), and craft then failed on the missing ingredient.
  const hasIngredients = (r) => {
    const items = bot.inventory?.items?.() || []
    const need = new Map()
    for (const ing of r.ingredients || []) {
      const key = ing.tag ? `#${ing.tag}` : ing.id
      const entry = need.get(key) || { ing, count: 0 }
      entry.count += ing.count || 1
      need.set(key, entry)
    }
    for (const { ing, count } of need.values()) {
      if (!ing.tag && ing.id == null) return false
      const fits = ing.tag ? tagMatcher(ing.tag) : (item) => item.type === ing.id
      if (items.filter(fits).reduce((n, item) => n + (item.count ?? 1), 0) < count) return false
    }
    return true
  }
  const listFor = (itemType, minResultCount, craftingTable) => {
    let id = itemType
    if (typeof itemType === 'string') id = bot.registry?.itemsByName?.[itemType.replace(/^minecraft:/, '')]?.id
    return (byResult.get(id) || []).filter(r => (craftingTable || !r.requiresTable) && (r.result.count ?? 1) >= minResultCount)
  }
  // recipesFor: only recipes the bot can actually make right now (has the ingredients), like Java.
  bot.recipesFor = (itemType, metadata = null, minResultCount = 1, craftingTable = false) => listFor(itemType, minResultCount, craftingTable).filter(hasIngredients)
  // recipesAll: every recipe for the item regardless of inventory.
  bot.recipesAll = (itemType, metadata = null, craftingTable = true) => listFor(itemType, 1, craftingTable)

  // Craft `count` batches of a recipe. Verified server-authoritative flow (BDS 1.26.45): with the inventory (2x2) or a
  // crafting-table screen open, place each ingredient into the crafting_input grid, then one item_stack_request that
  // begins the craft (craft_recipe), consumes the grid, and takes the result out of the output slot - container
  // 'creative_output' slot 50, whose stack id is the request id - into a free inventory slot. Player hotbar/inventory
  // use absolute Bedrock slots 0-35; the 2x2 grid is crafting_input slots 28-31 (row-major). Only 2x2 recipes with name
  // ingredients are supported here; 3x3 (a real crafting table) and item-tag ingredients are a follow-up.
  if (!bot._stackRequest) bot._stackRequest = { id: 1 }
  const nextStackId = () => { bot._stackRequest.id -= 2; return bot._stackRequest.id }
  const QUICK_BAR_START = 36
  const playerSlot = (bedrockSlot) => bedrockSlot < 9 ? QUICK_BAR_START + bedrockSlot : bedrockSlot
  const bedrockOf = (playerIndex) => playerIndex >= QUICK_BAR_START ? playerIndex - QUICK_BAR_START : playerIndex
  const invContainer = (bedrockSlot) => bedrockSlot < 9 ? 'hotbar' : 'inventory'
  const send = (name, packet) => { if (typeof bot._client.queue === 'function') bot._client.queue(name, packet); else bot._client.write(name, packet) }
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

  // Every craft/place request resolves with its own item_stack_response (status + containers), after `onAnswer` has seen
  // it: what an answer changes in the bot's own copies is changed as the packet is read, in the order of the packets.
  const ANSWER_MS = 4000
  const pendingCraft = new Map()
  bot._client.on('item_stack_response', (packet) => {
    for (const response of packet.responses || []) {
      const p = pendingCraft.get(response.request_id)
      if (!p) continue
      pendingCraft.delete(response.request_id)
      p(response)
    }
  })
  const sendRequest = (actionsFor, onAnswer) => {
    const id = nextStackId()
    const answered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pendingCraft.delete(id); onAnswer(null); reject(new Error('craft: no answer from the server')) }, ANSWER_MS)
      pendingCraft.set(id, (response) => { clearTimeout(timer); onAnswer(response); resolve({ id, response, status: response.status }) })
    })
    send('item_stack_request', { requests: [{ request_id: id, actions: actionsFor(id), custom_names: [], cause: -1 }] })
    return { id, answered }
  }
  // The stack id the server gave a slot, read from an item_stack_response (0 when the response does not mention it).
  const stackIdFromResponse = (response, containerId, slot) => {
    for (const c of response.containers || []) {
      if (c.slot_type?.container_id !== containerId) continue
      const s = (c.slots || []).find(x => x.slot === slot)
      if (s && s.item_stack_id != null) return s.item_stack_id
    }
    return 0
  }
  const fitsIngredient = (ing, item) => ing.name ? item.name === ing.name : Boolean(ing.tag) && tagMatcher(ing.tag)(item)
  const findIngredient = (ing) => {
    const items = bot.inventory?.items?.() || []
    return items.find(item => fitsIngredient(ing, item))
  }

  // --- The crafting grids ---
  // The server keeps what lies in a crafting grid when its screen closes, and when the player dies: the game's client
  // takes it back itself before it closes the screen. A cell that is taken refuses the next ingredient (status 50), so
  // the bot keeps its own copy of the grids and takes back what is in them the same way.
  const OWN_GRID = { base: 28, width: 2, cells: 4 } // open with the inventory screen
  const TABLE_GRID = { base: 32, width: 3, cells: 9 } // open with a crafting table's
  // cell -> { item, stackId, from }: what is there. A stack whose request is not answered yet goes by the request's id,
  // which the server takes for it, and `from` is the inventory slot it is coming out of.
  const grid = new Map()
  const gridCell = (cell, stackId) => ({ slot_type: { container_id: 'crafting_input' }, slot: cell, stack_id: stackId ?? 0 })
  const bagSlot = (slot, stackId) => ({ slot_type: { container_id: invContainer(slot) }, slot, stack_id: stackId ?? 0 })
  const copyOf = (item, count, stackId) => Object.assign(Object.create(Object.getPrototypeOf(item)), item, { count, stackId })

  // The server names what is in the grids as slots 28 to 40 of its 'ui' container: when a table opens, after a death,
  // and whenever it sends the whole inventory.
  const gridFromServer = (cell, networkItem) => {
    const item = typeof bot._bedrockItemFromNotch === 'function' ? bot._bedrockItemFromNotch(networkItem) : null
    if (item) grid.set(cell, { item, stackId: item.stackId })
    else grid.delete(cell)
  }
  bot._client.on('inventory_content', (packet) => {
    if (packet.window_id !== 'ui') return
    for (let cell = OWN_GRID.base; cell < TABLE_GRID.base + TABLE_GRID.cells; cell++) gridFromServer(cell, packet.input?.[cell])
  })
  bot._client.on('inventory_slot', (packet) => {
    if (packet.window_id === 'ui' && packet.slot >= OWN_GRID.base && packet.slot < TABLE_GRID.base + TABLE_GRID.cells) gridFromServer(packet.slot, packet.item)
  })

  // The inventory as it will be once every request sent so far is answered: what each of its 36 slots holds, or null.
  const bagToCome = () => {
    const bag = Array.from({ length: 36 }, (_, slot) => {
      const item = bot.inventory.slots[playerSlot(slot)]
      return item ? { item, count: item.count ?? 1, stackId: item.stackId } : null
    })
    for (const { from } of grid.values()) if (from != null) takeOne(bag, from)
    return bag
  }
  const takeOne = (bag, slot) => { if (bag[slot] && --bag[slot].count <= 0) bag[slot] = null }
  const sameStack = (a, b) => a.type === b.type && (a.metadata ?? 0) === (b.metadata ?? 0) && JSON.stringify(a.nbt ?? null) === JSON.stringify(b.nbt ?? null)
  const stackSizeOf = (item) => item.stackSize ?? bot.registry.itemsByName?.[item.name]?.stackSize ?? 64
  // Where `count` of an item goes in the inventory: onto stacks of it that have room, and the rest in an empty slot.
  // Gives [{ slot, count, stackId }] and puts them in `bag`, or null when there is no room for all of it.
  const roomFor = (bag, item, count, stackId) => {
    const places = []
    let left = count
    bag.forEach((there, slot) => {
      const fits = there && sameStack(there.item, item) ? Math.min(left, stackSizeOf(there.item) - there.count) : 0
      if (fits > 0) { places.push({ slot, count: fits, stackId: there.stackId }); left -= fits }
    })
    if (left > 0) {
      const slot = bag.indexOf(null)
      if (slot < 0) return null
      places.push({ slot, count: left, stackId: 0 })
    }
    for (const place of places) {
      if (bag[place.slot]) bag[place.slot].count += place.count
      else bag[place.slot] = { item, count: place.count, stackId }
    }
    return places
  }
  // What the server has put in the inventory at those places.
  const putInBag = (places, item, response) => {
    for (const { slot, count } of places) {
      const there = bot.inventory.slots[playerSlot(slot)]
      const stackId = stackIdFromResponse(response, invContainer(slot), slot) || there?.stackId
      bot.inventory.updateSlot(playerSlot(slot), copyOf(item, count + (there ? there.count : 0), stackId))
    }
  }

  // Take back what is in a grid, into the inventory, or onto the ground when there is no room for it. The grid's screen
  // has to be open. Every request is sent before this returns, so a screen may be closed right after it. Resolves once
  // the server has answered. What it refuses stays in the bot's copy, to be tried again.
  const emptyGrid = ({ base, cells }) => {
    const bag = bagToCome()
    const asked = []
    for (let cell = base; cell < base + cells; cell++) {
      const entry = grid.get(cell)
      if (!entry) continue
      const { item, stackId } = entry
      const count = item.count ?? 1
      const source = gridCell(cell, stackId)
      const places = roomFor(bag, item, count, stackId)
      const actions = places
        ? places.map(place => ({ type_id: 'place', legacy_type_id: 1, count: place.count, source, destination: bagSlot(place.slot, place.stackId) }))
        : [{ type_id: 'drop', legacy_type_id: 3, count, source, randomly: false }]
      asked.push(sendRequest(() => actions, (response) => {
        if (response?.status !== 'ok') return
        grid.delete(cell)
        if (places) putInBag(places, item, response)
      }).answered.catch(() => {}))
    }
    return Promise.all(asked)
  }
  const gridOf = (window) => {
    const type = window?.bedrockType ?? window?.type
    return type === 'inventory' ? OWN_GRID : type === 'workbench' ? TABLE_GRID : null
  }
  // Whoever closes the screen of a grid, what is in the grid comes back first. A dead player has no inventory for it: it
  // is taken back by the next craft there.
  if (typeof bot.closeWindow === 'function') {
    const closeWindow = bot.closeWindow
    bot.closeWindow = (window) => {
      const closing = gridOf(window || bot.currentWindow)
      if (closing && bot.isAlive !== false) emptyGrid(closing)
      return closeWindow(window)
    }
  }

  // Wait until the given container window is open (or a short timeout).
  const waitForWindow = () => new Promise((resolve) => {
    if (bot.currentWindow) return resolve(bot.currentWindow)
    const timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); resolve(bot.currentWindow) }, 3000)
    function onOpen (w) { clearTimeout(timer); resolve(w) }
    bot.once('windowOpen', onOpen)
  })
  // Row-major grid positions to place for a recipe: shaped recipes use their shape (aligned to the grid's top-left),
  // shapeless recipes fill the first N cells. gridWidth is 2 for the inventory grid, 3 for a crafting table.
  const placementsFor = (recipe, { base: gridBase, width: gridWidth }) => {
    const out = []
    if (recipe.type === 'shaped' && recipe.shape) {
      for (let idx = 0; idx < recipe.shape.length; idx++) {
        const ing = recipe.shape[idx]
        if (!ing) continue
        const r = Math.floor(idx / recipe.width)
        const c = idx % recipe.width
        out.push({ slot: gridBase + r * gridWidth + c, ing })
      }
    } else {
      recipe.ingredients.forEach((ing, i) => out.push({ slot: gridBase + Math.floor(i / gridWidth) * gridWidth + (i % gridWidth), ing }))
    }
    return out
  }

  bot.craft = async (recipe, count = 1, craftingTable = null) => {
    if (!recipe || recipe.id == null) throw new Error('craft: a recipe (from bot.recipesFor) is required')
    if (recipe.requiresTable && !craftingTable) throw new Error('craft: this recipe needs a crafting table')
    // Open the crafting surface: a real table (3x3, crafting_input 32-40) or the player inventory (2x2, 28-31). A screen
    // still open (the inventory, after a craft in the bot's own grid) is closed before a table is opened: waitForWindow
    // would take it for the table's, and every place into the table's grid was refused (status 55).
    let opened = null
    if (craftingTable) {
      if (typeof bot.openContainer !== 'function') throw new Error('craft: opening a crafting table needs the containers plugin')
      if (bot.currentWindow && typeof bot.closeWindow === 'function') {
        // The server echoes the close, and the echo clears whatever window is open by then: wait for it, so it can't
        // clear the table's.
        const echoed = new Promise((resolve) => {
          const timer = setTimeout(done, 1000)
          function done () { clearTimeout(timer); bot._client.removeListener('container_close', done); resolve() }
          bot._client.on('container_close', done)
        })
        bot.closeWindow(bot.currentWindow)
        await echoed
      }
      await bot.openContainer(craftingTable)
      opened = await waitForWindow()
    } else if (typeof bot.openInventory === 'function' && !bot.currentWindow) { bot.openInventory(); await wait(600); opened = bot.currentWindow }
    const surface = craftingTable ? TABLE_GRID : OWN_GRID
    // Why this craft can't go on: the bot died, or something else closed the screen.
    let stopped = null
    const onDeath = () => { stopped = stopped ?? 'the bot died' }
    const onClose = () => { stopped = stopped ?? 'the crafting screen was closed' }
    bot.on('death', onDeath)
    bot.on('windowClose', onClose)
    try {
      await craftIn(recipe, count, surface, () => { if (stopped) throw new Error(`craft: ${stopped}`) })
    } catch (error) {
      if (stopped) throw new Error(`craft: ${stopped}`)
      await emptyGrid(surface)
      throw error
    } finally {
      bot.removeListener('death', onDeath)
      bot.removeListener('windowClose', onClose)
      // As on Java, a craft leaves no screen open: close the one it opened, and leave one that was open before.
      if (opened && bot.currentWindow === opened && typeof bot.closeWindow === 'function') bot.closeWindow(opened)
    }
  }

  // Place, craft and take, `count` times, on the open crafting surface. `goOn` throws once the craft was stopped.
  const craftIn = async (recipe, count, surface, goOn) => {
    const Item = require('prismarine-item')(bot.registry)
    const results = recipe.results ?? [recipe.result]
    // Where each result goes in an inventory. It is asked before anything is placed, of the inventory the ingredients
    // will leave, and again as the craft is sent: something may have been picked up since.
    const roomForResults = (bag) => results.map((result) => {
      const places = roomFor(bag, result, result.count ?? 1)
      if (!places) throw new Error('craft: no free inventory slot for the result')
      return places
    })
    await emptyGrid(surface) // what an earlier craft left there
    for (let batch = 0; batch < count; batch++) {
      goOn()
      const placements = placementsFor(recipe, surface)
      const after = bagToCome()
      for (const { ing } of placements) {
        const slot = after.findIndex(there => there && fitsIngredient(ing, there.item))
        if (slot < 0) throw new Error(`craft: missing ingredient ${ing.name || ing.tag}`)
        takeOne(after, slot)
      }
      roomForResults(after)
      // Place each ingredient into its grid cell.
      for (const { slot: cell, ing } of placements) {
        goOn()
        const item = findIngredient(ing)
        if (!item) throw new Error(`craft: missing ingredient ${ing.name || ing.tag}`)
        const from = bedrockOf(item.slot)
        const placed = copyOf(item, 1)
        const place = sendRequest(() => [{ type_id: 'place', legacy_type_id: 1, count: 1, source: bagSlot(from, item.stackId), destination: gridCell(cell, 0) }], (response) => {
          grid.delete(cell)
          if (response?.status !== 'ok') return
          grid.set(cell, { item: placed, stackId: stackIdFromResponse(response, 'crafting_input', cell) })
          const inv = bot.inventory.slots[playerSlot(from)]
          if (inv) { inv.count -= 1; if (inv.count <= 0) bot.inventory.updateSlot(playerSlot(from), null) }
        })
        grid.set(cell, { item: placed, stackId: place.id, from })
        const { status } = await place.answered
        if (status !== 'ok') throw new Error(`craft: could not place an ingredient into the grid (status ${status})`)
        await wait(120)
      }
      goOn()
      // Begin the craft, consume the grid, and take each result into the inventory (the output stack id is the request
      // id). Of a recipe with more than one result, each is asked for by its place in the recipe before it is taken, and
      // the server refuses the craft (status 49 or 17) unless all of them are.
      const taken = roomForResults(bagToCome())
      const craft = sendRequest((id) => {
        const actions = [{ type_id: 'craft_recipe', legacy_type_id: 12, recipe_network_id: recipe.id, times_crafted: 1 }]
        for (const { slot: cell } of placements) actions.push({ type_id: 'consume', legacy_type_id: 5, count: 1, source: gridCell(cell, grid.get(cell)?.stackId) })
        results.forEach((result, i) => {
          if (results.length > 1) actions.push({ type_id: 'create', legacy_type_id: 6, result_slot_id: i })
          for (const place of taken[i]) actions.push({ type_id: 'take', legacy_type_id: 0, count: place.count, source: { slot_type: { container_id: 'creative_output' }, slot: 50, stack_id: id }, destination: bagSlot(place.slot, place.stackId) })
        })
        return actions
      }, (response) => {
        if (response?.status !== 'ok') return
        for (const { slot: cell } of placements) grid.delete(cell)
        // Mirror what was crafted into bot.inventory, with the stack id the server gave it. Every later request that
        // moves this stack has to name that id: without it the server refuses (status 49) to place the crafted item into
        // the grid for the next craft, to deposit it, or to toss it.
        results.forEach((result, i) => putInBag(taken[i], new Item(result.type ?? result.id, result.count, result.metadata ?? 0, result.nbt), response))
      })
      const { status } = await craft.answered
      if (status !== 'ok') throw new Error(`craft: the craft was rejected (status ${status})`)
      await wait(150)
    }
  }
}
