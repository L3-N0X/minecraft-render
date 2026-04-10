import { destroyRenderer, prepareRenderer, render } from './render.js'
import {
    destroySpriteRenderer,
    prepareSpriteRenderer,
    renderSprite,
} from './render-item.js'
import { renderBlockEntity } from './render-block-entity.js'
import { Jar } from './utils/jar.js'
import { Logger } from './utils/logger.js'
import type {
    AnimationMeta,
    BlockModel,
    Renderer,
    RendererOptions,
    SpriteRenderer,
    BlockEntityModelInfo,
} from './utils/types.js'
import merge from 'lodash/merge.js'

/**
 * Checks if a resolved BlockModel represents a 3D block model
 * (as opposed to a 2D item sprite with layer textures).
 */
function isBlockModel(model: BlockModel): boolean {
    // If it has elements, it's a 3D model
    if (model.elements && model.elements.length > 0) {
        return true
    }
    // If it has layer textures, it's a 2D sprite
    if (
        model.textures &&
        Object.keys(model.textures).some((key) => key.startsWith('layer'))
    ) {
        return false
    }
    // If it has textures but no layers and no elements, check parents
    // Models with textures like "top", "side", "particle" are block models
    if (model.textures && Object.keys(model.textures).length > 0) {
        const textureKeys = Object.keys(model.textures)
        const blockTexturePatterns = [
            'top',
            'bottom',
            'side',
            'front',
            'back',
            'north',
            'south',
            'east',
            'west',
            'up',
            'down',
            'particle',
            'all',
        ]
        if (textureKeys.some((key) => blockTexturePatterns.includes(key))) {
            return true
        }
    }
    return false
}

function resolveItemModel(
    modelNode: any
): { model: string; tints?: any[]; gui_light?: 'front' | 'side' } | null {
    if (!modelNode) return null

    // Handle the case where it's just a string or has a direct model property (old format/shorthand)
    if (typeof modelNode.model === 'string' && !modelNode.type) {
        return {
            model: modelNode.model,
            tints: modelNode.tints,
            gui_light: modelNode.gui_light,
        }
    }

    if (modelNode.type === 'minecraft:model') {
        return {
            model: modelNode.model,
            tints: modelNode.tints,
            gui_light: modelNode.gui_light,
        }
    }

    // Handle select and range_dispatch - check fallback
    if (
        modelNode.type === 'minecraft:select' ||
        modelNode.type === 'minecraft:range_dispatch'
    ) {
        // If it's a select on display_context, we should prioritize the GUI case
        if (
            modelNode.type === 'minecraft:select' &&
            modelNode.property === 'minecraft:display_context'
        ) {
            const guiCase = modelNode.cases?.find((c: any) => {
                if (Array.isArray(c.when)) return c.when.includes('gui')
                return c.when === 'gui'
            })
            if (guiCase) {
                return resolveItemModel(guiCase.model)
            }
        }

        if (modelNode.fallback) {
            return resolveItemModel(modelNode.fallback)
        }
        // If no fallback, try the first case as a last resort
        const entries = modelNode.cases || modelNode.entries
        if (entries && Array.isArray(entries) && entries.length > 0) {
            return resolveItemModel(entries[0].model)
        }
    }

    // Handle condition type - check on_false first (non-active state), then on_true
    if (modelNode.type === 'minecraft:condition') {
        if (modelNode.on_false) {
            return resolveItemModel(modelNode.on_false)
        }
        if (modelNode.on_true) {
            return resolveItemModel(modelNode.on_true)
        }
    }

    // Handle special type - use base model
    if (modelNode.type === 'minecraft:special') {
        return {
            model: modelNode.base,
            tints: modelNode.tints,
            gui_light: modelNode.gui_light,
        }
    }

    // Handle composite type - check each model in the array
    if (
        modelNode.type === 'minecraft:composite' &&
        Array.isArray(modelNode.models)
    ) {
        for (const subModel of modelNode.models) {
            const res = resolveItemModel(subModel)
            if (res) return res
        }
    }

    return null
}

