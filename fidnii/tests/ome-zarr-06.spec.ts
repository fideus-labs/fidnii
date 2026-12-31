// SPDX-FileCopyrightText: Copyright (c) Fideus Labs LLC
// SPDX-License-Identifier: MIT

import { expect, type Page, test } from "@playwright/test"

type Vec3 = [number, number, number]
type Files = Record<string, number[]>

const encode = (value: unknown) => [
  ...new TextEncoder().encode(JSON.stringify(value)),
]

const CHUNK = [4, 16, 16]
const SHAPE = [12, 40, 48]
const SCALE: Vec3 = [6, 0.425, 0.425]
const ORIGIN: Vec3 = [156.6, -173.2, -167.8]

/** An acquisition tilted by more than 40 degrees, its axes left-handed. */
const OBLIQUE = {
  matrix: [
    [0.621790817872339, -0.7045209437135211, -0.34209130877515],
    [0.6172678598432241, 0.7096831968343407, -0.3396028850746898],
    [0.48203378306319333, 5.2017548655124006e-9, 0.8761526219269403],
  ],
  offset: [-120.2, -203.9, -96.3] as Vec3,
}
const STRAIGHT = {
  matrix: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  offset: [0, 0, 0] as Vec3,
}

const affineTransform = ({ matrix, offset }: typeof OBLIQUE) => ({
  type: "sequence",
  transformations: [
    { type: "affine", affine: matrix.map((row) => [...row, 0]) },
    { type: "translation", translation: offset },
  ],
})

/** Scale and translation [z, y, x] of a level, each twice coarser. */
const levelScale = (level: number) => SCALE.map((s) => s * 2 ** level) as Vec3
const levelOrigin = (level: number) =>
  ORIGIN.map((o, i) => o + ((2 ** level - 1) / 2) * SCALE[i]) as Vec3

/** Value of a voxel [z, y, x]: its position in the array of `shape`, from 1. */
const voxelValue = ([z, y, x]: number[], shape: number[]) =>
  1 + x + shape[2] * (y + shape[1] * z)

/**
 * Files of a two-level OME-Zarr 0.6 store of uint16 voxels numbered in order,
 * its axes named like those of a CT volume, with a transformation to an LPS
 * world.
 */
function buildVolume(toWorld?: object): Files {
  const axes = ["z", "y", "x"].map((name) => ({ name, type: "space" }))
  const toward = [
    "inferior-to-superior",
    "anterior-to-posterior",
    "right-to-left",
  ]
  const oriented = axes.map((axis, i) => ({
    ...axis,
    orientation: { type: "anatomical", value: toward[i] },
  }))
  const files: Files = {
    "/zarr.json": encode({
      zarr_format: 3,
      node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          multiscales: [
            {
              name: "volume",
              coordinateSystems: [
                { name: "intrinsic", axes: toWorld ? axes : oriented },
                { name: "world", axes: oriented },
              ],
              datasets: [0, 1].map((level) => ({
                path: String(level),
                coordinateTransformations: [
                  {
                    type: "sequence",
                    input: { path: String(level) },
                    output: { name: "intrinsic" },
                    transformations: [
                      { type: "scale", scale: levelScale(level) },
                      { type: "translation", translation: levelOrigin(level) },
                    ],
                  },
                ],
              })),
              ...(toWorld && {
                coordinateTransformations: [
                  {
                    ...toWorld,
                    input: { name: "intrinsic" },
                    output: { name: "world" },
                  },
                ],
              }),
            },
          ],
        },
      },
    }),
  }
  for (const level of [0, 1]) {
    addArray(files, level, {
      shape: SHAPE.map((n) => n / 2 ** level),
      chunk: CHUNK,
      dtype: "uint16",
      value: voxelValue,
    })
  }
  return files
}

