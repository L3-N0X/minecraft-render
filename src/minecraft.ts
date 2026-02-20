import { destroyRenderer, prepareRenderer, render } from "./render.js";
import { destroySpriteRenderer, prepareSpriteRenderer, renderSprite } from "./render-item.js";
import { Jar } from "./utils/jar.js";
import type {
  AnimationMeta,
  BlockModel,
  Renderer,
  RendererOptions,
  SpriteRenderer,
} from "./utils/types.js";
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
    // Derive block names from assets/minecraft/items/ so the names always
    // match the item definition files, not the raw model filenames.
    const items = await this.getItemNameList();
    const names: string[] = [];

    for (const item of items) {
      try {
        const itemDefinition = await this.jar.readJson(`assets/minecraft/items/${item}.json`);

        if (!itemDefinition.model) continue;

        let modelPath = itemDefinition.model.model;
        const model_type = itemDefinition.model.type;

        if (model_type === "minecraft:special") continue;

        if (model_type === "minecraft:select") {
          modelPath = itemDefinition.model.fallback?.model;
        }

        if (!modelPath) continue;

        if (modelPath.startsWith("minecraft:")) {
          modelPath = modelPath.substring("minecraft:".length);
        }

        if (modelPath.startsWith("block/")) {
          names.push(item);
        }
      } catch (e) {
        // Ignore missing files
      }
    }

    return names;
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
            model_type === "minecraft:select"
              ? itemDefinition.model.fallback?.tints
              : itemDefinition.model.tints;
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
              model_type === "minecraft:select"
                ? itemDefinition.model.fallback?.tints
                : itemDefinition.model.tints;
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
    // TODO: Implement this method to return items with "minecraft:special" model types, which are block entities and use textures in the textures/entity folders instead, those need the gltf models in the assets folder from this project root instead, the models are not available in the Minecraft jar files
    return [];
  }

  async getBlockList(): Promise<BlockModel[]> {
    // Route through getItemBlockList so every model is looked up via the
    // item definition and the output blockName is the item file name
    // (e.g. "acacia_button"), never the raw model name
    // (e.g. "acacia_button_inventory").
    return this.getItemBlockList();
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
        // yield await renderBlockEntity(this, block);  NOT IMPLEMENTED YET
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
      const normalizedParent = parent.startsWith("minecraft:")
        ? parent.substring("minecraft:".length)
        : parent;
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
