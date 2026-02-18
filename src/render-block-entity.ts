import * as THREE from "three";
import { Logger } from "./utils/logger.js";
import type { JemModel, JemPart, JemBox, BlockModel, Renderer, Face, Element, RendererOptions } from "./utils/types.js";
import { Minecraft } from "./minecraft.js";
import { render as renderBlock, constructTextureMaterial, putImageData } from "./render.js";
import * as rawCanvas from "@napi-rs/canvas";
import { makeAnimatedPNG } from "./utils/apng.js";

// ---------------------------------------------------------------------------
// Block Entity Model Renderer
// ---------------------------------------------------------------------------

/**
 * Renders a block entity model (JEM format) to a buffer.
 * Similar to the standard render() function but for entity models.
 */
export async function renderBlockEntity(
    minecraft: Minecraft,
    block: BlockModel,
): Promise<BlockModel & { buffer: Buffer; skip?: string }> {
    const { context, canvasContext, canvas, renderer, scene, camera, options } = minecraft.getRenderer()!;
    const resultBlock: BlockModel & { buffer: Buffer; skip?: string } = block as any;

    if (!block.jemModel) {
        resultBlock.skip = "no jem model";
        return resultBlock;
    }

    Logger.trace(() => `Started rendering entity ${resultBlock.blockName}`);

    // Clean scene
    scene.clear();
    scene.add(camera);
    // Re-add light rig (it's attached to camera, so adding camera is enough? No, usually rig is child of camera)
    // The prepareRenderer adds rig to camera. So if we cleared scene, we removed camera?
    // Wait, render() clears 'clean' list, not whole scene. But here we might want to ensure a clean slate.
    // Let's rely on the fact that 'clean' array in render() manages lifecycle.
    // Since we are writing a separate render function, we should manage our own cleanup or reuse the scene carefully.

    // Actually, looking at render(), it adds objects to scene and pushes them to 'clean' list.
    // We should do the same if we want to be safe, or just clear the scene if we own it for this frame.
    // For simplicity, let's clear the scene of meshes but keep lights/camera if they are global.
    // The renderer state in Minecraft class is persistent.

    // Let's assume the scene has the camera and lights set up from prepareRenderer.
    // We just need to remove previous objects.
    const childrenToRemove = scene.children.filter((c) => c.type === "Mesh" || (c.type === "Group" && c.name !== "light_rig"));
    childrenToRemove.forEach((c) => scene.remove(c));

    // Setup Camera / GUI
    const gui = block.display?.gui || {
        rotation: [30, 225, 0],
        translation: [0, 0, 0],
        scale: [0.625, 0.625, 0.625],
    };

    // Calculate Zoom
    const DEFAULT_GUI_SCALE = [0.625, 0.625, 0.625] as const;
    const scale = gui.scale ? gui.scale[0] : 0.625;
    // distance(vector) is not exported, let's just calculate magnitude manually or use 1.0 approx
    const vecMag = Math.sqrt(DEFAULT_GUI_SCALE[0] ** 2 + DEFAULT_GUI_SCALE[1] ** 2 + DEFAULT_GUI_SCALE[2] ** 2);
    camera.zoom = (1 / vecMag) * (scale / DEFAULT_GUI_SCALE[0]);

    // Position Camera
    const rx = gui.rotation[0] * THREE.MathUtils.DEG2RAD;
    const ry = (gui.rotation[1] - 90) * THREE.MathUtils.DEG2RAD; // Adjust for THREE coordinate system
    const rz = gui.rotation[2] * THREE.MathUtils.DEG2RAD;

    const distance = options.distance || 20;
    const hDist = distance * Math.cos(rx);

    // Standard isometric-ish look
    camera.position.set(hDist * Math.sin(ry), distance * Math.sin(rx), hDist * Math.cos(ry));
    camera.lookAt(0, 0, 0);

    // Apply translation
    const translation = gui.translation || [0, 0, 0];
    camera.translateX(-translation[0]);
    camera.translateY(-translation[1]);
    camera.translateZ(-translation[2]);

    camera.updateMatrix();
    camera.updateProjectionMatrix();

    // Update Lights
    const rig = camera.children.find((c) => c.name === "light_rig");
    if (rig) {
        // Ensure rig is oriented correctly?
        // In render.ts updateLightRig handles this. We might need to call it if exported,
        // or just rely on default setup.
    }

    // Resolve Texture
    let texturePath = block.resolvedTexture || block.jemModel.texture;
    // Handle variable substitution
    if (texturePath && texturePath.startsWith("{") && texturePath.endsWith("}")) {
        const key = texturePath.slice(1, -1);
        // We need to find where this variable is defined.
        // Usually passed in block.textures or derived from item context.
        // For simple cases (bed color), we might have resolved it in minecraft.ts before calling this.
    }

    if (!texturePath) {
        // Fallback?
        texturePath = "missing_texture";
    }

    // Build Mesh
    const mesh = await buildEntityMesh(minecraft, block, block.jemModel, texturePath);

    // Center the model?
    // Entity models often have their origin at the feet (y=0) or center.
    // Block models in standard renderer are centered at 0,0,0 (originally 8,8,8 in block coords).
    // Our JEM implementation builds around the pivot points.
    // To match block rendering, we typically want the "center of mass" or the "block center" to be at 0,0,0.
    // A standard block is 16x16x16. Center is 8,8,8.
    // If the entity model assumes 0,0,0 is the feet, and it's 1 block tall, center is at 0,8,0.
    // So we might need to translate by (0, -8, 0) or similar.

    // However, looking at display settings, usually they are tuned for the model's natural origin.
    // Let's try rendering without auto-centering first, relying on display.gui.translation.
    // Exception: The standard block renderer applies (-8, -8, -8) to everything.
    // If we want to be consistent, we might need to check if JEM models use block coords (0..16) or centered coords.
    // Most JEM models use pixel coords relative to a pivot.

    scene.add(mesh);

    // Render
    const { width, height } = options as { width: number; height: number };
    const tempBuffer = new Uint8Array(4 * width);
    const pixels = new Uint8Array(4 * width * height);
    const data = new rawCanvas.ImageData(width, height);

    renderer.render(scene, camera);
    putImageData(context, canvasContext, tempBuffer, pixels, data, width, height);

    const buffer = canvas.toBuffer("image/png");
    resultBlock.buffer = buffer;

    // Cleanup
    scene.remove(mesh);

    return resultBlock;
}

