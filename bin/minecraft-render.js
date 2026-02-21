#!/usr/bin/env node

import path from "path";
import fs from "fs";
import mkdirp from "mkdirp";
import { program } from "commander";
import { Minecraft, Logger } from "../dist/index.js";

program
  .usage("<jar> [output]")
  .option("-w, --width [width]", "output image width", 1000)
  .option("-t, --height [height]", "output image height", 1000)
  .option("-d, --distance [distance]", "distance between camera and block", 20)
  .option(
    "--type <type>",
    'type of models to render: "all" (default, renders both items and blocks), "items" (2-D pixel-art sprites), "blocks" (3-D block models), "item-blocks" (block models referenced by item definitions), "special" (special block entities like beds, chests, heads)',
    "all",
  )
  .option(
    "-v, --verbose",
    "increases logging level",
    (v, p) => (typeof v != "undefined" ? v : p + 1),
    Logger.categories.info,
  )
  .option("-p, --plane", "debugging plane and axis", 0)
  .option("-A, --no-animation", "disables apng generation")
  .option("-f, --filter <regex>", "regex pattern to filter blocks/items by name")
  .option("-a, --ambient [intensity]", "ambient light intensity (0-1)", (v) => parseFloat(v), 0.25)
  .option("-e, --emissive", "enable emissive for non-shaded elements")
  .option("-S, --no-shade", "disable shading for all elements")
  .option("-D, --debug-models", "save model JSON files for debugging")
  .option("-G, --render-no-gui", "render models even if they have no gui display defined")
  .version(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).version)
  .parse(process.argv);

const options = program.opts();

async function Main() {
  Logger.level = options.verbose;

  const minecraft = Minecraft.open(path.resolve(program.args[0]));

  const folder = path.resolve(program.args[1] || "output");
  const outputFolder = path.join(folder, options.type);
  await mkdirp(outputFolder);

  const rendererOptions = {
    height: parseInt(options.height),
    width: parseInt(options.width),
    distance: parseInt(options.distance),
    plane: options.plane,
    animation: options.animation,
    useEmissive: options.emissive,
    disableShade: !options.shade,
    renderNoGui: options.renderNoGui,
  };

  if (options.type === "all") {
    // Render item sprites first, then 3-D block models.
    const itemsFolder = path.join(folder, "items");
    const blocksFolder = path.join(folder, "blocks");
    await mkdirp(itemsFolder);
    await mkdirp(blocksFolder);
    await renderItemSprites(minecraft, itemsFolder, rendererOptions);
    await renderSpecialItems(minecraft, itemsFolder, rendererOptions);
    await render3DModels(minecraft, blocksFolder, rendererOptions, "blocks");
  } else if (options.type === "items") {
    await renderItemSprites(minecraft, outputFolder, rendererOptions);
    await renderSpecialItems(minecraft, outputFolder, rendererOptions);
  } else if (options.type === "blocks") {
    await render3DModels(minecraft, outputFolder, rendererOptions, "blocks");
  } else if (options.type === "item-blocks") {
    await render3DModels(minecraft, outputFolder, rendererOptions, "item-blocks");
  } else if (options.type === "special") {
    await renderSpecialItems(minecraft, outputFolder, rendererOptions);
  } else {
    console.error(
      `Unknown --type "${options.type}". Valid values: all, blocks, items, item-blocks, special`,
    );
    process.exit(1);
  }

  console.log(`\nRendering completed! Output folder: "${folder}"`);
}

// ---------------------------------------------------------------------------
// 2-D pixel-art sprite rendering (items)
// ---------------------------------------------------------------------------

