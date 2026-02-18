import { destroyRenderer, prepareRenderer, render } from "./render.js";
import { destroySpriteRenderer, prepareSpriteRenderer, renderSprite } from "./render-item.js";
import { Jar } from "./utils/jar.js";
import type { AnimationMeta, BlockModel, Renderer, RendererOptions, SpriteRenderer } from "./utils/types.js";
import merge from "lodash/merge.js";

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