/** Add an uncompressed Zarr v3 array of three axes to the files of a store. */
function addArray(
  files: Files,
  path: number,
  {
    shape,
    chunk,
    dtype,
    value,
  }: {
    shape: number[]
    chunk: number[]
    dtype: "uint8" | "uint16"
    value: (index: number[], shape: number[]) => number
  },
) {
  files[`/${path}/zarr.json`] = encode({
    zarr_format: 3,
    node_type: "array",
    shape,
    data_type: dtype,
    chunk_grid: { name: "regular", configuration: { chunk_shape: chunk } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: 0,
    codecs: [{ name: "bytes", configuration: { endian: "little" } }],
    attributes: {},
  })
  const [cz, cy, cx] = shape.map((n, i) => Math.ceil(n / chunk[i]))
  for (let c = 0; c < cz * cy * cx; c++) {
    const at = [Math.floor(c / cx / cy), Math.floor(c / cx) % cy, c % cx]
    const bytes: number[] = []
    for (let i = 0; i < chunk[0] * chunk[1] * chunk[2]; i++) {
      const index = [
        at[0] * chunk[0] + Math.floor(i / chunk[2] / chunk[1]),
        at[1] * chunk[1] + (Math.floor(i / chunk[2]) % chunk[1]),
        at[2] * chunk[2] + (i % chunk[2]),
      ]
      const v = index.every((n, axis) => n < shape[axis])
        ? value(index, shape)
        : 0
      bytes.push(v & 255)
      if (dtype === "uint16") bytes.push(v >> 8)
    }
    files[`/${path}/c/${at.join("/")}`] = bytes
  }
}

/** NIfTI rows of the affine of a region, from the definition of the store. */
function expectedAffine(
  { matrix, offset }: typeof OBLIQUE,
  level: number,
  start: Vec3 = [0, 0, 0],
  factor = 1,
): number[][] {
  const place = (index: number[]) => {
    const p = index.map(
      (n, i) => (n + start[i]) * levelScale(level)[i] + levelOrigin(level)[i],
    )
    const [z, y, x] = matrix.map(
      (row, i) => row.reduce((sum, m, j) => sum + m * p[j], 0) + offset[i],
    )
    return [-x * factor, -y * factor, z * factor]
  }
  const origin = place([0, 0, 0])
  // NIfTI columns are the steps along x, y and z
  const steps = [place([0, 0, 1]), place([0, 1, 0]), place([1, 0, 0])]
  return [
    ...[0, 1, 2].map((row) => [
      ...steps.map((step) => step[row] - origin[row]),
      origin[row],
    ]),
    [0, 0, 0, 1],
  ]
}

function expectAffine(actual: number[][], expected: number[][]) {
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      expect(actual[row][col]).toBeCloseTo(expected[row][col], 3)
    }
  }
}

/** Open a store in a Niivue instance of its own, `window.test`. */
async function openStore(page: Page, files: Files, sliceType = 4) {
  await page.evaluate(
    async ([files, sliceType]) => {
      const w = window as any
      const store = new Map(
        Object.entries(files).map(([key, bytes]) => [
          key,
          new Uint8Array(bytes),
        ]),
      )
      const canvas = document.createElement("canvas")
      document.body.append(canvas)
      const nv = new w.nv.constructor({ show3Dcrosshair: false })
      await nv.attachToCanvas(canvas, false)
      nv.setSliceType(sliceType)
      const image = await w.fidnii.OMEZarrNVImage.create({
        multiscales: await w.fidnii.fromNgffZarr(store),
        niivue: nv,
        clipPlaneDebounceMs: 1,
      })
      await image.waitForIdle()
      w.test = { nv, image }
    },
    [files, sliceType] as const,
  )
}

