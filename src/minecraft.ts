import { destroyRenderer, prepareRenderer, render } from "./render.js";
import { destroySpriteRenderer, prepareSpriteRenderer, renderSprite } from "./render-item.js";
import { renderBlockEntity } from "./render-block-entity.js";
import { Jar } from "./utils/jar.js";
import type { AnimationMeta, BlockModel, Renderer, RendererOptions, SpriteRenderer } from "./utils/types.js";
import merge from "lodash/merge.js";
import * as fs from "fs";
import * as path from "path";

export class Minecraft {
    protected jar: Jar;
    protected renderer!: Renderer | null;
    protected _spriteRenderer: SpriteRenderer | null = null;
    protected _cache: { [key: string]: any } = {};

    protected constructor(public file: string | Jar) {
        if (file instanceof Jar) {
            this.jar = file;
        } else {
            this.jar = Jar.open(file);
        }
    }

    static open(file: string | Jar) {
        return new Minecraft(file);
    }

    async getBlockNameList(): Promise<string[]> {
        return (await this.jar.entries("assets/minecraft/models/block"))
            .filter((entry) => entry.name.endsWith(".json"))
            .map((entry) => entry.name.slice("assets/minecraft/models/block/".length, -".json".length))
            .filter((name) => {
                if (
                    (name.includes("_shelf") && !name.endsWith("_shelf_inventory")) ||
                    (name.includes("chiseled_bookshelf") && !name.endsWith("chiseled_bookshelf_inventory")) ||
                    name.includes("_log_horizontal")
                ) {
                    return false;
                }
                return true;
            });
    }

    async getItemNameList(): Promise<string[]> {
        return (await this.jar.entries("assets/minecraft/items"))
            .filter((entry) => entry.name.endsWith(".json"))
            .map((entry) => entry.name.slice("assets/minecraft/items/".length, -".json".length));
    }

    async getItemList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList();
        const models: BlockModel[] = [];

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(`assets/minecraft/items/${item}.json`);

