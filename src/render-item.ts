import * as rawCanvas from '@napi-rs/canvas'
import type {
    AnimationMeta,
    BlockModel,
    RendererOptions,
    SpriteRenderer,
} from './utils/types.js'
import type { Minecraft } from './minecraft.js'
import { Logger } from './utils/logger.js'
import { makeAnimatedPNG } from './utils/apng.js'
import { distance as vectorDistance } from './utils/vector-math.js'
import { decodeTexture, lookupGrassColormap } from './render.js'

/**
 * The default GUI scale used by Minecraft's 3D renderer for block items.
 * We reuse this constant to calculate the effective zoom so that a sprite
 * rendered at the same width/height/distance looks the same size as its
 * 3D counterpart.
 */
const DEFAULT_GUI_SCALE: readonly [number, number, number] = [
    0.625, 0.625, 0.625,
]

// ---------------------------------------------------------------------------
// Renderer lifecycle
// ---------------------------------------------------------------------------

/**
 * Creates a lightweight sprite-renderer state. Unlike the 3D renderer this
 * does **not** allocate a WebGL context or a THREE.js scene – it only holds
 * image and animation caches plus the resolved options.
 */
export function prepareSpriteRenderer(
    options: RendererOptions = {}
): SpriteRenderer {
    const {
        width = 1000,
        height = 1000,
        distance = 20,
        animation = true,
    } = options

    Logger.debug(
        () =>
            `prepareSpriteRenderer(width=${width}, height=${height}, distance=${distance})`
    )

    return {
        textureCache: {},
        animatedCache: {},
        options: { width, height, distance, animation },
    }
}

/**
 * Disposes the sprite renderer state. The canvas image objects will be GC'd
 * normally; there are no native resources to clean up here.
 */
export function destroySpriteRenderer(_state: SpriteRenderer): void {
    Logger.debug(() => `destroySpriteRenderer() called – nothing to clean up`)
}

// ---------------------------------------------------------------------------
// Per-item render
// ---------------------------------------------------------------------------

type LayerEntry = {
    image: rawCanvas.Image | rawCanvas.Canvas
    /** Height (in pixels) of a single animation frame. */
    frameHeight: number
    /** Total number of animation frames (1 for static textures). */
    frameCount: number
    /** How many game ticks each frame lasts (default 1). */
    frametime: number
    /** Layer index (0, 1, …) used to look up the tint at render time. */
    layerIndex: number
}

/**
 * Resolves the tint colour for a given item layer.
 *
 * Supports all six tint types used by Minecraft item definitions:
 *   minecraft:constant   – fixed RGB/ARGB value
 *   minecraft:grass      – sampled from the grass colormap
 *   minecraft:potion     – signed ARGB default value
 *   minecraft:dye        – signed ARGB default value
 *   minecraft:map_color  – signed ARGB default value
 *   minecraft:firework   – signed ARGB default value
 *
 * Returns 0xffffff (= no tint, full-white) when no tint is defined for the
 * layer or the tint type is unrecognised.
 */
async function resolveTint(
    minecraft: Minecraft,
    textureCache: { [key: string]: rawCanvas.Image },
    block: BlockModel,
    layerIndex: number
): Promise<number> {
    if (!block.tints || block.tints.length <= layerIndex) return 0xffffff

    const tint = block.tints[layerIndex]

    switch (tint.type) {
        case 'minecraft:constant': {
            const val = tint.value
            if (Array.isArray(val)) {
                return (
                    (Math.floor(val[0] * 255) << 16) |
                    (Math.floor(val[1] * 255) << 8) |
                    Math.floor(val[2] * 255)
                )
            }
            // val is a signed 32-bit ARGB integer; strip the alpha byte.
            return val & 0xffffff
        }

        case 'minecraft:grass':
            return lookupGrassColormap(
                minecraft,
                textureCache,
                tint.temperature,
                tint.downfall
            )

        case 'minecraft:potion':
        case 'minecraft:dye':
        case 'minecraft:map_color':
        case 'minecraft:firework':
            // All four carry a `default` signed 32-bit ARGB integer.
            return tint.default & 0xffffff

        default:
            return 0xffffff
    }
}

/**
 * Renders a single Minecraft item as a pixel-art sprite.
 *
 * The function supports:
 * - Multi-layer items (layer0, layer1 …) composited in order.
 * - Animated textures (.mcmeta) → APNG output when `options.animation` is true.
 * - `minecraft:constant` tint colours (e.g. potions, leather armour).
 * - Respects `width`, `height`, and `distance` from {@link RendererOptions}:
 *   the distance value controls how large the sprite appears inside the
 *   canvas, matching the visual size produced by the 3D block renderer at the
 *   same settings.
 *
 * Items that have no layer textures (i.e. pure 3D block models) are skipped
 * and the returned object will have a `skip` reason set instead of a `buffer`.
 */
