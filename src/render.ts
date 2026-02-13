import * as THREE from "three";
import * as rawCanvas from "@napi-rs/canvas";
import gl from "gl";
import type { BlockModel, BlockSides, Element, Face, Renderer, RendererOptions, Transform } from "./utils/types.js";
import type { Minecraft } from "./minecraft.js";
import { distance, invert, mul, size } from "./utils/vector-math.js";
import { Logger } from "./utils/logger.js";
import { makeAnimatedPNG } from "./utils/apng.js";

const MATERIAL_FACE_ORDER = ["east", "west", "up", "down", "south", "north"] as const;
const TRANSPARENT_MATERIAL = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, alphaTest: 0.1 });

const DEFAULT_GUI: Transform = {
    rotation: [30, 225, 0],
    translation: [0, 0, 0],
    scale: [0.625, 0.625, 0.625],
};

export async function prepareRenderer({
    width = 1000,
    height = 1000,
    distance = 20,
    plane = 0,
    animation = true,
    ambientLight = 0.0,
    renderNoGui = false,
}: RendererOptions): Promise<Renderer> {
    const scene = new THREE.Scene();
    const context = gl(width, height);
    const canvas: any = new rawCanvas.Canvas(width, height);

    canvas.addEventListener = () => {};
    canvas.style = { width: width + "px", height: height + "px" };

    Logger.debug(() => `prepareRenderer(width=${width}, height=${height}, distance=${distance})`);
    const renderer = new THREE.WebGLRenderer({
        canvas,
        context,
        antialias: true,
        alpha: true,
        logarithmicDepthBuffer: true,
    });

    Logger.trace(() => `WebGL initialized`);

    renderer.sortObjects = false;

    const aspect = width / height;
    const camera = new THREE.OrthographicCamera(-distance * aspect, distance * aspect, distance, -distance, 0.01, 20000);

    const mainLight = new THREE.DirectionalLight(0xffffff, 1.0);
    mainLight.name = "main_light";
    scene.add(mainLight);

    const fillLight = new THREE.DirectionalLight(0xffffff, 0.4);
    fillLight.name = "fill_light";
    scene.add(fillLight);

    if (ambientLight > 0) {
        scene.add(new THREE.AmbientLight(0xffffff, ambientLight));
    }

    Logger.trace(() => `Light added to scene`);

    if (plane) {
        const origin = new THREE.Vector3(0, 0, 0);
        const length = 10;
        scene.add(new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), origin, length, 0xff0000));
        scene.add(new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), origin, length, 0x00ff00));
        scene.add(new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), origin, length, 0x0000ff));

        const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 3);
        const helper = new THREE.PlaneHelper(plane, 30, 0xffff00);
        scene.add(helper);

        Logger.debug(() => `Plane added to scene`);
    }

    return {
        scene,
        renderer,
        canvas,
        context,
        camera,
        textureCache: {},
        animatedCache: {},
        canvasContext: canvas.getContext("2d"),
        options: { width, height, distance, plane, animation, renderNoGui },
    };
}

export async function destroyRenderer(renderer: Renderer) {
    Logger.debug(() => `Renderer destroy in progress...`);

    await new Promise((resolve) => setTimeout(resolve, 500));
    renderer.renderer.info.reset();
    renderer.context.getExtension("STACKGL_destroy_context")!.destroy();

    Logger.debug(() => `Renderer destroyed`);
}

function getDefaultUV(element: Element, direction: string): [number, number, number, number] {
    const from = element.from!;
    const to = element.to!;

    switch (direction) {
        case "north":
            return [16 - to[0], 16 - to[1], 16 - from[0], 16 - from[1]];
        case "south":
            return [from[0], 16 - to[1], to[0], 16 - from[1]];
        case "west":
            return [from[2], 16 - to[1], to[2], 16 - from[1]];
        case "east":
            return [16 - to[2], 16 - to[1], 16 - from[2], 16 - from[1]];
        case "up":
            return [from[0], 16 - to[2], to[0], 16 - from[2]];
        case "down":
            return [from[0], from[2], to[0], to[2]];
        default:
            return [0, 0, 16, 16];
    }
}