                if (itemDefinition.model) {
                    let modelPath = itemDefinition.model.model;
                    let model_type = itemDefinition.model.type;
                    if (model_type === "minecraft:select") {
                        modelPath = itemDefinition.model.fallback.model;
                    }

                    if (modelPath.startsWith("minecraft:")) {
                        modelPath = modelPath.substring("minecraft:".length);
                    }

                    const model = await this.getModel(modelPath);
                    model.blockName = item;

                    // For minecraft:select, tints are nested inside the fallback model
                    // definition, not at the top-level model object.
                    const tints =
                        model_type === "minecraft:select" ? itemDefinition.model.fallback?.tints : itemDefinition.model.tints;
                    if (tints) {
                        model.tints = tints;
                    }
                    models.push(model);
                }
            } catch (e) {
                // Ignore errors
            }
        }

        return models;
    }

    async getItemBlockList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList();
        const models: BlockModel[] = [];

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(`assets/minecraft/items/${item}.json`);

                if (itemDefinition.model) {
                    let modelPath = itemDefinition.model.model;
                    let model_type = itemDefinition.model.type;

                    // Skip special types here, they are handled in getSpecialItemList
                    if (model_type === "minecraft:special") {
                        continue;
                    }

                    if (model_type === "minecraft:select") {
                        // This is either a block or item model which has multiple variants
                        // We just use the fallback variant
                        modelPath = itemDefinition.model.fallback.model;
                    }

                    if (modelPath.startsWith("minecraft:")) {
                        modelPath = modelPath.substring("minecraft:".length);
                    }

                    if (modelPath.startsWith("block/")) {
                        // It is a block model!
                        const model = await this.getModel(modelPath);
                        model.blockName = item; // Override the name so it saves as the item name

                        // For minecraft:select, tints are nested inside the fallback model
                        // definition, not at the top-level model object.
                        const tints =
                            model_type === "minecraft:select" ? itemDefinition.model.fallback?.tints : itemDefinition.model.tints;
                        if (tints) {
                            model.tints = tints;
                        }
                        models.push(model);
                    }
                }
            } catch (e) {
                // Ignore errors (missing files etc)
            }
        }

        return models;
    }

    async getSpecialItemList(): Promise<BlockModel[]> {
        const items = await this.getItemNameList();
        const models: BlockModel[] = [];
        const jemFolder = path.join(process.cwd(), "blockentity_models");

        // Pre-load available JEM models
        const jemFiles = fs.readdirSync(jemFolder).filter((f) => f.endsWith(".json"));
        const jemCache: { [key: string]: any } = {};
        for (const file of jemFiles) {
            const name = file.replace(".json", "");
            jemCache[name] = JSON.parse(fs.readFileSync(path.join(jemFolder, file), "utf-8"));
        }

        for (const item of items) {
            try {
                const itemDefinition = await this.jar.readJson(`assets/minecraft/items/${item}.json`);

                if (itemDefinition.model && itemDefinition.model.type === "minecraft:special") {
                    const baseModelPath = itemDefinition.model.base.replace("minecraft:", "");
                    const specialType = itemDefinition.model.model.type.replace("minecraft:", "");

                    // Get the base model for display transforms
                    let baseModel = await this.getModel(baseModelPath);
                    baseModel.blockName = item;
                    baseModel.specialType = specialType;

                    // Find matching JEM model
                    // Mapping: specialType -> jem filename
                    let jemModelName = specialType;
                    if (specialType === "head" || specialType === "player_head") {
                        // Skull types depend on "kind"
                        const kind = itemDefinition.model.model.kind;
                        if (kind) {
                            jemModelName = `head_${kind}`;
                        } else {
                            jemModelName = "head_skeleton"; // Default?
                        }
                    } else if (specialType === "shield") {
                        jemModelName = "shield";
                    } else if (specialType === "banner") {
                        jemModelName = "banner";
                    } else if (specialType === "trident") {
                        jemModelName = "trident"; // If we have it
                    } else if (specialType === "bed") {
                        jemModelName = "bed";
                    } else if (specialType === "chest") {
                        jemModelName = "chest";
                    } else if (specialType === "shulker_box") {
                        jemModelName = "shulker_box";
                    } else if (specialType === "decorated_pot") {
                        jemModelName = "decorated_pot";
                    }

                    // Handle chest variants (ender_chest, trapped_chest)
                    if (item === "ender_chest") jemModelName = "ender_chest";
                    if (item === "trapped_chest") jemModelName = "trapped_chest";

                    if (jemCache[jemModelName]) {
                        baseModel.jemModel = jemCache[jemModelName];

                        // Resolve texture
                        // The item definition often contains texture info in the model payload
                        // e.g. "texture": "minecraft:black" for beds
                        // or "texture": "minecraft:copper" for chests

                        const specialData = itemDefinition.model.model;

                        if (specialData.texture) {
                            // E.g. "minecraft:black" -> we need to find "assets/minecraft/textures/entity/bed/black.png"
                            // But we don't know the folder easily.
                            // However, we can construct it based on type.
                            let textureName = specialData.texture.replace("minecraft:", "");

                            if (specialType === "bed") {
                                baseModel.resolvedTexture = `entity/bed/${textureName}`;
                            } else if (specialType === "chest") {
                                baseModel.resolvedTexture = `entity/chest/${textureName}`;
                            } else if (specialType === "shulker_box") {
                                baseModel.resolvedTexture = `entity/shulker/${textureName}`;
                            }
                        }

                        // Fallback for specific items if no texture param
                        if (!baseModel.resolvedTexture) {
                            if (specialType === "shield") baseModel.resolvedTexture = "entity/shield/base";
                            if (specialType === "banner") baseModel.resolvedTexture = "entity/banner/base";
                            if (specialType === "decorated_pot")
                                baseModel.resolvedTexture = "entity/decorated_pot/decorated_pot_side"; // Uses multiple?

                            if (specialType === "head" || specialType === "player_head") {
                                const kind = specialData.kind || "skeleton";
                                if (kind === "skeleton") baseModel.resolvedTexture = "entity/skeleton/skeleton";
                                if (kind === "wither_skeleton") baseModel.resolvedTexture = "entity/skeleton/wither_skeleton";
                                if (kind === "zombie") baseModel.resolvedTexture = "entity/zombie/zombie";
                                if (kind === "creeper") baseModel.resolvedTexture = "entity/creeper/creeper";
                                if (kind === "piglin") baseModel.resolvedTexture = "entity/piglin/piglin";
                                if (kind === "dragon") baseModel.resolvedTexture = "entity/enderdragon/dragon";
                                if (kind === "player") baseModel.resolvedTexture = "entity/steve";
                            }
                        }

                        models.push(baseModel);
                    }
                }
            } catch (e) {
                // Ignore
            }
        }
        return models;
    }

    async getBlockList(): Promise<BlockModel[]> {
        return await Promise.all((await this.getBlockNameList()).map((block) => this.getModel(block)));
    }

    async getModelFile<T = BlockModel>(name = "block/block"): Promise<T> {
        if (name.startsWith("minecraft:")) {
            name = name.substring("minecraft:".length);
        }

        if (name.indexOf("/") == -1) {
            name = `block/${name}`;
        }

        const path = `assets/minecraft/models/${name}.json`;

        try {
            if (this._cache[path]) {
                return JSON.parse(JSON.stringify(this._cache[path]));
            }

            this._cache[path] = await this.jar.readJson(path);

            return this._cache[path];
        } catch (e) {
            throw new Error(`Unable to find model file: ${path}`);
        }
    }

    async getTextureFile(name: string = "") {
        name = name ?? "";
        if (name.startsWith("minecraft:")) {
            name = name.substring("minecraft:".length);
        }

        const path = `assets/minecraft/textures/${name}.png`;

        try {
            return await this.jar.read(path);
        } catch (e) {
            throw new Error(`Unable to find texture file: ${path}`);
        }
    }

    async getTextureMetadata(name: string = ""): Promise<AnimationMeta | null> {
        name = name ?? "";
        if (name.startsWith("minecraft:")) {
            name = name.substring("minecraft:".length);
        }

        const path = `assets/minecraft/textures/${name}.png.mcmeta`;

        try {
            return await this.jar.readJson(path);
        } catch (e) {
            return null;
        }
    }

    async *render(blocks: BlockModel[], options?: RendererOptions) {
        try {
            await this.prepareRenderEnvironment(options);

            for (const block of blocks) {
                yield await render(this, block);
            }
        } finally {
            await this.cleanupRenderEnvironment();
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
            await this.prepareSpriteRenderEnvironment(options);

            for (const block of blocks) {
                yield await renderSprite(this, block);
            }
        } finally {
            await this.cleanupSpriteRenderEnvironment();
        }
    }

    async *renderBlockEntities(blocks: BlockModel[], options?: RendererOptions) {
        try {
            await this.prepareRenderEnvironment(options);

            for (const block of blocks) {
                yield await renderBlockEntity(this, block);
            }
        } finally {
            await this.cleanupRenderEnvironment();
        }
    }

    async getModel(blockName: string): Promise<BlockModel> {
        let { parent, ...model } = await this.getModelFile(blockName);

        if (parent) {
            // "builtin/*" models (e.g. builtin/generated, builtin/entity) are
            // virtual Minecraft model types that have no JSON file on disk.
            // We treat them as terminal roots and stop recursion here.
            const normalizedParent = parent.startsWith("minecraft:") ? parent.substring("minecraft:".length) : parent;
            const isBuiltin = normalizedParent.startsWith("builtin/");

            if (!isBuiltin) {
                model = merge({}, await this.getModel(parent), model);
            }

            if (!model.parents) {
                model.parents = [];
            }

            model.parents.push(parent);
        }

        return merge(model, { blockName });
    }

    async close() {
        await this.jar.close();
    }

    async prepareRenderEnvironment(options: RendererOptions = {}) {
        this.renderer = await prepareRenderer(options);
    }

    async cleanupRenderEnvironment() {
        if (!this.renderer) return;
        await destroyRenderer(this.renderer);
        this.renderer = null;
    }

    getRenderer() {
        return this.renderer!;
    }

    prepareSpriteRenderEnvironment(options: RendererOptions = {}) {
        this._spriteRenderer = prepareSpriteRenderer(options);
    }

    cleanupSpriteRenderEnvironment() {
        if (!this._spriteRenderer) return;
        destroySpriteRenderer(this._spriteRenderer);
        this._spriteRenderer = null;
    }

    getSpriteRenderer() {
        return this._spriteRenderer;
    }
}