function extractBlockEntityModel(modelNode: any): BlockEntityModelInfo | null {
    if (!modelNode) return null

    if (modelNode.type === 'minecraft:special') {
        const innerModel = modelNode.model
        if (!innerModel) return null

        const baseModel = modelNode.base?.replace(/^minecraft:/, '')

        const result: BlockEntityModelInfo = {
            blockEntityType: innerModel.type,
            baseModel: baseModel || '',
        }

        // Extract type-specific fields
        if (innerModel.color !== undefined) result.color = innerModel.color
        if (innerModel.kind !== undefined) result.kind = innerModel.kind
        if (innerModel.texture !== undefined)
            result.texture = innerModel.texture

        return result
    }

    // Handle select type - check fallback first, then cases
    if (modelNode.type === 'minecraft:select') {
        if (modelNode.fallback) {
            const fallbackResult = extractBlockEntityModel(modelNode.fallback)
            if (fallbackResult) return fallbackResult
        }

        if (modelNode.cases && Array.isArray(modelNode.cases)) {
            for (const caseObj of modelNode.cases) {
                if (caseObj.model) {
                    const caseResult = extractBlockEntityModel(caseObj.model)
                    if (caseResult) return caseResult
                }
            }
        }
    }

    // Handle condition type - check on_false first (non-active state), then on_true
    if (modelNode.type === 'minecraft:condition') {
        if (modelNode.on_false) {
            const falseResult = extractBlockEntityModel(modelNode.on_false)
            if (falseResult) return falseResult
        }

        if (modelNode.on_true) {
            const trueResult = extractBlockEntityModel(modelNode.on_true)
            if (trueResult) return trueResult
        }
    }

    // Handle composite type - check each model in the array
    if (
        modelNode.type === 'minecraft:composite' &&
        Array.isArray(modelNode.models)
    ) {
        for (const subModel of modelNode.models) {
            const subResult = extractBlockEntityModel(subModel)
            if (subResult) return subResult
        }
    }

    // Handle range_dispatch - check each case
    if (
        modelNode.type === 'minecraft:range_dispatch' &&
        Array.isArray(modelNode.cases)
    ) {
        for (const caseObj of modelNode.cases) {
            if (caseObj.model) {
                const caseResult = extractBlockEntityModel(caseObj.model)
                if (caseResult) return caseResult
            }
        }
    }

    return null
}

export class Minecraft {
    protected jar: Jar
    protected renderer!: Renderer | null
    protected _spriteRenderer: SpriteRenderer | null = null
    protected _cache: { [key: string]: any } = {}

    protected constructor(public file: string | Jar) {
        if (file instanceof Jar) {
            this.jar = file
        } else {
            this.jar = Jar.open(file)
        }
    }

    static open(file: string | Jar) {
        return new Minecraft(file)
    }