export async function render(minecraft: Minecraft, block: BlockModel): Promise<BlockModel & { buffer: Buffer; skip?: string }> {
    const { context, canvasContext, canvas, renderer, scene, camera, options } = minecraft.getRenderer()!;
    const resultBlock: BlockModel & { buffer: Buffer; skip?: string } = block as any;

    const gui = block.display?.gui || (options.renderNoGui ? DEFAULT_GUI : undefined);

    if (!gui || !block.elements || !block.textures) {
        resultBlock.skip = !gui ? "no gui" : !block.elements ? "no element" : "no texture";
        return resultBlock;
    }

    Logger.trace(() => `Started rendering ${resultBlock.blockName}`);

    camera.zoom = 1.0 / distance(gui.scale);

    Logger.trace(() => `Camera zoom = ${camera.zoom}`);

    if (typeof block.animationCurrentTick == "undefined") {
        block.animationCurrentTick = 0;
    }

    // block.elements!.reverse();

    const { width, height } = options as { width: number; height: number };

    const buffers = [];
    const tempBuffer = new Uint8Array(4 * width);
    const pixels = new Uint8Array(4 * width * height);
    const data = new rawCanvas.ImageData(width, height);

    do {
        Logger.trace(() => `Frame[${block.animationCurrentTick}] started`);

        const clean = [];
        let i = 0;

        Logger.trace(() => `Element count = ${block.elements!.length}`);

        for (const element of block.elements!) {
            Logger.trace(() => `Element[${i}] started rendering`);
            const calculatedSize = size(element.from!, element.to!);
            const finalSize = calculatedSize.map((s) => Math.max(s, 0.1)) as [number, number, number];

            if (element.rotation?.rescale) {
                const angle = Math.abs(element.rotation.angle! * THREE.MathUtils.DEG2RAD);
                const scale = 1 / Math.cos(angle);
                if (element.rotation.axis == "y") {
                    finalSize[0] *= scale;
                    finalSize[2] *= scale;
                } else if (element.rotation.axis == "x") {
                    finalSize[1] *= scale;
                    finalSize[2] *= scale;
                } else if (element.rotation.axis == "z") {
                    finalSize[0] *= scale;
                    finalSize[1] *= scale;
                }
            }

            element.calculatedSize = finalSize;

            const geometry = new THREE.BoxGeometry(...finalSize, 1, 1, 1);
            const materials = await constructBlockMaterial(minecraft, block, element);
            const cube = new THREE.Mesh(geometry, materials);

            cube.position.set(0, 0, 0);
            cube.position.add(new THREE.Vector3(...element.from!));
            cube.position.add(new THREE.Vector3(...element.to!));
            cube.position.multiplyScalar(0.5);
            cube.position.add(new THREE.Vector3(-8, -8, -8));

            Logger.trace(() => `Element[${i}] position set to ${cube.position.toArray().join(",")}`);

            if (element.rotation) {
                const origin = new THREE.Vector3(...element.rotation.origin!).add(new THREE.Vector3(-8, -8, -8));
                const angle = element.rotation.angle! * THREE.MathUtils.DEG2RAD;

                cube.position.sub(origin);

                if (element.rotation.axis == "y") {
                    cube.position.applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
                    cube.rotateY(angle);
                } else if (element.rotation.axis == "x") {
                    cube.position.applyAxisAngle(new THREE.Vector3(1, 0, 0), angle);
                    cube.rotateX(angle);
                } else if (element.rotation.axis == "z") {
                    cube.position.applyAxisAngle(new THREE.Vector3(0, 0, 1), angle);
                    cube.rotateZ(angle);
                }

                cube.position.add(origin);
                cube.updateMatrix();

                Logger.trace(() => `Element[${i}] rotation applied`);
            }

            cube.renderOrder = ++i;

            scene.add(cube);
            clean.push(cube);
        }

        const rx = gui.rotation[0] * THREE.MathUtils.DEG2RAD;

        let guiRotationY = gui.rotation[1];
        if (
            block.blockName?.endsWith("_stairs") ||
            block.parents?.includes("block/stairs") ||
            block.parents?.includes("minecraft:block/stairs")
        ) {
            guiRotationY += 180;
        }

        const ry = (guiRotationY + 270 + (block.gui_light === "front" ? 0 : 0)) * THREE.MathUtils.DEG2RAD;

        const hDist = options.distance! * Math.cos(rx);
        camera.position.set(hDist * Math.sin(ry), options.distance! * Math.sin(rx), hDist * Math.cos(ry));

        camera.lookAt(0, 0, 0);
        camera.position.add(new THREE.Vector3(...gui.translation));
        camera.updateMatrix();
        camera.updateProjectionMatrix();

        const mainLight = scene.getObjectByName("main_light") as THREE.DirectionalLight;
        const fillLight = scene.getObjectByName("fill_light") as THREE.DirectionalLight;
        if (mainLight && fillLight) {
            if (block.gui_light === "front") {
                mainLight.position.copy(camera.position);
                mainLight.intensity = 1.2;
                fillLight.intensity = 0;
            } else {
                const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
                const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
                const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);

                // Main light: top-left relative to camera
                mainLight.intensity = 1.2;
                mainLight.position.copy(camera.position).add(right.clone().multiplyScalar(-5)).add(up.clone().multiplyScalar(8));
                // .add(forward.clone().multiplyScalar(-15));

                // Fill light: top-right relative to camera to hit other sides
                fillLight.intensity = 0.0;
                fillLight.position.copy(camera.position).add(right.clone().multiplyScalar(20)).add(up.clone().multiplyScalar(10));
            }
        }

        Logger.trace(() => `Camera position set ${camera.position.toArray().join(",")}`);

        renderer.render(scene, camera);
        putImageData(context, canvasContext, tempBuffer, pixels, data, width, height);

        const buffer = canvas.toBuffer("image/png");
        buffers.push(buffer);

        Logger.trace(() => `Image rendered, buffer size = ${buffer.byteLength} bytes`);

        for (const old of clean) {
            scene.remove(old);
        }

        Logger.trace(() => `Scene cleared`);

        Logger.trace(() => `Frame[${block.animationCurrentTick}] completed`);
    } while (options.animation && (block.animationMaxTicks ?? 1) > ++block.animationCurrentTick);

    resultBlock.buffer = buffers.length == 1 ? buffers[0] : makeAnimatedPNG(buffers, () => ({ numerator: 1, denominator: 10 }));

    return resultBlock;
}

