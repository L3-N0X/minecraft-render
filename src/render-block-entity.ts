import * as THREE from 'three'
import * as rawCanvas from '@napi-rs/canvas'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { BlockModel, RendererOptions } from './utils/types.js'
import type { Minecraft } from './minecraft.js'
import { Logger } from './utils/logger.js'
import { makeAnimatedPNG } from './utils/apng.js'
import { putImageData, updateLightRig } from './render.js'
import { distance as vecDistance } from './utils/vector-math.js'
import * as fs from 'fs'
import * as path from 'path'

const DEFAULT_GUI_ROTATION: [number, number, number] = [30, 225, 0]

const BANNER_COLORS: { [key: string]: number } = {
    white: 0xf9fffe,
    orange: 0xf9801d,
    magenta: 0xc74ebd,
    light_blue: 0x3ab3da,
    yellow: 0xfed83d,
    lime: 0x80c71f,
    pink: 0xf38baa,
    gray: 0x474f52,
    light_gray: 0x9d9d97,
    cyan: 0x169c9c,
    purple: 0x8932b8,
    blue: 0x3c44aa,
    brown: 0x835432,
    green: 0x5e7c16,
    red: 0xb02e26,
    black: 0x1d1d21,
}

const GLTF_TO_BLOCK_SCALE = 16

function ensureBrowserGlobals() {
    const g = globalThis as any
    if (!g.__browserGlobalsPatched) {
        g.__browserGlobalsPatched = true
        if (!g.self) g.self = g
        if (!g.Event) {
            g.Event = class Event {
                type: string
                constructor(t: string) {
                    this.type = t
                }
            }
        }
        if (!g.ProgressEvent) {
            g.ProgressEvent = class ProgressEvent {
                type: string
                lengthComputable: boolean
                loaded: number
                total: number
                constructor(t: string, o?: any) {
                    this.type = t
                    this.lengthComputable = o?.lengthComputable ?? false
                    this.loaded = o?.loaded ?? 0
                    this.total = o?.total ?? 0
                }
            }
        }
    }
}

function stripGltfTextures(gltfData: any): any {
    const stripped = { ...gltfData, images: [], textures: [], samplers: [] }
    if (stripped.materials) {
        stripped.materials = stripped.materials.map((m: any, idx: number) => {
            const clean = { ...m, name: `__mat_${idx}` }
            if (clean.pbrMetallicRoughness) {
                clean.pbrMetallicRoughness = { ...clean.pbrMetallicRoughness }
                delete clean.pbrMetallicRoughness.baseColorTexture
                delete clean.pbrMetallicRoughness.metallicRoughnessTexture
            }
            delete clean.normalTexture
            delete clean.occlusionTexture
            delete clean.emissiveTexture
            return clean
        })
    }
    return stripped
}

