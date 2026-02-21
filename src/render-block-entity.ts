import * as THREE from "three";
import * as rawCanvas from "@napi-rs/canvas";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { BlockModel, RendererOptions } from "./utils/types.js";
import type { Minecraft } from "./minecraft.js";
import { Logger } from "./utils/logger.js";
import { makeAnimatedPNG } from "./utils/apng.js";
import { putImageData } from "./render.js";
import { distance as vecDistance } from "./utils/vector-math.js";
import * as fs from "fs";
import * as path from "path";

const DEFAULT_GUI_ROTATION: [number, number, number] = [30, 225, 0];

// The default GUI scale used by the regular block renderer in render.ts.
// GLTF models are in meter-scale (≈1 unit per block), while regular blocks
// use 16-unit space.  We multiply by GLTF_TO_BLOCK_SCALE to normalise them
// into the same coordinate space before applying the GUI display transforms.
const DEFAULT_GUI_SCALE: [number, number, number] = [0.625, 0.625, 0.625];
const GLTF_TO_BLOCK_SCALE = 16;

/**
 * Per-GLTF-file Y-rotation correction (degrees) applied to the scene group
 * before the camera orbit.  Each GLTF was authored with a different "forward"
 * direction; this table re-aligns them so their south face points toward the
 * camera's expected viewing direction (+Z / south in Minecraft's block space).
 *
 * Values were determined empirically:
 *   bed      → authored with head at -Z, needs +180° to face camera correctly
 *   banner   → authored facing +X, needs +90° CCW to face camera
 *   chest    → 0° (faces +Z already, symmetric enough)
 *   shulker  → 0° (symmetric cube)
 *   shield   → 0° (verify)
 *   decorated_pot → 0° (verify)
 *   head_*   → 0° (verify per kind)
 */
const GLTF_Y_CORRECTION: Record<string, number> = {
  "bed.gltf": 135,
  "banner.gltf": 135,
  "chest.gltf": 135,
  "trapped_chest.gltf": 135,
  "ender_chest.gltf": 135,
  "shulker_box.gltf": 135,
  "shield.gltf": 135,
  "decorated_pot.gltf": 135,
  "copper_golem_statue.gltf": 135,
  "head_skeleton.gltf": 135,
  "head_wither_skeleton.gltf": 135,
  "head_zombie.gltf": 135,
  "head_creeper.gltf": 135,
  "head_piglin.gltf": 135,
  "head_player.gltf": 135,
  "head_dragon.gltf": 135,
};

/**
 * Apply the browser globals that Three.js r146 references internally even when
 * we are running in Node.js.  We call this once per process, guarded so it is
 * safe to call multiple times.
 */
function ensureBrowserGlobals() {
  const g = globalThis as any;
  if (!g.__browserGlobalsPatched) {
    g.__browserGlobalsPatched = true;
    if (!g.self) g.self = g;
    if (!g.Event) {
      g.Event = class Event {
        type: string;
        constructor(t: string) {
          this.type = t;
        }
      };
    }
    if (!g.ProgressEvent) {
      g.ProgressEvent = class ProgressEvent {
        type: string;
        lengthComputable: boolean;
        loaded: number;
        total: number;
        constructor(t: string, o?: any) {
          this.type = t;
          this.lengthComputable = o?.lengthComputable ?? false;
          this.loaded = o?.loaded ?? 0;
          this.total = o?.total ?? 0;
        }
      };
    }
  }
}

/**
 * Strip the `images`, `textures`, and `samplers` sections from the raw GLTF
 * JSON and remove all texture references from materials.  This prevents
 * GLTFLoader from attempting to load textures via `fetch()` / `ImageLoader`,
 * which do not work for embedded data-URIs in Node.js.  We apply our own
 * textures manually after parse() returns.
 */
function stripGltfTextures(gltfData: any): any {
  const stripped = { ...gltfData, images: [], textures: [], samplers: [] };
  if (stripped.materials) {
    stripped.materials = stripped.materials.map((m: any) => {
      const clean = { ...m };
      if (clean.pbrMetallicRoughness) {
        clean.pbrMetallicRoughness = { ...clean.pbrMetallicRoughness };
        delete clean.pbrMetallicRoughness.baseColorTexture;
        delete clean.pbrMetallicRoughness.metallicRoughnessTexture;
      }
      delete clean.normalTexture;
      delete clean.occlusionTexture;
      delete clean.emissiveTexture;
      return clean;
    });
  }
  return stripped;
}

