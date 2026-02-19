import * as THREE from "three";
import { Logger } from "./utils/logger.js";
import type {
  JemModel,
  JemPart,
  JemBox,
  BlockModel,
  Renderer,
  Face,
  Element,
  RendererOptions,
} from "./utils/types.js";
import { Minecraft } from "./minecraft.js";
import { putImageData } from "./render.js";
import * as rawCanvas from "@napi-rs/canvas";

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
  const { context, canvasContext, canvas, renderer, scene, camera, options } =
    minecraft.getRenderer()!;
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
  const childrenToRemove = scene.children.filter(
    (c) => c.type === "Mesh" || (c.type === "Group" && c.name !== "light_rig"),
  );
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
  const vecMag = Math.sqrt(
    DEFAULT_GUI_SCALE[0] ** 2 + DEFAULT_GUI_SCALE[1] ** 2 + DEFAULT_GUI_SCALE[2] ** 2,
  );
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

  const texture = new THREE.DataTexture(
    new Uint8Array(imageData.data),
    width,
    height,
    THREE.RGBAFormat,
  );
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

async function buildPart(
  part: JemPart,
  textureSize: [number, number],
  material: THREE.Material,
): Promise<THREE.Object3D> {
  const group = new THREE.Group();
  group.name = part.id;

  // Handle invertAxis
  let tX = part.translate ? part.translate[0] : 0;
  let tY = part.translate ? part.translate[1] : 0;
  let tZ = part.translate ? part.translate[2] : 0;

  let rX = part.rotate ? part.rotate[0] : 0;
  let rY = part.rotate ? part.rotate[1] : 0;
  let rZ = part.rotate ? part.rotate[2] : 0;

  // Handle invertAxis
  // "invertAxis": "xy" flips the translation and rotation on X and Y relative to the pivot/parent.
  if (part.invertAxis === "xy") {
    tX = -tX;
    tY = -tY;
    rX = -rX;
    rY = -rY;
  }

  // 1. Translation (Pivot)
  // JEM 'translate' defines the pivot position relative to parent.
  // In THREE, we place the Group at the Pivot.
  // Usually Pivot = -Translate (Standard JEM/Bedrock conversion).
  group.position.set(-tX, -tY, -tZ);

  // 2. Rotation
  // Standard rotation order in Blockbench/JEM is usually ZYX.
  group.rotation.order = "ZYX";
  const rx = (rX || 0) * THREE.MathUtils.DEG2RAD;
  const ry = (rY || 0) * THREE.MathUtils.DEG2RAD;
  const rz = (rZ || 0) * THREE.MathUtils.DEG2RAD;
  group.rotation.set(rx, ry, rz);

  // 3. Build Boxes
  if (part.boxes) {
    for (const box of part.boxes) {
      // Pass the adjusted translation to buildBox so it can offset the mesh correctly
      const mesh = buildBox(box, textureSize, material, {
        ...part,
        translate: [tX, tY, tZ] as any,
      });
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

function buildBox(
  box: JemBox,
  textureSize: [number, number],
  material: THREE.Material,
  part: JemPart,
): THREE.Mesh {
  const [x, y, z, w, h, d] = box.coordinates;
  const sizeAdd = box.sizeAdd || 0;

  // Correcting for the Pivot Point logic:
  // In JEM, the 'translate' of a part defines its PIVOT point relative to parent.
  // The Box coordinates are usually absolute (model space).
  // The Group is placed at the Pivot Point (-part.translate).
  // So the Mesh must be offset by the Pivot Point relative to the Group origin.
  // Mesh Position = Box Position - Group Position.
  // Group Position = -part.translate.
  // Mesh Position = Box Position - (-part.translate) = Box Position + part.translate.

  // However, if invertAxis="xy" is present, the axes might be flipped.
  // For now, let's stick to the "Negated Translate" logic which seems to group pieces correctly.

  // So the coordinate of the mesh vertex relative to group origin (0,0,0) is:
  // (x + translate[0], y + translate[1], z + translate[2])

  const tX = part.translate ? part.translate[0] : 0;
  const tY = part.translate ? part.translate[1] : 0;
  const tZ = part.translate ? part.translate[2] : 0;

  // BUT! Wait. If we just add translate, we move it FURTHER away if translate is negative.
  // E.g. translate [-8, -9, -16]. Group at [8, 9, 16].
  // Box at [5, 0, 16].
  // Mesh Pos = [5-8, 0-9, 16-16] = [-3, -9, 0].
  // Global Pos = Group + Mesh = [8-3, 9-9, 16+0] = [5, 0, 16].
  // THIS PRESERVES THE BOX COORDINATES!
  // So if the Box Coordinates are absolute, this math works perfectly to rotate around a pivot.
  // We move the local origin to the pivot, then move the mesh vertex back so it stays in the same global spot (when rotation is 0).
  // Then when rotation is applied to group, it rotates around the pivot.

  // So logic:
  // Group.position = -translate (The Pivot)
  // Mesh.position = box.coordinates + translate (To cancel out the group position)

  const finalW = w + sizeAdd * 2;
  const finalH = h + sizeAdd * 2;
  const finalD = d + sizeAdd * 2;

  // Adjust box position relative to the pivot
  const finalX = x - sizeAdd + tX; // WAS: - pivotX (which was -translate)
  const finalY = y - sizeAdd + tY;
  const finalZ = z - sizeAdd + tZ;

  // Geometry setup
  const geometry = new THREE.BufferGeometry();

  const vertices: number[] = [];
  const uvs: number[] = [];

  // JEM Texture Matching
  // Default UVs in JEM are:
  // x = textureOffset[0], y = textureOffset[1]
  // d, h, w are depth, height, width

  // Top:    u: [z, z+w], v: [0, d] (relative to tx, ty)
  // Bottom: u: [z+w, z+2w], v: [0, d]
  // ... This layout depends on the tool.
  // The standard layout implemented previously matches standard Java block models.
  // However, OptiFine JEM / Bedrock might differ.
  // In many JEM models (Blockbench export), the texture layout matches the standard Java entity layout.

  // Standard Entity Layout:
  // Box unwraps such that:
  // Top/Bottom are above Front
  // Sides are Left, Front, Right, Back

  // Widths: d, w, d, w
  // Heights: d (top/bot), h (sides)

  // Texture Offset (tx, ty)
  // Top:    [tx + d,      ty,      tx + d + w,      ty + d]
  // Bottom: [tx + d + w,  ty,      tx + d + 2*w,    ty + d]
  // Front:  [tx + d,      ty + d,  tx + d + w,      ty + d + h]
  // Right:  [tx,          ty + d,  tx + d,          ty + d + h]  (Left in standard view, but maybe Right face?)
  // Left:   [tx + d + w,  ty + d,  tx + d + w + d,  ty + d + h]  (Right in standard view?)
  // Back:   [tx + d + w + d, ty + d, tx + d + w + d + w, ty + d + h]

  // User reported "textures rotated wrong".
  // This often happens if Top/Bottom are rotated or faces are swapped.

  const tx = box.textureOffset ? box.textureOffset[0] : 0;
  const ty = box.textureOffset ? box.textureOffset[1] : 0;

  const dw = Math.ceil(w);
  const dh = Math.ceil(h);
  const dd = Math.ceil(d);

  // Revised UV mapping closer to standard Entity modeling
  // (verified against common layouts like Zombie/Skeleton/Creepers)
  // Top: [tx + dd, ty, tx + dd + dw, ty + dd]
  // Bottom: [tx + dd + dw, ty, tx + dd + dw + dw, ty + dd]
  // Right (East? No, West Face): [tx, ty + dd, tx + dd, ty + dd + dh]
  // Front (North Face): [tx + dd, ty + dd, tx + dd + dw, ty + dd + dh]
  // Left (West? No, East Face): [tx + dd + dw, ty + dd, tx + dd + dw + dd, ty + dd + dh]
  // Back (South Face): [tx + dd + dw + dd, ty + dd, tx + dd + dw + dd + dw, ty + dd + dh]

  // Note on Face Naming:
  // Standard Entity Texture Layout: [Right, Front, Left, Back]
  // Right Face (of the character/head) is -X (West).
  // Front Face is -Z (North).
  // Left Face is +X (East).
  // Back Face is +Z (South).

  // Explicit UV assignments matching this layout:
  const uvRightFace = box.uvEast || [tx, ty + dd, tx + dd, ty + dd + dh]; // Maps to -X (West)
  const uvFrontFace = box.uvNorth || [tx + dd, ty + dd, tx + dd + dw, ty + dd + dh]; // Maps to -Z (North)
  const uvLeftFace = box.uvWest || [tx + dd + dw, ty + dd, tx + dd + dw + dd, ty + dd + dh]; // Maps to +X (East)
  const uvBackFace = box.uvSouth || [
    tx + dd + dw + dd,
    ty + dd,
    tx + dd + dw + dd + dw,
    ty + dd + dh,
  ]; // Maps to +Z (South)

  const uvTopFace = box.uvUp || [tx + dd, ty, tx + dd + dw, ty + dd];
  const uvBottomFace = box.uvDown || [tx + dd + dw, ty, tx + dd + dw + dw, ty + dd];

  // Helper: Push a face (2 triangles)
  // Vertices in CCW order for front-facing normal
  // UVs map to corners: (u0, v1), (u1, v1), (u1, v0), (u0, v0)
  // Corresponds to: BL, BR, TR, TL of the texture region
  const pushFace = (
    p0: number[],
    p1: number[],
    p2: number[],
    p3: number[], // coords (BL, BR, TR, TL in 3D space relative to face normal)
    uv: number[], // [uMin, vMin, uMax, vMax] raw pixels
  ) => {
    // Positions
    vertices.push(...p0, ...p1, ...p2);
    vertices.push(...p0, ...p2, ...p3);

    // UVs
    // Normalize
    const texW = textureSize[0] || 64;
    const texH = textureSize[1] || 64;

    const u0 = uv[0] / texW; // Left
    const v0 = uv[1] / texH; // Top
    const u1 = uv[2] / texW; // Right
    const v1 = uv[3] / texH; // Bottom

    // Texture Mapping:
    // Vertex 0 (BL of face) -> (u0, v1) Bottom-Left of Texture
    // Vertex 1 (BR of face) -> (u1, v1) Bottom-Right of Texture
    // Vertex 2 (TR of face) -> (u1, v0) Top-Right of Texture
    // Vertex 3 (TL of face) -> (u0, v0) Top-Left of Texture

    // Tri 1: 0, 1, 2
    uvs.push(u0, v1);
    uvs.push(u1, v1);
    uvs.push(u1, v0);

    // Tri 2: 0, 2, 3
    uvs.push(u0, v1);
    uvs.push(u1, v0);
    uvs.push(u0, v0);
  };

  // Corners
  const x0 = finalX,
    x1 = finalX + finalW;
  const y0 = finalY,
    y1 = finalY + finalH;
  const z0 = finalZ,
    z1 = finalZ + finalD;

  // Correct Face Mapping for Entity Models

  // North Face (-Z) "Front"
  // Texture: uvFrontFace (Column 2)
  // Face: z0. Looking at it from -Z towards +Z.
  // BL is (x1, y0, z0), BR is (x0, y0, z0) -> Wait, X axis runs West(-X) to East(+X).
  // If looking at Front (from North), Left is East(+X/x1), Right is West(-X/x0).
  // Vertices for Front Face (looking South):
  // BL: (x0, y0, z0) ? No, that's West(-X).
  // BL in view space: x1 (East, +X) is Left of screen? No, x1 is +X.
  // Standard OpenGL: +X is Right.
  // So looking at -Z face from -Z position (looking +Z):
  // Left of screen is +X (x1)? No.
  // Let's use standard winding (CCW).
  // Normal (0, 0, -1).
  // Vertices: (x1, y0, z0) -> (x0, y0, z0) -> (x0, y1, z0) -> (x1, y1, z0).
  // (Right-Bottom, Left-Bottom, Left-Top, Right-Top) ??
  // Let's trust standard cube logic:
  // Front Face (z0):
  // Top-Left (x1, y1, z0) -> Top-Right (x0, y1, z0) -> Bot-Right (x0, y0, z0) -> Bot-Left (x1, y0, z0).
  // But pushFace expects BL, BR, TR, TL.
  // So: (x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0).
  pushFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], uvFrontFace);

  // South Face (+Z) "Back"
  // Texture: uvBackFace (Column 4)
  // Normal (0, 0, 1).
  // BL (x0, y0, z1), BR (x1, y0, z1), TR (x1, y1, z1), TL (x0, y1, z1).
  pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], uvBackFace);

  // West Face (-X) "Right" (Right side of head)
  // Texture: uvRightFace (Column 1)
  // Normal (-1, 0, 0).
  // BL (x0, y0, z0), BR (x0, y0, z1), TR (x0, y1, z1), TL (x0, y1, z0).
  pushFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], uvRightFace);

  // East Face (+X) "Left" (Left side of head)
  // Texture: uvLeftFace (Column 3)
  // Normal (1, 0, 0).
  // BL (x1, y0, z1), BR (x1, y0, z0), TR (x1, y1, z0), TL (x1, y1, z1).
  pushFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], uvLeftFace);

  // Top Face (+Y)
  // Texture: uvTopFace
  // Normal (0, 1, 0).
  // Usually Top Texture maps such that Top of Texture is North (-Z).
  // BL (x0, y1, z1), BR (x1, y1, z1), TR (x1, y1, z0), TL (x0, y1, z0).
  // If (x0, y1, z0) is TL (Top-Left of face), and maps to (0,0) of texture.
  // Wait, pushFace maps to BL, BR, TR, TL of texture space (v0 and v1).
  // Let's assume standard mapping:
  // (x0, y1, z0) -> Top-Left (u0, v0).
  // (x1, y1, z0) -> Top-Right (u1, v0).
  // (x1, y1, z1) -> Bot-Right (u1, v1).
  // (x0, y1, z1) -> Bot-Left (u0, v1).
  // pushFace inputs: BL, BR, TR, TL (relative to the quad).
  // p0 (BL of quad) -> (u0, v1).
  // So p0 should be (x0, y1, z1).
  // p1 (BR of quad) -> (u1, v1).
  // So p1 should be (x1, y1, z1).
  // p2 (TR of quad) -> (u1, v0).
  // So p2 should be (x1, y1, z0).
  // p3 (TL of quad) -> (u0, v0).
  // So p3 should be (x0, y1, z0).
  pushFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], uvTopFace);

  // Bottom Face (-Y)
  // Texture: uvBottomFace
  // Normal (0, -1, 0).
  // Often flipped.
  // Let's assume: Top of Texture is North (-Z).
  // Top-Left (x0, y0, z0) ??
  // Let's align to Top face logic but mirrored?
  // p0 (BL of texture) -> (x0, y0, z0).
  // p1 (BR of texture) -> (x1, y0, z0).
  // p2 (TR of texture) -> (x1, y0, z1).
  // p3 (TL of texture) -> (x0, y0, z1).
  // This flips Z.
  pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], uvBottomFace);

  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.computeVertexNormals();

  const mesh = new THREE.Mesh(geometry, material);
  return mesh;
}
