#!/usr/bin/env node

import path from 'path'
import fs from 'fs'
import mkdirp from 'mkdirp'
import { program } from 'commander'
import { Minecraft, Logger } from '../dist/index.js'

program
    .usage('<jar> [output]')
    .option('-w, --width [width]', 'output image width', 1000)
    .option('-t, --height [height]', 'output image height', 1000)
    .option(
        '-d, --distance [distance]',
        'distance between camera and block',
        20
    )
    .option(
        '--type <type>',
        'type of models to render: "all" (default, renders both items and blocks), "items" (2-D pixel-art sprites), "blocks" (3-D block models), "blockentity" (blockentity block entities like beds, chests, heads)',
        'all'
    )
    .option(
        '-v, --verbose',
        'increases logging level',
        (v, p) => (typeof v != 'undefined' ? v : p + 1),
        Logger.categories.info
    )
    .option('-p, --plane', 'debugging plane and axis', 0)
    .option('-A, --no-animation', 'disables apng generation')
    .option(
        '-f, --filter <regex>',
        'regex pattern to filter blocks/items by name'
    )
    .option(
        '-a, --ambient [intensity]',
        'ambient light intensity (0-1)',
        (v) => parseFloat(v),
        0.25
    )
    .option('-e, --emissive', 'enable emissive for non-shaded elements')
    .option('-S, --no-shade', 'disable shading for all elements')
    .option('-D, --debug-models', 'save model JSON files for debugging')
    .option(
        '-G, --render-no-gui',
        'render models even if they have no gui display defined'
    )
    .option('--no-shadow', 'use no shading when rendering items')
    .option('-j, --json', 'output blocks.json and items.json manifest files')
    .version(
        JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)))
            .version
    )
    .parse(process.argv)

const options = program.opts()

async function Main() {
    Logger.level = options.verbose

    const minecraft = Minecraft.open(path.resolve(program.args[0]))

    const folder = path.resolve(program.args[1] || 'output')

    const rendererOptions = {
        height: parseInt(options.height),
        width: parseInt(options.width),
        distance: parseInt(options.distance),
        plane: options.plane,
        animation: options.animation,
        useEmissive: options.emissive,
        disableShade: !options.shade,
        renderNoGui: options.renderNoGui,
        noShadow: options.shadow === false,
    }

    const itemsFolder = path.join(folder, 'items')
    const blocksFolder = path.join(folder, 'blocks')
    await mkdirp(itemsFolder)
    await mkdirp(blocksFolder)
    if (options.type === 'all') {
        await renderItemSprites(minecraft, itemsFolder, rendererOptions)
        await renderBlockModels(minecraft, blocksFolder, rendererOptions)
        await renderBlockEntities(
            minecraft,
            itemsFolder,
            blocksFolder,
            rendererOptions
        )
    } else if (options.type === 'items') {
        await renderItemSprites(minecraft, itemsFolder, rendererOptions)
    } else if (options.type === 'blocks') {
        await renderBlockModels(minecraft, blocksFolder, rendererOptions)
    } else if (options.type === 'blockentity') {
        await renderBlockEntities(
            minecraft,
            itemsFolder,
            blocksFolder,
            rendererOptions
        )
    } else {
        console.error(
            `Unknown --type "${options.type}". Valid values: all, blocks, items, blockentity`
        )
        process.exit(1)
    }

    console.log(`\nRendering completed! Output folder: "${folder}"`)

    if (options.json) {
        await generateJsonManifests(minecraft, folder)
    }
}

// ---------------------------------------------------------------------------
// JSON Manifest Generation
// ---------------------------------------------------------------------------

async function generateJsonManifests(minecraft, folder) {
    console.log('\nGenerating JSON manifests...')

    const [blockModels, itemBlockModels, blockentityModels, spriteModels] =
        await Promise.all([
            minecraft.getBlockList(),
            minecraft.getItemBlockModelList(),
            minecraft.getBlockEntityItemList(),
            minecraft.getItemSpriteList(),
        ])

    const allBlocks = new Set()
    blockModels.forEach((m) => allBlocks.add(m.blockName))
    itemBlockModels.forEach((m) => allBlocks.add(m.blockName))
    blockentityModels.forEach((m) => allBlocks.add(m.blockName))

    const blockNames = Array.from(allBlocks).sort()
    const itemNames = spriteModels.map((m) => m.blockName).sort()

    await fs.promises.writeFile(
        path.join(folder, 'blocks.json'),
        JSON.stringify(blockNames)
    )
    console.log(`blocks.json: ${blockNames.length} entries`)

    await fs.promises.writeFile(
        path.join(folder, 'items.json'),
        JSON.stringify(itemNames)
    )
    console.log(`items.json: ${itemNames.length} entries`)
}

// ---------------------------------------------------------------------------
// 2-D pixel-art sprite rendering (items)
// ---------------------------------------------------------------------------