    async getBlockNameList(): Promise<string[]> {
        // Derive block names from assets/minecraft/items/ so the names always
        // match the item definition files, not the raw model filenames.
        const items = await this.getItemNameList()
        const names: string[] = []

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (!itemDefinition.model) continue

                const resolved = resolveItemModel(itemDefinition.model)
                if (!resolved || !resolved.model) continue

                let modelPath = resolved.model
                if (modelPath.startsWith('minecraft:')) {
                    modelPath = modelPath.substring('minecraft:'.length)
                }

                if (modelPath.startsWith('block/')) {
                    names.push(item)
                }
            } catch (e) {
                // Ignore missing files
            }
        }

        return names
    }

    async getItemNameList(): Promise<string[]> {
        return (await this.jar.entries('assets/minecraft/items'))
            .filter((entry) => entry.name.endsWith('.json'))
            .map((entry) =>
                entry.name.slice(
                    'assets/minecraft/items/'.length,
                    -'.json'.length
                )
            )
    }

    async getItemList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList()
        const models: BlockModel[] = []

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (itemDefinition.model) {
                    const resolved = resolveItemModel(itemDefinition.model)
                    if (!resolved || !resolved.model) continue

                    let modelPath = resolved.model
                    if (modelPath.startsWith('minecraft:')) {
                        modelPath = modelPath.substring('minecraft:'.length)
                    }

                    const model = await this.getModel(modelPath)
                    model.blockName = item

                    if (resolved.tints) {
                        model.tints = resolved.tints
                    }
                    if (resolved.gui_light) {
                        model.gui_light = resolved.gui_light
                    }
                    models.push(model)
                }
            } catch (e) {
                // Ignore errors
            }
        }

        return models
    }

    async getItemBlockList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList()
        const models: BlockModel[] = []

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (itemDefinition.model) {
                    // Skip blockentity types here, they are handled in getBlockEntityItemList
                    if (itemDefinition.model.type === 'minecraft:special') {
                        continue
                    }

                    const resolved = resolveItemModel(itemDefinition.model)
                    if (!resolved || !resolved.model) continue

                    let modelPath = resolved.model
                    if (modelPath.startsWith('minecraft:')) {
                        modelPath = modelPath.substring('minecraft:'.length)
                    }

                    if (modelPath.startsWith('block/')) {
                        // It is a block model!
                        const model = await this.getModel(modelPath)
                        model.blockName = item // Override the name so it saves as the item name

                        if (resolved.tints) {
                            model.tints = resolved.tints
                        }
                        if (resolved.gui_light) {
                            model.gui_light = resolved.gui_light
                        }
                        models.push(model)
                    }
                }
            } catch (e) {
                // Ignore errors (missing files etc)
            }
        }

        return models
    }

    /**
     * Returns items that should be rendered as 2D sprites (have layer textures).
     * This excludes items that resolve to 3D block models.
     */
    async getItemSpriteList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList()
        const models: BlockModel[] = []

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (!itemDefinition.model) continue

                // Skip blockentity types - they are handled separately
                if (itemDefinition.model.type === 'minecraft:special') {
                    continue
                }

                const resolved = resolveItemModel(itemDefinition.model)
                if (!resolved || !resolved.model) continue

                let modelPath = resolved.model
                if (modelPath.startsWith('minecraft:')) {
                    modelPath = modelPath.substring('minecraft:'.length)
                }

                const model = await this.getModel(modelPath)
                model.blockName = item

                // Only include if it's NOT a block model (i.e., has layer textures)
                if (!isBlockModel(model)) {
                    if (resolved.tints) {
                        model.tints = resolved.tints
                    }
                    if (resolved.gui_light) {
                        model.gui_light = resolved.gui_light
                    }
                    models.push(model)
                }
            } catch (e) {
                // Ignore errors
            }
        }

        return models
    }

    /**
     * Returns items that resolve to 3D block models (elements, no layer textures).
     * These are items like small_dripleaf where the item model references a block model as parent.
     * Output should go to the blocks folder and be rendered with the 3D renderer.
     */
    async getItemBlockModelList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList()
        const models: BlockModel[] = []

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (!itemDefinition.model) continue

                // Skip blockentity types - they are handled separately
                if (itemDefinition.model.type === 'minecraft:special') {
                    continue
                }

                const resolved = resolveItemModel(itemDefinition.model)
                if (!resolved || !resolved.model) continue

                let modelPath = resolved.model
                if (modelPath.startsWith('minecraft:')) {
                    modelPath = modelPath.substring('minecraft:'.length)
                }

                const model = await this.getModel(modelPath)
                model.blockName = item

                // Only include if it IS a block model (3D geometry, no layer textures)
                if (isBlockModel(model)) {
                    if (resolved.tints) {
                        model.tints = resolved.tints
                    }
                    if (resolved.gui_light) {
                        model.gui_light = resolved.gui_light
                    }
                    models.push(model)
                }
            } catch (e) {
                // Ignore errors
            }
        }

        return models
    }

    async getBlockEntityItemList(): Promise<BlockModel[]> {
        // Get all item names
        const items = await this.getItemNameList()
        const models: BlockModel[] = []

        // Define GLTF lookup table mapping blockentity model types to GLTF files
        const gltfLookup: { [key: string]: string } = {
            'minecraft:bed': 'bed.gltf',
            'minecraft:chest': 'chest.gltf',
            'minecraft:shulker_box': 'shulker_box.gltf',
            'minecraft:banner': 'banner.gltf',
            'minecraft:shield': 'shield.gltf',
            'minecraft:decorated_pot': 'decorated_pot.gltf',
            'minecraft:head': 'head_skeleton.gltf', // default, will be overridden by kind
            'minecraft:player_head': 'head_player.gltf',
            'minecraft:copper_golem_statue': 'copper_golem_statue.gltf',
            'minecraft:ender_chest': 'ender_chest.gltf',
            'minecraft:trapped_chest': 'trapped_chest.gltf',
            'minecraft:conduit': 'conduit.gltf',
        }

        // Head-specific mappings
        const headGltfLookup: { [key: string]: string } = {
            skeleton: 'head_skeleton.gltf',
            wither_skeleton: 'head_wither_skeleton.gltf',
            zombie: 'head_zombie.gltf',
            creeper: 'head_creeper.gltf',
            piglin: 'head_piglin.gltf',
            player: 'head_player.gltf',
            dragon: 'head_dragon.gltf',
        }

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(
                    `assets/minecraft/items/${item}.json`
                )

                if (!itemDefinition.model) continue

                // Extract blockentity model info
                const blockEntityInfo = extractBlockEntityModel(
                    itemDefinition.model
                )
                if (!blockEntityInfo) continue

                // Load the base model to get display transformations
                let baseModel: BlockModel | null = null
                if (blockEntityInfo.baseModel) {
                    try {
                        baseModel = await this.getModel(
                            blockEntityInfo.baseModel
                        )
                    } catch (e) {
                        // If base model fails to load, continue without transforms
                        Logger.warn(
                            () =>
                                `Could not load base model for ${item}: ${blockEntityInfo.baseModel}`
                        )
                    }
                }

                // Determine GLTF path
                let gltfFileName = ''
                if (
                    blockEntityInfo.blockEntityType === 'minecraft:head' &&
                    blockEntityInfo.kind
                ) {
                    // Handle head types blockentityly
                    gltfFileName =
                        headGltfLookup[blockEntityInfo.kind] ||
                        'head_skeleton.gltf'
                } else if (
                    blockEntityInfo.blockEntityType === 'minecraft:chest' &&
                    blockEntityInfo.texture
                ) {
                    // Handle chest types blockentityly based on texture
                    if (blockEntityInfo.texture === 'trapped') {
                        gltfFileName = 'trapped_chest.gltf'
                    } else if (blockEntityInfo.texture === 'ender') {
                        gltfFileName = 'ender_chest.gltf'
                    } else {
                        // normal or christmas chests use regular chest.gltf
                        gltfFileName = 'chest.gltf'
                    }
                } else {
                    gltfFileName =
                        gltfLookup[blockEntityInfo.blockEntityType] || ''
                }

                if (!gltfFileName) {
                    // Log as missing if no GLTF file found for this blockentity type
                    Logger.warn(
                        () =>
                            `Missing GLTF for ${blockEntityInfo.blockEntityType} [${item}]`
                    )
                    continue
                }

                // Construct the GLTF path
                const gltfPath = `./assets/${gltfFileName}`

                // Resolve texture path based on blockentity type
                let resolvedTexture: string | undefined
                let resolvedTextures: { [key: string]: string } | undefined
                if (blockEntityInfo.texture) {
                    if (blockEntityInfo.blockEntityType === 'minecraft:bed') {
                        resolvedTexture = `entity/bed/${blockEntityInfo.texture.replace(/^minecraft:/, '')}`
                    } else if (
                        blockEntityInfo.blockEntityType === 'minecraft:chest'
                    ) {
                        resolvedTexture = `entity/chest/${blockEntityInfo.texture.replace(/^minecraft:/, '')}`
                    } else if (
                        blockEntityInfo.blockEntityType ===
                        'minecraft:shulker_box'
                    ) {
                        resolvedTexture = `entity/shulker/${blockEntityInfo.texture.replace(/^minecraft:/, '')}`
                    } else if (
                        blockEntityInfo.blockEntityType === 'minecraft:head'
                    ) {
                        if (blockEntityInfo.texture) {
                            // Use custom texture if provided
                            resolvedTexture = blockEntityInfo.texture.replace(
                                /^minecraft:/,
                                ''
                            )
                        } else {
                            // Use default texture based on kind
                            resolvedTexture = `entity/${blockEntityInfo.kind || 'skeleton'}/${blockEntityInfo.kind || 'skeleton'}`
                        }
                    } else if (
                        blockEntityInfo.blockEntityType ===
                            'minecraft:banner' &&
                        blockEntityInfo.color
                    ) {
                        // Banner textures are handled in render-block-entity.ts via composite
                        resolvedTexture = undefined
                    } else if (
                        blockEntityInfo.blockEntityType ===
                        'minecraft:copper_golem_statue'
                    ) {
                        // Copper golem texture resolution with path normalization
                        const tex = blockEntityInfo.texture
                            .replace(/^minecraft:/, '')
                            .replace(/^textures\//, '')
                            .replace(/\.png$/, '')
                        resolvedTextures = {
                            copper_golem_statue: tex,
                        }
                    }
                } else if (
                    blockEntityInfo.blockEntityType ===
                    'minecraft:decorated_pot'
                ) {
                    resolvedTextures = {
                        decorated_pot_base:
                            'entity/decorated_pot/decorated_pot_base',
                        decorated_pot_side:
                            'entity/decorated_pot/decorated_pot_side',
                    }
                } else if (
                    blockEntityInfo.blockEntityType === 'minecraft:head' &&
                    blockEntityInfo.kind
                ) {
                    // Map head kind to its actual texture path in the jar
                    const headTexturePaths: { [key: string]: string } = {
                        skeleton: 'entity/skeleton/skeleton',
                        wither_skeleton: 'entity/skeleton/wither_skeleton',
                        zombie: 'entity/zombie/zombie',
                        creeper: 'entity/creeper/creeper',
                        piglin: 'entity/piglin/piglin',
                        dragon: 'entity/enderdragon/dragon',
                        player: 'entity/player/wide/steve',
                    }
                    resolvedTexture =
                        headTexturePaths[blockEntityInfo.kind] ??
                        `entity/${blockEntityInfo.kind}/${blockEntityInfo.kind}`
                } else if (
                    blockEntityInfo.blockEntityType === 'minecraft:conduit'
                ) {
                    resolvedTexture = 'entity/conduit/base'
                }

                // Create the BlockModel with all required information
                const model: BlockModel = {
                    blockName: item,
                    blockentityType: blockEntityInfo.blockEntityType,
                    color: blockEntityInfo.color,
                    gui_light:
                        itemDefinition.model.gui_light || baseModel?.gui_light,
                    resolvedTexture: resolvedTexture,
                    resolvedTextures: resolvedTextures,
                    gltfPath: gltfPath,
                }

                // Copy display transforms from base model if available
                if (baseModel?.display?.gui) {
                    if (!model.display) model.display = {}
                    model.display.gui = baseModel.display.gui
                }

                models.push(model)
            } catch (e) {
                // Ignore errors for individual items
                Logger.warn(
                    () =>
                        `Could not process blockentity item ${item}: ${e instanceof Error ? e.message : String(e)}`
                )
            }
        }

        return models
    }

    async getBlockList(): Promise<BlockModel[]> {
        // Route through getItemBlockList so every model is looked up via the
        // item definition and the output blockName is the item file name
        // (e.g. "acacia_button"), never the raw model name
        // (e.g. "acacia_button_inventory").
        return this.getItemBlockList()
    }

    async getModelFile<T = BlockModel>(name = 'block/block'): Promise<T> {
        if (name.startsWith('minecraft:')) {
            name = name.substring('minecraft:'.length)
        }

        if (name.indexOf('/') == -1) {
            name = `block/${name}`
        }

        const path = `assets/minecraft/models/${name}.json`

        try {
            if (this._cache[path]) {
                return JSON.parse(JSON.stringify(this._cache[path]))
            }

            this._cache[path] = await this.jar.readJson(path)

            return this._cache[path]
        } catch (e) {
            throw new Error(`Unable to find model file: ${path}`)
        }
    }

    async getTextureFile(name: string = '') {
        name = name ?? ''
        if (name.startsWith('minecraft:')) {
            name = name.substring('minecraft:'.length)
        }

        const path = `assets/minecraft/textures/${name}.png`

        try {
            return await this.jar.read(path)
        } catch (e) {
            throw new Error(`Unable to find texture file: ${path}`)
        }
    }

    async getTextureMetadata(name: string = ''): Promise<AnimationMeta | null> {
        name = name ?? ''
        if (name.startsWith('minecraft:')) {
            name = name.substring('minecraft:'.length)
        }

        const path = `assets/minecraft/textures/${name}.png.mcmeta`

        try {
            return await this.jar.readJson(path)
        } catch (e) {
            return null
        }
    }

    async *render(blocks: BlockModel[], options?: RendererOptions) {
        try {
            await this.prepareRenderEnvironment(options)

            for (const block of blocks) {
                yield await render(this, block)
            }
        } finally {
            await this.cleanupRenderEnvironment()
        }
    }

    /**
     * Renders each item in `blocks` as a pixel-art sprite (2D, nearest-neighbour
     * upscaling). Only items that carry layer textures (layer0, layer1 …) are
     * rendered; items backed by full 3D block models are yielded with a `skip`
     * reason so callers can decide how to handle them.
     *
     * Animation is supported: items whose textures have an `.mcmeta` sidecar
     * are returned as APNGs when `options.animation` is `true` (the default).
     */
    async *renderSprites(blocks: BlockModel[], options?: RendererOptions) {
        try {
            await this.prepareSpriteRenderEnvironment(options)

            for (const block of blocks) {
                yield await renderSprite(this, block)
            }
        } finally {
            await this.cleanupSpriteRenderEnvironment()
        }
    }

    async *renderBlockEntities(
        blocks: BlockModel[],
        options?: RendererOptions
    ) {
        try {
            await this.prepareRenderEnvironment(options)

            for (const block of blocks) {
                yield await renderBlockEntity(this, block)
            }
        } finally {
            await this.cleanupRenderEnvironment()
        }
    }

    async getModel(blockName: string): Promise<BlockModel> {
        let { parent, ...model } = await this.getModelFile(blockName)

        if (parent) {
            // "builtin/*" models (e.g. builtin/generated, builtin/entity) are
            // virtual Minecraft model types that have no JSON file on disk.
            // We treat them as terminal roots and stop recursion here.
            const normalizedParent = parent.startsWith('minecraft:')
                ? parent.substring('minecraft:'.length)
                : parent
            const isBuiltin = normalizedParent.startsWith('builtin/')

            if (!isBuiltin) {
                model = merge({}, await this.getModel(parent), model)
            }

            if (!model.parents) {
                model.parents = []
            }

            model.parents.push(parent)
        }

        return merge(model, { blockName })
    }

    async close() {
        await this.jar.close()
    }

    async prepareRenderEnvironment(options: RendererOptions = {}) {
        this.renderer = await prepareRenderer(options)
    }

    async cleanupRenderEnvironment() {
        if (!this.renderer) return
        await destroyRenderer(this.renderer)
        this.renderer = null
    }

    getRenderer() {
        return this.renderer!
    }

    prepareSpriteRenderEnvironment(options: RendererOptions = {}) {
        this._spriteRenderer = prepareSpriteRenderer(options)
    }

    cleanupSpriteRenderEnvironment() {
        if (!this._spriteRenderer) return
        destroySpriteRenderer(this._spriteRenderer)
        this._spriteRenderer = null
    }

    getSpriteRenderer() {
        return this._spriteRenderer
    }
}