async function constructTextureMaterial(
    minecraft: Minecraft,
    block: BlockModel,
    path: string,
    face: Face,
    element: Element,
    direction: string,
) {
    const { textureCache, animatedCache, options } = minecraft.getRenderer()!;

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
        Logger.warn(() => `Failed to load texture ${path}: ${e}`);
        const missingCanvas = rawCanvas.createCanvas(16, 16);
        const mCtx = missingCanvas.getContext("2d");
        mCtx.fillStyle = "black";
        mCtx.fillRect(0, 0, 16, 16);
        mCtx.fillStyle = "#ff00ff";
        mCtx.fillRect(0, 0, 8, 8);
        mCtx.fillRect(8, 8, 8, 8);
        image = missingCanvas;
        textureCache[path] = image as any;
    }

    const animationMeta = animatedCache[path]
        ? animatedCache[path]
        : (animatedCache[path] = await minecraft.getTextureMetadata(path));

    const width = image.width;
    let height = animationMeta ? width : image.height;
    let frame = 0;

    if (animationMeta) {
        // TODO: Consider custom frame times
        Logger.trace(() => `Face[${direction}] is animated!`);

        const frameCount = image.height / width;

        if (block.animationCurrentTick == 0) {
            block.animationMaxTicks = Math.max(block.animationMaxTicks || 1, frameCount * (animationMeta.frametime || 1));
        } else {
            frame = Math.floor(block.animationCurrentTick! / (animationMeta.frametime || 1)) % frameCount;
        }
    }

    const rawUv = face.uv ?? getDefaultUV(element, direction);
    const uv = [(rawUv[0] / 16) * width, (rawUv[1] / 16) * height, (rawUv[2] / 16) * width, (rawUv[3] / 16) * height];

    const sX = Math.min(uv[0], uv[2]);
    const sY = Math.min(uv[1], uv[3]) + frame * height;
    const sW = Math.abs(uv[2] - uv[0]);
    const sH = Math.abs(uv[3] - uv[1]);

    // Canvas size should be consistent with the source UV size to avoid stretching/tiling artifacts
    // when using part of a texture on a smaller face (e.g. pressure plates).
    // However, for correct rotation handling, we might need a square canvas or handle aspect ratios carefully.
    // If we simply use sW/sH for canvas size, the texture is just that part.
    // But THREE.js maps the geometry UVs (0..1) to this texture.
    //
    // If we use the full texture size (width/height), but draw a small portion stretched to it (drawImage(..., 0, 0, width, height)),
    // it effectively zooms in on that portion.
    //
    // The issue described (duplication of pixel rows) happens when `drawImage` scales the source region (sW, sH)
    // to the destination (width, height). If sW != width, interpolation or repeating happens.
    // Since we are creating a specific texture for THIS face, we should probably create it at the size of the UV crop,
    // so no scaling happens during the canvas draw.

    const rotated90 = face.rotation === 90 || face.rotation === 270;
    const canvasW = Math.ceil(rotated90 ? sH : sW);
    const canvasH = Math.ceil(rotated90 ? sW : sH);

    if (canvasW <= 0 || canvasH <= 0) {
        return TRANSPARENT_MATERIAL;
    }

    const canvas = rawCanvas.createCanvas(canvasW, canvasH);
    const ctx = canvas.getContext("2d");

    ctx.imageSmoothingEnabled = false;

    // Move to center of the new canvas to perform rotation
    ctx.translate(canvasW / 2, canvasH / 2);

    if (face.rotation) {
        ctx.rotate(face.rotation * THREE.MathUtils.DEG2RAD);
        Logger.trace(() => `Face[${direction}] rotation applied`);
    }

    // After rotation, we are in the coordinate system of the source image (sort of).
    // We need to draw the image centered at (0,0) in this rotated space.
    // The source image has dimensions sW, sH.
    // So we draw at -sW/2, -sH/2.
    //
    // TODO: Fix flipping for button, fence and other partial blocks, walls are correct though. Maybe the logic with full face does not work because walls and fences use full painted textures with smaller uv

    let flipX = uv[0] > uv[2];
    const flipY = uv[1] > uv[3];

    const isFullFace = sW === width && sH === height;
    const isWeirdBlock = block.blockName && /wall|pickle|pressure_plate|fence_inventory/.test(block.blockName);
    const needsFix = (direction === "up" || direction === "down") && !isFullFace && isWeirdBlock;

    // Apply horizontal flip for partial blocks on top/bottom faces
    if (needsFix) {
        flipX = !flipX;
    }

    // Apply flips locally if needed.
    // Note: flips in Minecraft UV usually mean flipping the source lookup.
    // If we simply scale the context, it works relative to the drawing origin.
    ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);

    // Draw the image centered
    ctx.drawImage(image, sX, sY, sW, sH, -sW / 2, -sH / 2, sW, sH);

    Logger.trace(() => `Face[${direction}] uv applied`);

    const imageData = ctx.getImageData(0, 0, canvasW, canvasH);
    const texture = new THREE.DataTexture(new Uint8Array(imageData.data), canvasW, canvasH, THREE.RGBAFormat);
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestFilter;

    // Only flip Y if it's a side face or if it's a top/bottom face that covers the full block.
    // Smaller parts (walls, sea pickles) seem to need flipY=false for up/down.
    if (needsFix) {
        texture.flipY = false;
    } else {
        texture.flipY = true;
    }

    texture.needsUpdate = true;

    Logger.trace(() => `Face[${direction}] texture is ready`);

    const useShade = options.disableShade ? false : (element.shade ?? true);

    return new THREE.MeshStandardMaterial({
        map: texture,
        color: 0xffffff,
        transparent: true,
        roughness: 1,
        metalness: 0,
        emissive: options.useEmissive && !useShade ? 0xffffff : 0x000000,
        emissiveIntensity: options.useEmissive && !useShade ? 1 : 0,
        alphaTest: 0.05,
        side: THREE.FrontSide,
    });
}