export async function renderBlockEntity(
    minecraft: Minecraft,
    block: BlockModel
): Promise<BlockModel & { buffer: Buffer; skip?: string }> {
    const renderer = minecraft.getRenderer()
    if (!renderer) {
        throw new Error(
            'Renderer is not prepared. Call prepareRenderEnvironment() first.'
        )
    }

    const resultBlock = block as BlockModel & { buffer: Buffer; skip?: string }

    if (!block.gltfPath) {
        resultBlock.skip = 'no gltfPath for blockentity model'
        return resultBlock
    }

    if (!block.display?.gui) {
        resultBlock.skip = 'no gui display transformation'
        return resultBlock
    }

    const { scene, camera, options, context, canvasContext, canvas } = renderer
    const width = options.width || 1000
    const height = options.height || 1000
    const distance = options.distance || 20

    if (typeof block.animationCurrentTick === 'undefined') {
        block.animationCurrentTick = 0
    }

    ensureBrowserGlobals()

    let gltfScene: THREE.Group
    let gltfData: any

    try {
        const absoluteGltfPath = path.resolve(block.gltfPath)
        gltfData = JSON.parse(
            await fs.promises.readFile(absoluteGltfPath, 'utf-8')
        )

        const strippedData = stripGltfTextures(gltfData)

        const gltfLoader = new GLTFLoader()
        const gltfResult: any = await new Promise((resolve, reject) => {
            gltfLoader.parse(JSON.stringify(strippedData), '', resolve, reject)
        })
        gltfScene = gltfResult.scene as THREE.Group
    } catch (e) {
        Logger.warn(
            () =>
                `Failed to load GLTF model for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`
        )
        resultBlock.skip = `failed to load GLTF: ${e instanceof Error ? e.message : String(e)}`
        return resultBlock
    }

    const loadDataTexture = async (buffer: Buffer) => {
        const image = await rawCanvas.loadImage(buffer)
        const texCanvas = rawCanvas.createCanvas(image.width, image.height)
        const ctx = texCanvas.getContext('2d')
        ctx.drawImage(image, 0, 0)
        const imageData = ctx.getImageData(0, 0, image.width, image.height)
        const texture = new THREE.DataTexture(
            new Uint8Array(imageData.data),
            image.width,
            image.height,
            THREE.RGBAFormat
        )
        texture.magFilter = THREE.NearestFilter
        texture.minFilter = THREE.NearestFilter
        texture.flipY = false
        texture.needsUpdate = true
        return texture
    }

    const texturesCount = gltfData.textures?.length || 0
    const loadedTextures: (THREE.DataTexture | null)[] = new Array(
        texturesCount
    ).fill(null)

    for (let i = 0; i < texturesCount; i++) {
        const texDef = gltfData.textures[i]
        const texName = texDef.name
        let texture: THREE.DataTexture | null = null

        if (
            block.blockentityType === 'minecraft:banner' &&
            texName === 'banner'
        ) {
            try {
                // 1. Load the base texture.
                // We prefer 'entity/banner_base' from JAR if it exists (usually contains stand + grey cloth).
                // If not, we MUST use the embedded texture from GLTF because it contains the wooden stand!
                let baseImage: rawCanvas.Image | null = null
                try {
                    const baseBuf =
                        await minecraft.getTextureFile('entity/banner_base')
                    baseImage = await rawCanvas.loadImage(baseBuf)
                } catch (e) {
                    // Fallback: Use embedded texture from GLTF (it has the stand)
                    if (
                        typeof texDef.source === 'number' &&
                        gltfData.images?.[texDef.source]
                    ) {
                        const imgDef = gltfData.images[texDef.source]
                        if (imgDef.uri?.startsWith('data:image/')) {
                            const match = imgDef.uri.match(
                                /^data:[^;]+;base64,(.+)$/s
                            )
                            if (match) {
                                const buf = Buffer.from(match[1], 'base64')
                                baseImage = await rawCanvas.loadImage(buf)
                            }
                        }
                    }

                    // If still no base image, try entity/banner/base as a last resort (will lack stand)
                    if (!baseImage) {
                        try {
                            const baseBuf =
                                await minecraft.getTextureFile(
                                    'entity/banner/base'
                                )
                            baseImage = await rawCanvas.loadImage(baseBuf)
                        } catch (e3) {}
                    }
                }

                if (!baseImage) {
                    throw new Error(
                        'Could not find banner base texture in JAR or GLTF'
                    )
                }

                // 2. Load the base pattern texture (entity/banner/base) from JAR for tinting
                let patternImage: rawCanvas.Image | null = null
                try {
                    const patternBuf =
                        await minecraft.getTextureFile('entity/banner/base')
                    patternImage = await rawCanvas.loadImage(patternBuf)
                } catch (e) {
                    Logger.warn(
                        () =>
                            `Could not find banner pattern 'entity/banner/base' for tinting`
                    )
                }

                const texCanvas = rawCanvas.createCanvas(
                    baseImage.width,
                    baseImage.height
                )
                const ctx = texCanvas.getContext('2d')
                ctx.imageSmoothingEnabled = false

                // Draw base texture (contains the stand and neutral cloth)
                ctx.drawImage(baseImage, 0, 0)

                if (patternImage) {
                    // Draw pattern tinted
                    const colorName = block.color || 'white'
                    const colorHex = BANNER_COLORS[colorName] ?? 0xffffff
                    const r = (colorHex >> 16) & 0xff
                    const g = (colorHex >> 8) & 0xff
                    const b = colorHex & 0xff

                    const patternCanvas = rawCanvas.createCanvas(
                        patternImage.width,
                        patternImage.height
                    )
                    const pCtx = patternCanvas.getContext('2d')
                    pCtx.imageSmoothingEnabled = false
                    pCtx.drawImage(patternImage, 0, 0)

                    // Multiply blending for tinting.
                    // This will color the pattern while preserving its shading.
                    pCtx.globalCompositeOperation = 'multiply'
                    pCtx.fillStyle = `rgb(${r},${g},${b})`
                    pCtx.fillRect(0, 0, patternImage.width, patternImage.height)

                    // Mask with the pattern alpha to restore transparency
                    pCtx.globalCompositeOperation = 'destination-in'
                    pCtx.drawImage(patternImage, 0, 0)

                    // Overlay tinted pattern onto base
                    ctx.drawImage(patternCanvas, 0, 0)
                }

                const imageData = ctx.getImageData(
                    0,
                    0,
                    baseImage.width,
                    baseImage.height
                )
                texture = new THREE.DataTexture(
                    new Uint8Array(imageData.data),
                    baseImage.width,
                    baseImage.height,
                    THREE.RGBAFormat
                )
                texture.magFilter = THREE.NearestFilter
                texture.minFilter = THREE.NearestFilter
                texture.flipY = false
                texture.needsUpdate = true
            } catch (e) {
                Logger.warn(
                    () =>
                        `Failed to render banner texture for ${block.blockName}: ${e}`
                )
            }
        }

        if (
            !texture &&
            block.resolvedTextures &&
            texName &&
            block.resolvedTextures[texName]
        ) {
            try {
                const buf = await minecraft.getTextureFile(
                    block.resolvedTextures[texName]
                )
                texture = await loadDataTexture(buf)
            } catch (e) {
                Logger.warn(
                    () =>
                        `Failed to load resolved texture ${block.resolvedTextures![texName]} for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`
                )
            }
        }

        if (!texture && block.resolvedTexture) {
            try {
                const buf = await minecraft.getTextureFile(
                    block.resolvedTexture
                )
                texture = await loadDataTexture(buf)
            } catch (e) {
                Logger.warn(
                    () =>
                        `Failed to load resolved texture ${block.resolvedTexture} for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`
                )
            }
        }

        if (
            !texture &&
            typeof texDef.source === 'number' &&
            gltfData.images?.[texDef.source]
        ) {
            try {
                const imgDef = gltfData.images[texDef.source]
                if (imgDef.uri?.startsWith('data:image/')) {
                    const match = imgDef.uri.match(/^data:[^;]+;base64,(.+)$/s)
                    if (match) {
                        const buf = Buffer.from(match[1], 'base64')
                        texture = await loadDataTexture(buf)
                    }
                }
            } catch (e) {
                Logger.warn(
                    () =>
                        `Failed to decode embedded GLTF texture for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`
                )
            }
        }
        loadedTextures[i] = texture
    }

    gltfScene.traverse((child: any) => {
        if (child.isMesh) {
            const mesh = child as THREE.Mesh
            const applyTexture = (mat: THREE.Material) => {
                const m = mat as THREE.MeshStandardMaterial
                const nameMatch = m.name.match(/^__mat_(\d+)$/)
                if (nameMatch) {
                    const matIdx = parseInt(nameMatch[1], 10)
                    const origMat = gltfData.materials[matIdx]
                    const texIdx =
                        origMat?.pbrMetallicRoughness?.baseColorTexture?.index
                    if (typeof texIdx === 'number' && loadedTextures[texIdx]) {
                        m.map = loadedTextures[texIdx]
                    }
                }
                m.side = THREE.DoubleSide
                m.needsUpdate = true
            }
            if (Array.isArray(mesh.material)) {
                mesh.material.forEach(applyTexture)
            } else {
                applyTexture(mesh.material)
            }
        }
    })

    const guiTransform = block.display.gui
    const scale = guiTransform.scale ?? [1, 1, 1]
    const guiRot =
        guiTransform.rotation ??
        ([...DEFAULT_GUI_ROTATION] as [number, number, number])
    const translation = guiTransform.translation ?? [0, 0, 0]

    const isBanner = block.blockName?.includes('banner')
    const isBed = block.blockName?.includes('bed')
    const isHead =
        block.blockName?.includes('head') || block.blockName?.includes('skull')
    const isDragonHead = block.blockName?.includes('dragon_head')
    const isDecoratedPot = block.blockName?.includes('decorated_pot')
    const isChest = block.blockName?.includes('chest')
    const isShulker = block.blockName?.includes('shulker')
    const isCopperStatue = block.blockName?.includes('copper_golem_statue')
    const isShield = block.blockName?.includes('shield')
    const isConduit = block.blockName?.includes('conduit')

    const adjustedTranslation = [...translation] as [number, number, number]
    const adjustedRot = [...guiRot] as [number, number, number]
    const adjustedScale = [...scale] as [number, number, number]

    if (isBanner) {
        adjustedTranslation[1] -= 7.1
        adjustedScale[0] *= 0.865
        adjustedScale[1] *= 0.865
        adjustedScale[2] *= 0.865
        adjustedRot[1] += 50
    }

    if (isBed) {
        adjustedTranslation[0] -= 6.8
        adjustedTranslation[2] -= 11.2
        adjustedScale[0] *= 1.3
        adjustedScale[1] *= 1.3
        adjustedScale[2] *= 1.3
        adjustedRot[1] -= 50
    }
    if (isHead) {
        adjustedTranslation[0] += 12.5
        adjustedTranslation[1] += 1.3
        adjustedTranslation[2] -= 12.5
        adjustedScale[0] *= 1.3
        adjustedScale[1] *= 1.3
        adjustedScale[2] *= 1.3
    }
    if (isDragonHead) {
        adjustedScale[0] *= 0.75
        adjustedScale[1] *= 0.75
        adjustedScale[2] *= 0.75
        adjustedTranslation[1] += 0.6
        adjustedTranslation[2] += 4.5
    }
    if (isDecoratedPot || isChest || isShulker) {
        adjustedTranslation[0] += 10
        adjustedTranslation[1] += 1.7
        adjustedTranslation[2] -= 10
        adjustedScale[0] *= 1.285
        adjustedScale[1] *= 1.285
        adjustedScale[2] *= 1.285
    }

    if (isCopperStatue) {
        adjustedTranslation[0] += 13.5
        adjustedTranslation[1] += 1.3
        adjustedTranslation[2] -= 13.5
        adjustedScale[0] *= 1.3
        adjustedScale[1] *= 1.3
        adjustedScale[2] *= 1.3
        adjustedRot[2] += 180
    }

    if (isShield) {
        adjustedTranslation[0] -= 7.8
        adjustedTranslation[1] -= 7.5
        adjustedTranslation[2] -= 15
        adjustedScale[0] *= 1.28
        adjustedScale[1] *= 1.28
        adjustedScale[2] *= 1.28
        // adjustedRot[0] += 10;
        adjustedRot[1] += 139
        adjustedRot[2] += 10
    }

    if (isConduit) {
        adjustedTranslation[1] -= 10.4
        adjustedScale[0] *= 1.3
        adjustedScale[1] *= 1.3
        adjustedScale[2] *= 1.3
        adjustedRot[1] += 90
    }

    Logger.debug(
        () =>
            `[${block.blockName}] GUI transform - rotation: [${adjustedRot[0]}, ${adjustedRot[1]}, ${adjustedRot[2]}], ` +
            `translation: [${adjustedTranslation[0]}, ${adjustedTranslation[1]}, ${adjustedTranslation[2]}], ` +
            `scale: [${adjustedScale[0]}, ${adjustedScale[1]}, ${adjustedScale[2]}]`
    )

    // Apply transformations to the MODEL, not the camera.
    // This keeps the camera frustum centered on the model and prevents clipping.
    // Scale: GLTF meter-scale (×16) + GUI scale adjustment
    gltfScene.scale.set(
        adjustedScale[0] * GLTF_TO_BLOCK_SCALE,
        adjustedScale[1] * GLTF_TO_BLOCK_SCALE,
        adjustedScale[2] * GLTF_TO_BLOCK_SCALE
    )

    // Translation: Apply GUI translation directly to the model position
    gltfScene.position.set(
        adjustedTranslation[0],
        adjustedTranslation[1],
        adjustedTranslation[2]
    )

    // --- DEBUG LOGS FOR CLIPPING ---
    const bbox = new THREE.Box3().setFromObject(gltfScene)
    Logger.debug(
        () =>
            `[${block.blockName}] Bounding Box: min=[${bbox.min.x.toFixed(2)}, ${bbox.min.y.toFixed(2)}, ${bbox.min.z.toFixed(2)}], max=[${bbox.max.x.toFixed(2)}, ${bbox.max.y.toFixed(2)}, ${bbox.max.z.toFixed(2)}]`
    )
    Logger.debug(
        () => `[${block.blockName}] Camera distance setting: ${distance}`
    )
    // -------------------------------

    // The default zoom is 1 / vecDistance(DEFAULT_GUI_SCALE)
    // We don't want to dynamically adjust zoom based on bounding box anymore,
    // because that counteracts the manual scale adjustments.
    // We just use the default zoom, and let the manual scale adjustments do their job.
    camera.zoom = 1 / vecDistance([0.5, 0.5, 0.5])
    Logger.debug(
        () => `[${block.blockName}] Camera Zoom: ${camera.zoom.toFixed(4)}`
    )

    camera.updateProjectionMatrix()
    camera.frustumCulled = false

    scene.add(gltfScene)

    const buffers: Buffer[] = []
    const tempBuffer = new Uint8Array(4 * width)
    const pixels = new Uint8Array(4 * width * height)
    const data = new rawCanvas.ImageData(width, height)

    do {
        const rx = adjustedRot[0] * THREE.MathUtils.DEG2RAD
        const ry = (adjustedRot[1] + 90) * THREE.MathUtils.DEG2RAD
        const rz = adjustedRot[2] * THREE.MathUtils.DEG2RAD

        const camDistance = 100 // Use a larger distance to prevent near-plane clipping
        const hDist = camDistance * Math.cos(rx)
        camera.position.set(
            hDist * Math.sin(ry),
            camDistance * Math.sin(rx),
            hDist * Math.cos(ry)
        )

        camera.lookAt(0, 0, 0)
        camera.rotateZ(rz)
        camera.updateMatrix()
        camera.updateProjectionMatrix()
        if (isBanner) {
            updateLightRig(camera, 'banner_front', options.noShadow)
        } else {
            updateLightRig(camera, (block.gui_light || 'side') as any, options.noShadow)
        }

        // --- DEBUG LOGS FOR CLIPPING ---
        const camPos = camera.position
        const distToOrigin = camPos.length()
        Logger.debug(
            () =>
                `[${block.blockName}] Camera Position: [${camPos.x.toFixed(2)}, ${camPos.y.toFixed(2)}, ${camPos.z.toFixed(2)}], Distance to origin: ${distToOrigin.toFixed(2)}`
        )
        // -------------------------------

        renderer.renderer.render(scene, camera)
        putImageData(
            context,
            canvasContext,
            tempBuffer,
            pixels,
            data,
            width,
            height
        )

        const buffer = canvas.toBuffer('image/png')
        buffers.push(buffer)

        Logger.trace(
            () =>
                `Image rendered for ${block.blockName}, buffer size = ${buffer.byteLength} bytes`
        )
        Logger.trace(
            () =>
                `Frame[${block.animationCurrentTick}] completed for ${block.blockName}`
        )
    } while (
        options.animation &&
        (block.animationMaxTicks ?? 1) > ++block.animationCurrentTick!
    )

    scene.remove(gltfScene)

    resultBlock.buffer =
        buffers.length === 1
            ? buffers[0]
            : makeAnimatedPNG(buffers, () => ({
                  numerator: 1,
                  denominator: 10,
              }))

    return resultBlock
}
