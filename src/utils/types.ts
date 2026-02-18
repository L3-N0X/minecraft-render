import type * as THREE from "three";
import type * as rawCanvas from "@napi-rs/canvas";
import type gl from "gl";

export type UnwrapPromise<T> = T extends PromiseLike<infer U> ? U : T;
export type UnwrapArray<T> = T extends Array<infer U> ? U : T;

export type Vector = readonly [number, number, number];
export type Vector4 = readonly [number, number, number, number];

export interface Transform {
    rotation: Vector;
    translation: Vector;
    scale: Vector;
}

export interface Rotation {
    angle?: number;
    axis?: string;
    origin?: Vector;
    rescale?: boolean;
}

export type BlockFaces = "north" | "south" | "east" | "west" | "up" | "down";
export type BlockSides =
    | "all"
    | "top"
    | "bottom"
    | "side"
    | "front"
    | "particle"
    | "pane"
    | "wood"
    | "back"
    | BlockFaces
    | string;

export type ItemModel = BlockModel;

export interface BlockModel {
    blockName?: string;
    parents?: string[];
    animationMaxTicks?: number;
    animationCurrentTick?: number;

    parent?: string;
    textures?: {
        [key: string]: string | { sprite: string } | undefined;
    };
    gui_light?: "front" | "side";
    display?: {
        gui?: Transform;
        ground?: Transform;
        fixed?: Transform;
        thirdperson_righthand?: Transform;
        firstperson_righthand?: Transform;
        firstperson_lefthand?: Transform;
    };
    tints?: (
        | {
              type: "minecraft:grass";
              temperature: number;
              downfall: number;
          }
        | {
              type: "minecraft:constant";
              value: number | [number, number, number];
          }
        | {
              type: "minecraft:potion";
              default: number;
          }
        | {
              type: "minecraft:dye";
              default: number;
          }
        | {
              type: "minecraft:map_color";
              default: number;
          }
        | {
              type: "minecraft:firework";
              default: number;
          }
    )[];
    elements?: Element[];

    // Block Entity extensions
    specialType?: string; // e.g. "minecraft:bed", "minecraft:chest"
    jemModel?: JemModel; // The parsed JEM model definition
    resolvedTexture?: string; // The resolved texture path for the entity
}

export interface JemModel {
    texture?: string;
    textureSize: [number, number];
    models: JemPart[];
}

export interface JemPart {
    part: string;
    id: string;
    invertAxis?: string;
    translate?: Vector;
    rotate?: Vector;
    mirror?: boolean;
    boxes?: JemBox[];
    submodels?: JemPart[];
    animations?: any[];
}

export interface JemBox {
    coordinates: [number, number, number, number, number, number]; // x, y, z, w, h, d
    textureOffset?: [number, number]; // u, v
    sizeAdd?: number;
    mirror?: boolean;
    // Per-face UV overrides (OptiFine/Bedrock style)
    uvNorth?: [number, number, number, number];
    uvEast?: [number, number, number, number];
    uvSouth?: [number, number, number, number];
    uvWest?: [number, number, number, number];
    uvUp?: [number, number, number, number];
    uvDown?: [number, number, number, number];
}

export interface Element {
    from?: Vector;
    to?: Vector;
    rotation?: Rotation;
    shade?: boolean;
    faces?: {
        [key in BlockFaces]?: Face;
    };

    calculatedSize?: Vector;
}

export interface Face {
    uv?: Vector4;
    texture: string;
    rotation?: number;
    cullface?: string;
    tintindex?: number;
}

export interface Renderer {
    scene: THREE.Scene;
    renderer: THREE.WebGLRenderer;
    canvas: rawCanvas.Canvas;
    canvasContext: rawCanvas.CanvasRenderingContext2D;
    context: ReturnType<typeof gl>;
    camera: THREE.OrthographicCamera;
    textureCache: { [key: string]: rawCanvas.Image };
    animatedCache: { [key: string]: AnimationMeta | null };
    options: RendererOptions;
}

export type AnimationMeta = {
    interpolate?: boolean; // Generate additional frames between keyframes where frametime > 1
    width?: number; //Custom dimensions for none square textures, unused in vanilla
    height?: number;
    frametime?: number; // Frame time in game ticks, default is 1
    frames?: (number | { index: number; time: number })[];
};

export interface RendererOptions {
    width?: number;
    height?: number;
    distance?: number;
    verbose?: number;
    plane?: number;
    animation?: boolean;
    useEmissive?: boolean;
    disableShade?: boolean;
    renderNoGui?: boolean;
}

/**
 * Lightweight renderer state used for 2D pixel-art item sprite rendering.
 * Unlike {@link Renderer}, this does not require a WebGL context or THREE.js scene.
 */
export interface SpriteRenderer {
    /** Cache of loaded images keyed by texture path. */
    textureCache: { [key: string]: rawCanvas.Image };
    /** Cache of animation metadata keyed by texture path (null means no animation). */
    animatedCache: { [key: string]: AnimationMeta | null };
    options: Required<Pick<RendererOptions, "width" | "height" | "distance" | "animation">>;
}