async function constructBlockMaterial(minecraft: Minecraft, block: BlockModel, element: Element): Promise<THREE.Material[]> {
    if (!element?.faces) {
        Logger.debug(() => `Element faces are missing, will be skipped`);
        return [];
    }

    return <any>(
        await Promise.all(
            MATERIAL_FACE_ORDER.map((direction) => decodeFace(direction, element?.faces?.[direction], block, element, minecraft)),
        )
    );
}

async function decodeFace(
    direction: string,
    face: Face | null | undefined,
    block: BlockModel,
    element: Element,
    minecraft: Minecraft,
): Promise<THREE.Material> {
    if (!face) {
        Logger.trace(() => `Face[${direction}] doesn't exist`);
        return TRANSPARENT_MATERIAL;
    }

    const decodedTexture = decodeTexture(face.texture, block);

    if (!decodedTexture) {
        Logger.debug(() => `Face[${direction}] exist but texture couldn't be decoded! texture=${face.texture}`);
        return TRANSPARENT_MATERIAL;
    }

    return await constructTextureMaterial(minecraft, block, decodedTexture!, face!, element, direction);
}

function decodeTexture(texture: string, block: BlockModel): string | null {
    if (typeof texture !== "string") return null;
    texture = texture ?? "";
    if (!texture) return null;
    if (!texture.startsWith("#")) {
        if (block.textures && block.textures[texture as BlockSides]) {
            const correctedTextureName = block.textures[texture as BlockSides]!;
            Logger.debug(
                () => `Texture "${texture}" found in textures, treating as variable resolved to "${correctedTextureName}"`,
            );
            return decodeTexture(correctedTextureName, block);
        }
        return texture;
    }

    const correctedTextureName = block.textures![texture.substring(1) as BlockSides]!;

    Logger.trace(() => `Texture "${texture}" decoded to "${correctedTextureName}"`);

    return decodeTexture(correctedTextureName, block);
}

function putImageData(
    gl: WebGLRenderingContext,
    canvasContext: rawCanvas.CanvasRenderingContext2D,
    tempBuffer: Uint8Array,
    pixels: Uint8Array,
    data: rawCanvas.ImageData,
    width: number,
    height: number,
) {
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

    const halfHeight = (height / 2) | 0; // the | 0 keeps the result an int
    const bytesPerRow = width * 4;

    for (let y = 0; y < halfHeight; ++y) {
        const topOffset = y * bytesPerRow;
        const bottomOffset = (height - y - 1) * bytesPerRow;

        // make copy of a row on the top half
        tempBuffer.set(pixels.subarray(topOffset, topOffset + bytesPerRow));

        // copy a row from the bottom half to the top
        pixels.copyWithin(topOffset, bottomOffset, bottomOffset + bytesPerRow);

        // copy the copy of the top half row to the bottom half
        pixels.set(tempBuffer, bottomOffset);
    }

    data.data.set(pixels);
    canvasContext.putImageData(data, 0, 0);
}