test.describe("OME-Zarr 0.6", () => {
  test.beforeEach(async ({ page }) => {
    // The stores of these tests are in memory
    await page.route(/amazonaws\.com/, (route) => route.abort())
    await page.goto("/")
    await page.waitForFunction(() => (window as any).nv?.gl !== undefined)
  })

  for (const [name, world] of [
    ["oblique", OBLIQUE],
    ["straight", STRAIGHT],
  ] as const) {
    test(`${name} store: every level is placed in the world`, async ({
      page,
    }) => {
      await openStore(page, buildVolume(affineTransform(world)))
      for (const level of [1, 0]) {
        const affine = await page.evaluate(async (level) => {
          const { image } = (window as any).test
          await image.loadLevel(level)
          return image.hdr.affine
        }, level)
        expectAffine(affine, expectedAffine(world, level))
      }
    })
  }

  test("oblique store: a sub-region is placed in the world", async ({
    page,
  }) => {
    await openStore(page, buildVolume(affineTransform(OBLIQUE)))
    const { affine, dims } = await page.evaluate(
      async ([y, x]) => {
        const { image } = (window as any).test
        image.setClipPlanes([
          { point: [x, 0, 0], normal: [1, 0, 0] },
          { point: [0, y, 0], normal: [0, 1, 0] },
        ])
        await image.waitForIdle()
        await image.loadLevel(0)
        return { affine: image.hdr.affine, dims: image.hdr.dims }
      },
      // Voxel 20 along y and x: its chunk starts at 16
      [ORIGIN[1] + 20 * SCALE[1], ORIGIN[2] + 20 * SCALE[2]] as const,
    )
    expect(dims.slice(1, 4)).toEqual([48 - 16, 40 - 16, 12])
    expectAffine(affine, expectedAffine(OBLIQUE, 0, [0, 16, 16]))
  })

  // Niivue's SLICE_TYPE, and the array axis closest to the normal of the plane
  for (const [name, sliceType, axis] of [
    ["axial", 0, 0],
    ["coronal", 1, 1],
    ["sagittal", 2, 2],
  ] as const) {
    test(`oblique store: the ${name} slab shows the voxels of its place`, async ({
      page,
    }) => {
      await openStore(page, buildVolume(affineTransform(OBLIQUE)), sliceType)
      const slab = await page.evaluate((sliceType) => {
        const { nv, image } = (window as any).test
        const { nvImage, slabStart, slabEnd, normalizationScale, levelIndex } =
          image.getSlabBufferState(sliceType)
        nv.drawScene()
        const { gl } = nv
        const size = [gl.drawingBufferWidth, gl.drawingBufferHeight] as const
        const pixels = new Uint8Array(4 * size[0] * size[1])
        gl.readPixels(0, 0, ...size, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        const frac = nv.scene.crosshairPos
        return {
          isAlone: nv.volumes.length === 1 && nv.volumes[0] === nvImage,
          affine: nvImage.hdr.affine,
          thickness: slabEnd - slabStart,
          slabStart,
          normalizationScale,
          levelIndex,
          lit: pixels.filter((v, i) => i % 4 === 2 && v > 40).length,
          mm: Array.from(nv.frac2mm(frac, 0, true)) as number[],
          value: nvImage.getValue(...nv.frac2vox(frac)),
        }
      }, sliceType)

      expect(slab.isAlone).toBe(true)
      expect(slab.levelIndex).toBe(0)
      expect(slab.thickness).toBe(CHUNK[axis])
      expect(slab.normalizationScale).toBeCloseTo(1 / 6, 6)
      const start: Vec3 = [0, 0, 0]
      start[axis] = slab.slabStart
      expectAffine(slab.affine, expectedAffine(OBLIQUE, 0, start, 1 / 6))
      expect(slab.lit).toBeGreaterThan(5000)

      // The crosshair is at the center of the volume, in the world
      const center = expectedAffine(OBLIQUE, 0)
        .slice(0, 3)
        .map(([i, j, k, t]) => i * 24 + j * 20 + k * 6 + t)
      for (const i of [0, 1, 2]) {
        expect(slab.mm[i] * 6).toBeCloseTo(center[i], 2)
      }
      const [z, y, x] = [6, 20, 24]
      const around = [0, 1].flatMap((dz) =>
        [0, 1].flatMap((dy) =>
          [0, 1].map((dx) => voxelValue([z - dz, y - dy, x - dx], SHAPE)),
        ),
      )
      expect(around).toContain(slab.value)
    })
  }

  test("oblique store: going from one slab to another keeps the place", async ({
    page,
  }) => {
    await openStore(page, buildVolume(affineTransform(OBLIQUE)), 0)
    const slab = await page.evaluate(async () => {
      const { nv, image } = (window as any).test
      nv.setSliceType(1)
      await image.waitForIdle()
      const { slabStart, slabEnd } = image.getSlabBufferState(1)
      return {
        slabStart,
        slabEnd,
        mm: Array.from(nv.frac2mm(nv.scene.crosshairPos, 0, true)) as number[],
      }
    })
    expect([slab.slabStart, slab.slabEnd]).toEqual([16, 32])
    expectedAffine(OBLIQUE, 0)
      .slice(0, 3)
      .forEach(([i, j, k, t], row) => {
        expect(slab.mm[row] * 6).toBeCloseTo(i * 24 + j * 20 + k * 6 + t, 2)
      })
  })

  for (const [name, toWorld] of [
    ["oblique", affineTransform(OBLIQUE)],
    ["oriented", undefined],
  ] as const) {
    test(`${name} store: a new image replaces one opened in a slice view`, async ({
      page,
    }) => {
      await openStore(page, buildVolume(toWorld), 2)
      const shown = await page.evaluate(async () => {
        const w = window as any
        const { nv, image } = w.test
        const place = (shown: any) => {
          const { slabStart, slabEnd } = shown.getSlabBufferState(2)
          return [slabStart, slabEnd]
        }
        const next = await w.fidnii.OMEZarrNVImage.create({
          multiscales: image.multiscales,
          niivue: nv,
        })
        await next.waitForIdle()
        const isOnlySlab = (sliceType: number) =>
          nv.volumes.length === 1 &&
          nv.volumes[0] === next.getSlabBufferState(sliceType)?.nvImage
        const before = isOnlySlab(2)
        const places = [place(image), place(next)]
        nv.setSliceType(1)
        await next.waitForIdle()
        return { places, replaced: [before, isOnlySlab(1)] }
      })
      expect(shown.replaced).toEqual([true, true])
      // Both open on the chunk at the center of the 48 columns
      expect(shown.places).toEqual([
        [16, 32],
        [16, 32],
      ])
    })
  }

  test("oblique store: no visible voxel is outside of the viewport bounds", async ({
    page,
  }) => {
    await openStore(page, buildVolume(affineTransform(OBLIQUE)))
    const views = await page.evaluate(
      ([shape, a]) => {
        const { nv, image } = (window as any).test
        return [
          [90, 0, 20],
          [110, 10, 20],
          [185, -5, 40],
        ].map(([azimuth, elevation, zoom]) => {
          nv.scene.renderAzimuth = azimuth
          nv.scene.renderElevation = elevation
          nv.scene.volScaleMultiplier = zoom
          image._recomputeViewportBounds()
          const { min, max } = image.getViewportBounds()
          const { width, height } = nv.gl.canvas
          const [mvp] = nv.calculateMvpMatrix(
            null,
            [0, 0, width, height],
            azimuth,
            elevation,
          )
          const visible: number[][] = []
          for (let z = 0; z < shape[0]; z++) {
            for (let y = 0; y < shape[1]; y++) {
              for (let x = 0; x < shape[2]; x++) {
                const mm = [0, 1, 2].map(
                  (r) => a[r][0] * x + a[r][1] * y + a[r][2] * z + a[r][3],
                )
                const clip = [0, 1, 3].map(
                  (r) =>
                    mvp[r] * mm[0] +
                    mvp[4 + r] * mm[1] +
                    mvp[8 + r] * mm[2] +
                    mvp[12 + r],
                )
                if (
                  Math.abs(clip[0]) < clip[2] &&
                  Math.abs(clip[1]) < clip[2]
                ) {
                  visible.push([x, y, z])
                }
              }
            }
          }
          const volume = image.getVolumeBounds()
          const ratio = [0, 1, 2].map(
            (i) => (max[i] - min[i]) / (volume.max[i] - volume.min[i]),
          )
          return { min, max, visible, ratio }
        })
      },
      [SHAPE, expectedAffine(OBLIQUE, 0)] as const,
    )

    const spacing = [...SCALE].reverse()
    const origin = [...ORIGIN].reverse()
    for (const { min, max, visible, ratio } of views) {
      expect(visible.length).toBeGreaterThan(0)
      expect(Math.min(...ratio)).toBeLessThan(0.9)
      const lost = visible.filter((index) =>
        index.some((n, i) => {
          const at = origin[i] + n * spacing[i]
          return at < min[i] - 1e-3 || at > max[i] + 1e-3
        }),
      )
      expect(lost).toEqual([])
    }
  })

  test("a store without a linear transformation keeps its plain affine", async ({
    page,
  }) => {
    const warnings: string[] = []
    page.on("console", (message) => {
      if (message.text().includes("[fidnii]")) warnings.push(message.text())
    })
    for (const [toWorld, count] of [
      [undefined, 0],
      [{ type: "displacements", path: "field" }, 1],
    ] as const) {
      warnings.length = 0
      await openStore(page, buildVolume(toWorld))
      const { affine, plain } = await page.evaluate(async () => {
        const { image } = (window as any).test
        await image.loadLevel(1)
        await image.loadLevel(0)
        const { createAffineFromNgffImage } = (window as any).fidnii
        const m = createAffineFromNgffImage(image.multiscales.images[0])
        return {
          affine: image.hdr.affine,
          plain: [0, 1, 2, 3].map((r) => [m[r], m[4 + r], m[8 + r], m[12 + r]]),
        }
      })
      expect(affine).toEqual(plain)
      expect(warnings).toHaveLength(count)
    }
  })

  test("the closest axes are those NiiVue reorients the texture to", async ({
    page,
  }) => {
    await openStore(page, buildVolume(affineTransform(OBLIQUE)))
    const differences = await page.evaluate(() => {
      const { image } = (window as any).test
      const { getClosestOrientationMapping } = (window as any).fidnii
      const multiply = (a: number[][], b: number[][]) =>
        a.map((row) =>
          [0, 1, 2].map((c) => row.reduce((s, v, k) => s + v * b[k][c], 0)),
        )
      let differences = 0
      for (let i = 0; i < 17 ** 3; i++) {
        const angles = [i % 17, Math.floor(i / 17) % 17, Math.floor(i / 289)]
        // Steps of 22.5 degrees: the ties of 45 degrees are among them
        const [[ca, sa], [cb, sb], [cc, sc]] = angles.map((n) => [
          Math.cos((n * Math.PI) / 8),
          Math.sin((n * Math.PI) / 8),
        ])
        const m = multiply(
          multiply(
            [
              [ca, -sa, 0],
              [sa, ca, 0],
              [0, 0, 1],
            ],
            [
              [cb, 0, sb],
              [0, 1, 0],
              [-sb, 0, cb],
            ],
          ),
          [
            [1, 0, 0],
            [0, cc, -sc],
            [0, sc, cc],
          ],
        )
        const affine = new Float32Array(16)
        m.forEach((row, r) => {
          row.forEach((v, c) => {
            affine[4 * c + r] = v
          })
        })
        image.hdr.affine = [
          ...m.map((row) => [...row.map(Math.fround), 0]),
          [0, 0, 0, 1],
        ]
        image.calculateRAS()
        const mapping = getClosestOrientationMapping(affine)
        const permRAS = [0, 0, 0]
        ;["x", "y", "z"].forEach((axis, n) => {
          const { physicalRow, sign } = mapping[axis]
          permRAS[physicalRow] = sign * (n + 1)
        })
        if (String(permRAS) !== String(image.permRAS)) differences++
      }
      return differences
    })
    expect(differences).toBe(0)
  })

  test("channel-first color image: components are interleaved, y is down", async ({
    page,
  }) => {
    const axes = [
      { name: "c", type: "channel" },
      { name: "y", type: "space" },
      { name: "x", type: "space" },
    ]
    const shape = [3, 5, 7]
    const color = ([c, y, x]: number[]) => 100 * c + 10 * y + x
    const files: Files = {
      "/zarr.json": encode({
        zarr_format: 3,
        node_type: "group",
        attributes: {
          ome: {
            version: "0.6",
            multiscales: [
              {
                name: "photograph",
                coordinateSystems: [
                  { name: "intrinsic", axes },
                  { name: "world", axes },
                ],
                datasets: [
                  {
                    path: "0",
                    coordinateTransformations: [
                      {
                        type: "sequence",
                        input: { path: "0" },
                        output: { name: "intrinsic" },
                        transformations: [
                          { type: "scale", scale: [1, 2, 3] },
                          { type: "translation", translation: [0, 100, 200] },
                        ],
                      },
                    ],
                  },
                ],
                coordinateTransformations: [
                  {
                    type: "identity",
                    input: { name: "intrinsic" },
                    output: { name: "world" },
                  },
                ],
              },
            ],
          },
        },
      }),
    }
    addArray(files, 0, {
      shape,
      chunk: [1, 4, 4],
      dtype: "uint8",
      value: color,
    })
    await openStore(page, files)
    const { data, affine } = await page.evaluate(() => {
      const { image } = (window as any).test
      return {
        data: Array.from(image.img as Uint8Array),
        affine: image.hdr.affine,
      }
    })

    for (let row = 0; row < 5; row++) {
      for (let x = 0; x < 7; x++) {
        // The rows are reversed in memory, and the affine accounts for it
        const y = 4 - row
        const at = 3 * (7 * row + x)
        expect(data.slice(at, at + 3)).toEqual(
          [0, 1, 2].map((c) => color([c, y, x])),
        )
        expect(affine[0][0] * x + affine[0][3]).toBeCloseTo(200 + 3 * x, 4)
        expect(affine[1][1] * row + affine[1][3]).toBeCloseTo(-100 - 2 * y, 4)
      }
    }
  })
})