/**
 * Parses and builds a THREE.Group from a JEM-like block entity model.
 */
export async function buildEntityMesh(
    minecraft: Minecraft,
    model: BlockModel,
    jem: JemModel,
    texturePath: string,
): Promise<THREE.Group> {
    const rootGroup = new THREE.Group();
    rootGroup.name = "entity_root";

    // 1. Resolve Texture
    let finalTexture = texturePath;

    // Check if texture is a variable reference
    if (finalTexture && finalTexture.startsWith("#")) {
        // Resolve against model textures
        const key = finalTexture.substring(1);
        if (model.textures && model.textures[key]) {
            const val = model.textures[key];
            finalTexture = typeof val === "string" ? val : val.sprite;
        }
    }

    if (!finalTexture) {
        if (jem.texture) finalTexture = jem.texture;
    }

    // Load material
    const fullTextureMaterial = await loadEntityTexture(minecraft, finalTexture);

    // 2. Build Parts recursively
    for (const part of jem.models) {
        const partMesh = await buildPart(part, jem.textureSize, fullTextureMaterial);
        rootGroup.add(partMesh);
    }

    return rootGroup;
}

async function loadEntityTexture(minecraft: Minecraft, path: string): Promise<THREE.Material> {
    const renderer = minecraft.getRenderer();
    const { textureCache } = renderer;

    if (!path) return new THREE.MeshBasicMaterial({ color: 0xff00ff }); // Missing texture pink

    // Remove 'minecraft:' prefix if present
    if (path.startsWith("minecraft:")) {
        path = path.substring("minecraft:".length);
    }

    let image;
    try {
        if (textureCache[path]) {
            image = textureCache[path];
        } else {
            const textureFile = await minecraft.getTextureFile(path);
            image = await rawCanvas.loadImage(textureFile);
            textureCache[path] = image;
        }
    } catch (e) {
        Logger.warn(() => `Failed to load entity texture ${path}: ${e}`);
        const missingCanvas = rawCanvas.createCanvas(64, 64);
        const mCtx = missingCanvas.getContext("2d");
        mCtx.fillStyle = "#ff00ff";
        mCtx.fillRect(0, 0, 64, 64);
        image = missingCanvas;
    }

    // Create a canvas to extract pixel data for DataTexture
    // This ensures compatibility with headless-gl which might not accept the Image object directly
    const width = image.width;
    const height = image.height;
    const canvas = rawCanvas.createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image as any, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);

    const texture = new THREE.DataTexture(new Uint8Array(imageData.data), width, height, THREE.RGBAFormat);
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestFilter;
    texture.encoding = THREE.sRGBEncoding;
    texture.needsUpdate = true;

    // Entity textures often need flipY = false because UVs in JEM are typically top-left origin
    texture.flipY = false;

    return new THREE.MeshStandardMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.1,
        side: THREE.DoubleSide,
    });
}