export async function renderSprite(
    minecraft: Minecraft,
    block: BlockModel
): Promise<BlockModel & { buffer: Buffer; skip?: string }> {
    const spriteRenderer = minecraft.getSpriteRenderer()
    if (!spriteRenderer) {
        throw new Error(
            'Sprite renderer is not prepared. Call prepareSpriteRenderEnvironment() first.'
        )
    }

    const { textureCache, animatedCache, options } = spriteRenderer
    const { width, height, distance, animation } = options
    const resultBlock = block as BlockModel & { buffer: Buffer; skip?: string }

    // Only 2D layered items are handled here. Items with 3D elements should
    // go through the regular 3D render pipeline.
    const hasLayers =
        !!block.textures &&
        Object.keys(block.textures).some((key) => key.startsWith('layer'))

    if (!hasLayers || !block.textures) {
        resultBlock.skip = !hasLayers
            ? 'no layer textures (3d model)'
            : 'no textures'
        Logger.debug(() => `Skipping ${block.blockName}: ${resultBlock.skip}`)
        return resultBlock
    }

    const layerKeys = Object.keys(block.textures)
        .filter((key) => key.startsWith('layer'))
        .sort((a, b) => parseInt(a.substring(5)) - parseInt(b.substring(5)))

    Logger.trace(
        () =>
            `${block.blockName} has ${layerKeys.length} layer(s): ${layerKeys.join(', ')}`
    )

    if (typeof block.animationCurrentTick === 'undefined') {
        block.animationCurrentTick = 0
    }

    // ------------------------------------------------------------------
    // Load layer textures
    // ------------------------------------------------------------------

    const layers: LayerEntry[] = []

    for (const layerKey of layerKeys) {
        const texturePath = decodeTexture(layerKey, block)
        if (!texturePath) {
            Logger.debug(
                () =>
                    `  ${layerKey}: could not resolve texture path – skipping layer`
            )
            continue
        }

        // Load (or retrieve from cache) the raw image.
        let image: rawCanvas.Image | rawCanvas.Canvas
        try {
            if (textureCache[texturePath]) {
                image = textureCache[texturePath]
            } else {
                const fileBuffer = await minecraft.getTextureFile(texturePath)
                image = await rawCanvas.loadImage(fileBuffer)
                textureCache[texturePath] = image as rawCanvas.Image
            }
        } catch (e) {
            Logger.warn(() => `  Failed to load texture "${texturePath}": ${e}`)
            continue
        }

        // Load (or retrieve from cache) the animation metadata.
        let animMeta: AnimationMeta | null
        if (texturePath in animatedCache) {
            animMeta = animatedCache[texturePath]
        } else {
            animMeta = await minecraft.getTextureMetadata(texturePath)
            animatedCache[texturePath] = animMeta
        }

        const srcWidth = image.width
        // For animated textures the PNG is a vertical strip: height = frames × width.
        const frameHeight = animMeta ? srcWidth : image.height
        const frameCount = animMeta
            ? Math.max(
                  1,
                  Math.round((image as rawCanvas.Image).height / srcWidth)
              )
            : 1
        const frametime = animMeta?.frametime ?? 1

        // Extend the block's animation tick budget to cover every frame of
        // every layer (the longest animation wins).
        if (animMeta && block.animationCurrentTick === 0) {
            block.animationMaxTicks = Math.max(
                block.animationMaxTicks ?? 1,
                frameCount * frametime
            )
        }

        const layerIndex = parseInt(layerKey.substring(5)) // "layer0" → 0

        Logger.trace(
            () =>
                `  ${layerKey} → "${texturePath}" | ${srcWidth}×${(image as rawCanvas.Image).height}px` +
                ` | frames=${frameCount} frametime=${frametime}`
        )

        layers.push({ image, frameHeight, frameCount, frametime, layerIndex })
    }

    if (layers.length === 0) {
        resultBlock.skip = 'all layer textures failed to load'
        return resultBlock
    }

    // ------------------------------------------------------------------
    // Calculate draw size (mirrors the 3D orthographic camera behaviour)
    //
    // The 3D camera is set up as:
    //   OrthographicCamera(-distance·aspect, distance·aspect, distance, -distance)
    //   camera.zoom = (1 / |DEFAULT_GUI_SCALE|) × (guiScale / DEFAULT_GUI_SCALE[0])
    //
    // Effective visible height = (2 × distance) / zoom
    // Fraction of canvas the item occupies = textureNativeSize / effectiveHeight
    // ------------------------------------------------------------------
    const guiScale = block.display?.gui?.scale?.[0] ?? 1.0
    const cameraZoom =
        (1 / vectorDistance(DEFAULT_GUI_SCALE)) *
        (guiScale / DEFAULT_GUI_SCALE[0])
    const effectiveViewHeight = (2 * distance) / cameraZoom
    const nativeTextureSize = layers[0].image.width // typically 16 px
    const itemFraction = nativeTextureSize / effectiveViewHeight

    // Clamp so the sprite never exceeds the canvas bounds.
    const drawSize = Math.round(
        Math.min(width, height) * Math.min(itemFraction, 1.0)
    )
    const offsetX = Math.round((width - drawSize) / 2)
    const offsetY = Math.round((height - drawSize) / 2)

    Logger.debug(
        () =>
            `${block.blockName}: drawSize=${drawSize}px offset=(${offsetX},${offsetY})` +
            ` zoom=${cameraZoom.toFixed(3)} viewHeight=${effectiveViewHeight.toFixed(2)}`
    )

    // ------------------------------------------------------------------
    // Render frames
    // ------------------------------------------------------------------

    const buffers: Buffer[] = []

    do {
        const frameCanvas = rawCanvas.createCanvas(width, height)
        const ctx = frameCanvas.getContext('2d')

        // Nearest-neighbour scaling → crisp pixel-art look.
        ctx.imageSmoothingEnabled = false

        for (const {
            image,
            frameHeight,
            frameCount,
            frametime,
            layerIndex,
        } of layers) {
            const frame =
                frameCount > 1
                    ? Math.floor(block.animationCurrentTick! / frametime) %
                      frameCount
                    : 0

            const srcX = 0
            const srcY = frame * frameHeight
            const srcW = image.width
            const srcH = frameHeight

            // Resolve tint for this layer on every frame so animated items
            // whose tint might change frame-to-frame are handled correctly.
            const tintColor = await resolveTint(
                minecraft,
                textureCache,
                block,
                layerIndex
            )

            Logger.trace(
                () =>
                    `  layer${layerIndex} frame[${block.animationCurrentTick}]` +
                    ` tint=#${tintColor.toString(16).padStart(6, '0')}`
            )

            if (tintColor !== 0xffffff) {
                // Draw the layer onto a temporary canvas, tint it, then composite
                // onto the main canvas using multiply blending.
                const tmpCanvas = rawCanvas.createCanvas(drawSize, drawSize)
                const tmpCtx = tmpCanvas.getContext('2d')
                tmpCtx.imageSmoothingEnabled = false

                // 1. Draw the source frame at the final display size.
                tmpCtx.drawImage(
                    image as any,
                    srcX,
                    srcY,
                    srcW,
                    srcH,
                    0,
                    0,
                    drawSize,
                    drawSize
                )

                // 2. Multiply each pixel by the tint colour.
                //    "multiply" blend mode: result = src × tint / 255.
                const r = (tintColor >> 16) & 0xff
                const g = (tintColor >> 8) & 0xff
                const b = tintColor & 0xff

                tmpCtx.globalCompositeOperation = 'multiply'
                tmpCtx.fillStyle = `rgb(${r},${g},${b})`
                tmpCtx.fillRect(0, 0, drawSize, drawSize)

                // 3. Restore the original alpha so transparent pixels stay transparent.
                tmpCtx.globalCompositeOperation = 'destination-in'
                tmpCtx.drawImage(
                    image as any,
                    srcX,
                    srcY,
                    srcW,
                    srcH,
                    0,
                    0,
                    drawSize,
                    drawSize
                )

                // 4. Composite the tinted layer onto the main canvas.
                ctx.drawImage(
                    tmpCanvas,
                    0,
                    0,
                    drawSize,
                    drawSize,
                    offsetX,
                    offsetY,
                    drawSize,
                    drawSize
                )
            } else {
                // No tint – draw directly with nearest-neighbour scaling.
                ctx.drawImage(
                    image as any,
                    srcX,
                    srcY,
                    srcW,
                    srcH,
                    offsetX,
                    offsetY,
                    drawSize,
                    drawSize
                )
            }
        }

        const pngBuffer = frameCanvas.toBuffer('image/png')
        buffers.push(pngBuffer)

        Logger.trace(
            () =>
                `  frame[${block.animationCurrentTick}] captured (${pngBuffer.byteLength} bytes)`
        )
    } while (
        animation &&
        (block.animationMaxTicks ?? 1) > ++block.animationCurrentTick!
    )

    resultBlock.buffer =
        buffers.length === 1
            ? buffers[0]
            : makeAnimatedPNG(buffers, () => ({
                  numerator: 1,
                  denominator: 10,
              }))

    Logger.debug(
        () =>
            `${block.blockName} sprite rendered → ${buffers.length} frame(s), ` +
            `${resultBlock.buffer.byteLength} bytes`
    )

    return resultBlock
}