async function renderItemSprites(minecraft, outputFolder, rendererOptions) {
  console.log("Loading item list…");
  const allModels = await minecraft.getItemList();
  const models = filterByRegex(options.filter, allModels);

  const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)));
  const total = models.length.toString().padStart(padSize, "0");

  console.log(`Rendering ${models.length} item sprite(s) → "${outputFolder}"\n`);

  let i = 0;
  let rendered = 0;
  let skipped = 0;

  for await (const block of minecraft.renderSprites(models, rendererOptions)) {
    const j = (++i).toString().padStart(padSize, "0");

    if (options.debugModels) {
      const modelPath = path.join(outputFolder, block.blockName + ".json");
      await fs.promises.writeFile(modelPath, JSON.stringify(block, null, 2));
    }

    if (!block.buffer) {
      console.log(`[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`);
      skipped++;
      continue;
    }

    const ext =
      block.buffer.length > 8 && block.buffer.slice(0, 4).toString("hex") === "89504e47"
        ? ".png"
        : ".png";
    const filePath = path.join(outputFolder, block.blockName + ext);
    await fs.promises.writeFile(filePath, block.buffer);

    console.log(`[${j} / ${total}] OK    ${block.blockName}`);
    rendered++;
  }

  console.log(`\nSprites: ${rendered} rendered, ${skipped} skipped.`);
}

// ---------------------------------------------------------------------------
// Special Entity Item Rendering
// ---------------------------------------------------------------------------

async function renderSpecialItems(minecraft, outputFolder, rendererOptions) {
  console.log("Loading special items list…");
  const allModels = await minecraft.getSpecialItemList();
  const models = filterByRegex(options.filter, allModels);

  const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)));
  const total = models.length.toString().padStart(padSize, "0");

  // For "special" type, save to a "special" subdirectory to match the structure
  const specialOutputFolder =
    options.type === "special" ? path.join(folder, "special") : outputFolder;
  await mkdirp(specialOutputFolder);

  console.log(`Rendering ${models.length} special item(s) → "${specialOutputFolder}"\n`);

  let i = 0;
  let rendered = 0;
  let skipped = 0;

  for await (const block of minecraft.renderBlockEntities(models, rendererOptions)) {
    const j = (++i).toString().padStart(padSize, "0");

    if (options.debugModels) {
      const modelPath = path.join(specialOutputFolder, block.blockName + ".json");
      await fs.promises.writeFile(modelPath, JSON.stringify(block, null, 2));
    }

    if (!block.buffer) {
      console.log(`[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`);
      skipped++;
      continue;
    }

    const filePath = path.join(specialOutputFolder, block.blockName + ".png");
    await fs.promises.writeFile(filePath, block.buffer);

    console.log(`[${j} / ${total}] OK    ${block.blockName}`);
    rendered++;
  }

  console.log(`\nSpecial items: ${rendered} rendered, ${skipped} skipped.`);
}

// ---------------------------------------------------------------------------
// 3-D block model rendering (blocks / item-blocks)
// ---------------------------------------------------------------------------

async function render3DModels(minecraft, outputFolder, rendererOptions, type) {
  console.log(`Loading ${type} list…`);

  let allModels;
  if (type === "blocks") {
    allModels = await minecraft.getBlockList();
  } else {
    // item-blocks: block models that are referenced from item definitions
    allModels = await minecraft.getItemBlockList();
  }

  const models = filterByRegex(options.filter, allModels);

  const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)));
  const total = models.length.toString().padStart(padSize, "0");

  console.log(`Rendering ${models.length} ${type} model(s) → "${outputFolder}"\n`);

  let i = 0;
  let rendered = 0;
  let skipped = 0;

  for await (const block of minecraft.render(models, rendererOptions)) {
    const j = (++i).toString().padStart(padSize, "0");

    if (options.debugModels) {
      const modelPath = path.join(outputFolder, block.blockName + ".json");
      await fs.promises.writeFile(modelPath, JSON.stringify(block, null, 2));
    }

    if (!block.buffer) {
      console.log(`[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`);
      skipped++;
      continue;
    }

    const filePath = path.join(outputFolder, block.blockName + ".png");
    await fs.promises.writeFile(filePath, block.buffer);

    console.log(`[${j} / ${total}] OK    ${block.blockName}`);
    rendered++;
  }

  console.log(`\n${type}: ${rendered} rendered, ${skipped} skipped.`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function filterByRegex(pattern, array) {
  if (!pattern) return array;
  const regex = new RegExp(pattern);
  return array.filter((block) => regex.test(block.blockName));
}

if (program.args.length) {
  Main().catch((e) => {
    console.error("Rendering failed!", e);
    process.exit(1);
  });
} else {
  program.help();
}