async function buildPart(part: JemPart, textureSize: [number, number], material: THREE.Material): Promise<THREE.Object3D> {
    const group = new THREE.Group();
    group.name = part.id;

    // 1. Translation
    if (part.translate) {
        // JEM translation is [x, y, z].
        // Note: Coordinates in JEM might need inversion based on 'invertAxis'.
        // Standard behavior is often just direct mapping, but let's watch out for Y/Z flips.
        group.position.set(part.translate[0], part.translate[1], part.translate[2]);
    }

    // 2. Rotation
    if (part.rotate) {
        const rx = (part.rotate[0] || 0) * THREE.MathUtils.DEG2RAD;
        const ry = (part.rotate[1] || 0) * THREE.MathUtils.DEG2RAD;
        const rz = (part.rotate[2] || 0) * THREE.MathUtils.DEG2RAD;
        group.rotation.set(rx, ry, rz);
    }

    // 3. Build Boxes
    if (part.boxes) {
        for (const box of part.boxes) {
            const mesh = buildBox(box, textureSize, material);
            group.add(mesh);
        }
    }

    // 4. Recursive Children
    if (part.submodels) {
        for (const sub of part.submodels) {
            const subMesh = await buildPart(sub, textureSize, material);
            group.add(subMesh);
        }
    }

    return group;
}

