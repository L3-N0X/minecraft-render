# GEMINI.md - Project Context

## Project Overview

**minecraft-render** is a Node.js-based tool designed to render Minecraft block and item models directly from a `.jar` file. It leverages `THREE.js` for 3D rendering and `gl` for headless WebGL support, allowing it to run in server environments without a graphical display.

### Key Technologies

- **TypeScript**: Main programming language.
- **THREE.js**: 3D engine used to build and render the block models.
- **gl (headless-gl)**: Provides a WebGL context in Node.js.
- **@napi-rs/canvas**: Used for image manipulation and capturing the render output.
- **node-stream-zip**: For efficient reading of assets from Minecraft `.jar` files.
- **Commander.js**: For the CLI interface.

### Architecture

- `src/minecraft.ts`: The core `Minecraft` class which handles opening JAR files, extracting models, resolving model inheritance (parents), and caching textures.
- `src/render.ts`: Contains the rendering pipeline. It sets up the `THREE.js` scene, camera (orthographic for GUI style), and lights. It translates Minecraft's JSON model elements into 3D meshes and materials.
- `src/utils/`: Contains helpers for JAR interaction, vector mathematics, logging, and APNG generation.

## Building and Running

### Development Commands

- **Build**: `npm run build` - Compiles TypeScript to the `dist/` directory.
- **Test**: `npm test` - Runs the test suite using the `nole` test runner.
- **Prepare**: `npm run prepare` - Automatically runs the build before publication.

### CLI Usage

The tool can be used via the CLI:

```sh
node bin/minecraft-render.js <jar-path> [output-dir] [options]
```

Common options include `--width`, `--height`, `--filter` (regex for block names), and `--no-animation`.

### Headless Environments

In CI/CD or linux servers, `xvfb` is required:

```sh
xvfb-run --auto-servernum minecraft-render <jar-path> <output-dir>
```

## Development Conventions

### Coding Style

- **TypeScript Strict Mode**: The project uses `strict: true` in `tsconfig.json`.
- **ES Modules**: Uses `type: "module"` and `NodeNext` module resolution. Imports must include `.js` extensions.
- **Asynchronous Flow**: Extensively uses `async/await` and asynchronous generators for rendering multiple blocks.

### Model Handling

- Minecraft models often inherit from parents (e.g., `block/cube_all`). The `Minecraft.getModel()` method recursively merges these parents to produce the final model definition.
- Texture variables (starting with `#`) are resolved against the `textures` mapping in the model JSON.

### Rendering Details

- **GUI Light**: Supports `front` and `side` lighting patterns matching Minecraft's GUI rendering.
- **Animations**: Detects `.mcmeta` files for textures and can generate Animated PNGs (APNG) if multiple frames are present.
- **Transparency**: Uses `alphaTest` and `transparent: true` in materials to handle Minecraft's cut-out and translucent textures.

## Key Files

- `src/index.ts`: Public API entry point.
- `src/minecraft.ts`: JAR and model management logic.
- `src/render.ts`: Core 3D rendering logic.
- `src/utils/jar.ts`: JAR file reading utilities.
- `bin/minecraft-render.js`: CLI entry point script.