export async function renderBlockEntity(
  minecraft: Minecraft,
  block: BlockModel,
): Promise<BlockModel & { buffer: Buffer; skip?: string }> {
  const renderer = minecraft.getRenderer();
  if (!renderer) {
    throw new Error("Renderer is not prepared. Call prepareRenderEnvironment() first.");
  }

  const resultBlock = block as BlockModel & { buffer: Buffer; skip?: string };

  if (!block.gltfPath) {
    resultBlock.skip = "no gltfPath for special model";
    return resultBlock;
  }

  if (!block.display?.gui) {
    resultBlock.skip = "no gui display transformation";
    return resultBlock;
  }

  const { scene, camera, options, context, canvasContext, canvas } = renderer;
  const width = options.width || 1000;
  const height = options.height || 1000;
  const distance = options.distance || 20;

  Logger.trace(() => `Started rendering block entity ${resultBlock.blockName}`);

  if (typeof block.animationCurrentTick === "undefined") {
    block.animationCurrentTick = 0;
  }

  // Ensure browser globals that GLTFLoader references (self, ProgressEvent, Event)
  // are available in the Node.js environment.
  ensureBrowserGlobals();

  // Load the GLTF model:
  //  1. Read the file from disk with fs (avoids fetch() for the outer JSON).
  //  2. Strip embedded images/textures from the JSON so GLTFLoader never tries
  //     to load them via fetch() / ImageLoader (which fail in Node.js).
  //  3. Call GLTFLoader.parse() with the stripped JSON to build the geometry.
  //  4. Apply our own DataTexture to all materials afterward.
  let gltfScene: THREE.Group;
  let embeddedImageBase64: string | null = null;

  try {
    const absoluteGltfPath = path.resolve(block.gltfPath);
    const gltfData = JSON.parse(await fs.promises.readFile(absoluteGltfPath, "utf-8"));

    // Capture the first embedded base64 image before stripping it, so we can
    // use it as a fallback texture when no resolved texture is provided.
    const firstImage = gltfData.images?.[0];
    if (firstImage?.uri?.startsWith("data:image/")) {
      const match = firstImage.uri.match(/^data:[^;]+;base64,(.+)$/s);
      if (match) embeddedImageBase64 = match[1];
    }

    const strippedData = stripGltfTextures(gltfData);

    const gltfLoader = new GLTFLoader();
    const gltfResult: any = await new Promise((resolve, reject) => {
      gltfLoader.parse(JSON.stringify(strippedData), "", resolve, reject);
    });
    gltfScene = gltfResult.scene as THREE.Group;
  } catch (e) {
    Logger.warn(
      () =>
        `Failed to load GLTF model for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`,
    );
    resultBlock.skip = `failed to load GLTF: ${e instanceof Error ? e.message : String(e)}`;
    return resultBlock;
  }

  // Build the texture to apply:
  //   - Prefer block.resolvedTexture (from jar) if available.
  //   - Fall back to the embedded base64 image extracted from the GLTF.
  let texture: THREE.DataTexture | null = null;

  if (block.resolvedTexture) {
    try {
      const textureBuffer = await minecraft.getTextureFile(block.resolvedTexture);
      const image = await rawCanvas.loadImage(textureBuffer);
      const texCanvas = rawCanvas.createCanvas(image.width, image.height);
      const ctx = texCanvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const imageData = ctx.getImageData(0, 0, image.width, image.height);
      texture = new THREE.DataTexture(
        new Uint8Array(imageData.data),
        image.width,
        image.height,
        THREE.RGBAFormat,
      );
      texture.magFilter = THREE.NearestFilter;
      texture.minFilter = THREE.NearestFilter;
      // DataTexture stores pixels top-row-first (image convention).
      // GLTF UVs also use V=0 at the top, so no flip is needed.
      // flipY=true would incorrectly invert the texture vertically.
      texture.flipY = false;
      texture.needsUpdate = true;
    } catch (e) {
      Logger.warn(
        () =>
          `Failed to load resolved texture ${block.resolvedTexture} for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  if (!texture && embeddedImageBase64) {
    try {
      const imgBuf = Buffer.from(embeddedImageBase64, "base64");
      const image = await rawCanvas.loadImage(imgBuf);
      const texCanvas = rawCanvas.createCanvas(image.width, image.height);
      const ctx = texCanvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const imageData = ctx.getImageData(0, 0, image.width, image.height);
      texture = new THREE.DataTexture(
        new Uint8Array(imageData.data),
        image.width,
        image.height,
        THREE.RGBAFormat,
      );
      texture.magFilter = THREE.NearestFilter;
      texture.minFilter = THREE.NearestFilter;
      texture.flipY = false;
      texture.needsUpdate = true;
    } catch (e) {
      Logger.warn(
        () =>
          `Failed to decode embedded GLTF texture for ${block.blockName}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Apply the texture to all meshes in the scene.
  if (texture) {
    gltfScene.traverse((child: any) => {
      if (child.isMesh) {
        const mesh = child as THREE.Mesh;
        const applyTexture = (mat: THREE.Material) => {
          const m = mat as THREE.MeshStandardMaterial;
          m.map = texture!;
          m.needsUpdate = true;
        };
        if (Array.isArray(mesh.material)) {
          mesh.material.forEach(applyTexture);
        } else {
          applyTexture(mesh.material);
        }
      }
    });
  }

  // The GUI display.gui rotation encodes the camera orbit angles (same convention
  // as the regular block renderer in render.ts). The geometry receives only
  // scale (×16 to convert meter-scale → block space) and translation.
  // Per-GLTF Y correction re-aligns each model's "forward" direction.
  const guiTransform = block.display.gui;
  const scale = guiTransform.scale ?? [1, 1, 1];
  const guiRot = guiTransform.rotation ?? ([...DEFAULT_GUI_ROTATION] as [number, number, number]);
  const translation = guiTransform.translation ?? [0, 0, 0];

  // Per-GLTF Y correction: each GLTF was authored with a different "forward"
  // direction. Rotate the model around Y to align south (+Z) toward the camera.
  const gltfFileName = path.basename(block.gltfPath);
  const yCorrectionDeg = GLTF_Y_CORRECTION[gltfFileName] ?? 0;
  gltfScene.rotation.order = "YXZ";
  gltfScene.rotation.y = THREE.MathUtils.degToRad(yCorrectionDeg);

  // Scale ×16: GLTF meter-scale → 16-unit block space. GUI scale applied on top.
  gltfScene.scale.set(
    scale[0] * GLTF_TO_BLOCK_SCALE,
    scale[1] * GLTF_TO_BLOCK_SCALE,
    scale[2] * GLTF_TO_BLOCK_SCALE,
  );
  gltfScene.position.set(translation[0], translation[1], translation[2]);

  // Match the camera zoom formula from render.ts.
  camera.zoom = (1 / vecDistance(DEFAULT_GUI_SCALE)) * (scale[0] / DEFAULT_GUI_SCALE[0]);
  camera.updateProjectionMatrix();

  scene.add(gltfScene);

  const buffers: Buffer[] = [];
  const tempBuffer = new Uint8Array(4 * width);
  const pixels = new Uint8Array(4 * width * height);
  const data = new rawCanvas.ImageData(width, height);

  do {
    Logger.trace(() => `Frame[${block.animationCurrentTick}] started for ${block.blockName}`);

    // Camera orbits using the GUI rotation angles — same formula as render.ts.
    // rx = elevation (rotation[0]), ry = horizontal orbit (rotation[1] + 270°).
    const rx = guiRot[0] * THREE.MathUtils.DEG2RAD;
    const ry = (guiRot[1] + 270) * THREE.MathUtils.DEG2RAD;

    const hDist = distance * Math.cos(rx);
    camera.position.set(hDist * Math.sin(ry), distance * Math.sin(rx), hDist * Math.cos(ry));

    camera.lookAt(0, 0, 0);
    camera.updateMatrix();
    camera.updateProjectionMatrix();

    renderer.renderer.render(scene, camera);
    putImageData(context, canvasContext, tempBuffer, pixels, data, width, height);

    const buffer = canvas.toBuffer("image/png");
    buffers.push(buffer);

    Logger.trace(
      () => `Image rendered for ${block.blockName}, buffer size = ${buffer.byteLength} bytes`,
    );
    Logger.trace(() => `Frame[${block.animationCurrentTick}] completed for ${block.blockName}`);
  } while (options.animation && (block.animationMaxTicks ?? 1) > ++block.animationCurrentTick!);

  scene.remove(gltfScene);

  resultBlock.buffer =
    buffers.length === 1
      ? buffers[0]
      : makeAnimatedPNG(buffers, () => ({ numerator: 1, denominator: 10 }));

  return resultBlock;
}