async function renderItemSprites(minecraft, outputFolder, rendererOptions) {
    console.log('Loading item list...')
    const allModels = await minecraft.getItemSpriteList()
    const models = filterByRegex(options.filter, allModels)

    const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)))
    const total = models.length.toString().padStart(padSize, '0')

    console.log(
        `Rendering ${models.length} item sprite(s) → "${outputFolder}"\n`
    )

    let i = 0
    let rendered = 0
    let skipped = 0

    for await (const block of minecraft.renderSprites(
        models,
        rendererOptions
    )) {
        const j = (++i).toString().padStart(padSize, '0')

        if (options.debugModels) {
            const modelPath = path.join(outputFolder, block.blockName + '.json')
            await fs.promises.writeFile(
                modelPath,
                JSON.stringify(block, null, 2)
            )
        }

        if (!block.buffer) {
            console.log(
                `[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`
            )
            skipped++
            continue
        }

        const ext =
            block.buffer.length > 8 &&
            block.buffer.slice(0, 4).toString('hex') === '89504e47'
                ? '.png'
                : '.png'
        const filePath = path.join(outputFolder, block.blockName + ext)
        await fs.promises.writeFile(filePath, block.buffer)

        console.log(`[${j} / ${total}] OK    ${block.blockName}`)
        rendered++
    }

    console.log(`\nSprites: ${rendered} rendered, ${skipped} skipped.`)
}

// ---------------------------------------------------------------------------
// BlockEntity Entity Item Rendering
// ---------------------------------------------------------------------------

async function renderBlockEntities(
    minecraft,
    itemsFolder,
    blocksFolder,
    rendererOptions
) {
    console.log('Loading blockentity items list…')
    const allModels = await minecraft.getBlockEntityItemList()
    const models = filterByRegex(options.filter, allModels)

    const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)))
    const total = models.length.toString().padStart(padSize, '0')

    console.log(
        `Rendering ${models.length} blockentity item(s) → "${blocksFolder}" and "${itemsFolder}"\n`
    )

    let i = 0
    let rendered = 0
    let skipped = 0

    for await (const block of minecraft.renderBlockEntities(
        models,
        rendererOptions
    )) {
        const j = (++i).toString().padStart(padSize, '0')

        const isItem = block.blockentityType === 'minecraft:shield'
        const targetFolder = isItem ? itemsFolder : blocksFolder

        if (options.debugModels) {
            const modelPath = path.join(targetFolder, block.blockName + '.json')
            await fs.promises.writeFile(
                modelPath,
                JSON.stringify(block, null, 2)
            )
        }

        if (!block.buffer) {
            console.log(
                `[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`
            )
            skipped++
            continue
        }

        const filePath = path.join(targetFolder, block.blockName + '.png')
        await fs.promises.writeFile(filePath, block.buffer)

        console.log(`[${j} / ${total}] OK    ${block.blockName}`)
        rendered++
    }

    console.log(
        `\nBlockEntity items: ${rendered} rendered, ${skipped} skipped.`
    )
}

// ---------------------------------------------------------------------------
// 3-D block model rendering
// ---------------------------------------------------------------------------

async function renderBlockModels(minecraft, outputFolder, rendererOptions) {
    console.log('Loading blocks list…')

    // Get both explicit block references and items that resolve to 3D block models
    const blockModels = await minecraft.getBlockList()
    const itemBlockModels = await minecraft.getItemBlockModelList()

    // Combine and deduplicate by blockName
    const allModels = [...blockModels]
    const existingNames = new Set(allModels.map((m) => m.blockName))
    for (const model of itemBlockModels) {
        if (!existingNames.has(model.blockName)) {
            allModels.push(model)
            existingNames.add(model.blockName)
        }
    }

    const models = filterByRegex(options.filter, allModels)

    const padSize = Math.max(1, Math.ceil(Math.log10(models.length + 1)))
    const total = models.length.toString().padStart(padSize, '0')

    console.log(
        `Rendering ${models.length} block model(s) → "${outputFolder}"\n`
    )

    let i = 0
    let rendered = 0
    let skipped = 0

    for await (const block of minecraft.render(models, rendererOptions)) {
        const j = (++i).toString().padStart(padSize, '0')

        if (options.debugModels) {
            const modelPath = path.join(outputFolder, block.blockName + '.json')
            await fs.promises.writeFile(
                modelPath,
                JSON.stringify(block, null, 2)
            )
        }

        if (!block.buffer) {
            console.log(
                `[${j} / ${total}] SKIP  ${block.blockName}  (${block.skip})`
            )
            skipped++
            continue
        }

        const filePath = path.join(outputFolder, block.blockName + '.png')
        await fs.promises.writeFile(filePath, block.buffer)

        console.log(`[${j} / ${total}] OK    ${block.blockName}`)
        rendered++
    }

    console.log(`\nBlocks: ${rendered} rendered, ${skipped} skipped.`)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function filterByRegex(pattern, array) {
    if (!pattern) return array
    const regex = new RegExp(pattern)
    return array.filter((block) => regex.test(block.blockName))
}

if (program.args.length) {
    Main().catch((e) => {
        console.error('Rendering failed!', e)
        process.exit(1)
    })
} else {
    program.help()
}