function buildBox(box: JemBox, textureSize: [number, number], material: THREE.Material): THREE.Mesh {
    const [x, y, z, w, h, d] = box.coordinates;
    const sizeAdd = box.sizeAdd || 0;

    const finalW = w + sizeAdd * 2;
    const finalH = h + sizeAdd * 2;
    const finalD = d + sizeAdd * 2;
    const finalX = x - sizeAdd;
    const finalY = y - sizeAdd;
    const finalZ = z - sizeAdd;

    // Geometry setup
    const geometry = new THREE.BufferGeometry();
    const vertices: number[] = [];
    const uvs: number[] = [];

    // Helper: Push a face (2 triangles)
    // Vertices in CCW order for front-facing normal
    // UVs map to corners
    const pushFace = (
        p0: number[],
        p1: number[],
        p2: number[],
        p3: number[], // coords
        uv: number[], // [uMin, vMin, uMax, vMax] raw pixels
    ) => {
        // Positions
        vertices.push(...p0, ...p1, ...p2);
        vertices.push(...p0, ...p2, ...p3);

        // UVs
        // Normalize
        const texW = textureSize[0] || 64;
        const texH = textureSize[1] || 64;

        // Ensure UV ordering matches vertex ordering
        // Standard face: 0(BL), 1(BR), 2(TR), 3(TL)
        // Texture: (uMin, vMax) -> (uMax, vMax) -> (uMax, vMin) -> (uMin, vMin)
        // Wait, texture origin (0,0) is top-left.
        // vMin is top, vMax is bottom.

        const u0 = uv[0] / texW; // Left
        const v0 = uv[1] / texH; // Top
        const u1 = uv[2] / texW; // Right
        const v1 = uv[3] / texH; // Bottom

        // With flipY=false on texture:
        // (0,0) UV is top-left of image.
        // So v=0 is top, v=1 is bottom.

        // Vert 0 (Bottom-Left in 3D) -> Texture Bottom-Left (u0, v1)
        // Vert 1 (Bottom-Right in 3D) -> Texture Bottom-Right (u1, v1)
        // Vert 2 (Top-Right in 3D) -> Texture Top-Right (u1, v0)
        // Vert 3 (Top-Left in 3D) -> Texture Top-Left (u0, v0)

        // Tri 1: 0, 1, 2
        uvs.push(u0, v1);
        uvs.push(u1, v1);
        uvs.push(u1, v0);

        // Tri 2: 0, 2, 3
        uvs.push(u0, v1);
        uvs.push(u1, v0);
        uvs.push(u0, v0);
    };

    // Calculate standard UVs if not overridden
    const tx = box.textureOffset ? box.textureOffset[0] : 0;
    const ty = box.textureOffset ? box.textureOffset[1] : 0;

    // Note: Dimensions must be integers for standard mapping
    const dw = Math.ceil(w);
    const dh = Math.ceil(h);
    const dd = Math.ceil(d);

    // Standard Box UV Layout (Java Edition):
    // Top:    [tx + dd,      ty,      tx + dd + dw,      ty + dd]
    // Bottom: [tx + dd + dw, ty,      tx + dd + dw + dw, ty + dd]
    // Right:  [tx + dd + dw, ty + dd, tx + dd + dw + dd, ty + dd + dh]
    // Front:  [tx + dd,      ty + dd, tx + dd + dw,      ty + dd + dh]
    // Left:   [tx,           ty + dd, tx + dd,           ty + dd + dh]
    // Back:   [tx + dd + dw + dd, ty + dd, tx + dd + dw + dd + dw, ty + dd + dh]

    // Assignments
    const uvTop = box.uvUp || [tx + dd, ty, tx + dd + dw, ty + dd];
    const uvBottom = box.uvDown || [tx + dd + dw, ty, tx + dd + 2 * dw, ty + dd];
    const uvRight = box.uvWest || [tx + dd + dw, ty + dd, tx + dd + dw + dd, ty + dd + dh]; // West/Right naming confusion. Usually side 1.
    const uvFront = box.uvNorth || [tx + dd, ty + dd, tx + dd + dw, ty + dd + dh];
    const uvLeft = box.uvEast || [tx, ty + dd, tx + dd, ty + dd + dh];
    const uvBack = box.uvSouth || [tx + dd + dw + dd, ty + dd, tx + dd + dw + dd + dw, ty + dd + dh];

    // Corners
    const x0 = finalX,
        x1 = finalX + finalW;
    const y0 = finalY,
        y1 = finalY + finalH;
    const z0 = finalZ,
        z1 = finalZ + finalD;

    // Front Face (+Z)
    // 0:BL(x0,y0,z1), 1:BR(x1,y0,z1), 2:TR(x1,y1,z1), 3:TL(x0,y1,z1)
    pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], uvFront);

    // Back Face (-Z)
    // 0:BL(x1,y0,z0), 1:BR(x0,y0,z0), 2:TR(x0,y1,z0), 3:TL(x1,y1,z0) (Reversed X for back view)
    pushFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], uvBack);

    // Right Face (+X)
    // 0:BL(x1,y0,z1), 1:BR(x1,y0,z0), 2:TR(x1,y1,z0), 3:TL(x1,y1,z1)
    pushFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], uvRight);

    // Left Face (-X)
    // 0:BL(x0,y0,z0), 1:BR(x0,y0,z1), 2:TR(x0,y1,z1), 3:TL(x0,y1,z0)
    pushFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], uvLeft);

    // Top Face (+Y)
    // 0:BL(x0,y1,z1), 1:BR(x1,y1,z1), 2:TR(x1,y1,z0), 3:TL(x0,y1,z0)
    pushFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], uvTop);

    // Bottom Face (-Y)
    // 0:BL(x0,y0,z0), 1:BR(x1,y0,z0), 2:TR(x1,y0,z1), 3:TL(x0,y0,z1)
    pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], uvBottom);

    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, material);
    return mesh;
}
