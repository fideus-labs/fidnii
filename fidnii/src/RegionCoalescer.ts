// SPDX-FileCopyrightText: Copyright (c) Fideus Labs LLC
// SPDX-License-Identifier: MIT

import type { NgffImage } from "@fideus-labs/ngff-zarr"
import { zarrGet } from "@fideus-labs/ngff-zarr/browser"
import * as zarr from "zarrita"

import type {
  ChunkCache,
  PixelRegion,
  RegionFetchResult,
  TypedArray,
} from "./types.js"

/**
 * Represents a pending request that may have multiple consumers waiting for the result.
 */
interface PendingRequest {
  /** The promise that resolves when the request completes */
  promise: Promise<RegionFetchResult>
  /** Function to resolve the promise with the result */
  resolve: (data: RegionFetchResult) => void
  /** Function to reject the promise with an error */
  reject: (error: Error) => void
  /** Set of requester IDs waiting for this result */
  requesters: Set<string>
}

/**
 * Map from [z, y, x] PixelRegion indices to the zarr dim name.
 * Index 0 → "z", index 1 → "y", index 2 → "x".
 */
const SPATIAL_DIM_MAP: Record<string, 0 | 1 | 2> = {
  z: 0,
  y: 1,
  x: 2,
}

/**
 * Build a zarr selection array that respects the actual dimension order
 * of the zarr array.
 *
 * The `PixelRegion` is always in `[z, y, x]` order. This function maps
 * each zarr dimension to the correct slice:
 * - `"z"`, `"y"`, `"x"` → sliced by the corresponding PixelRegion axis
 * - `"c"` (channel) → `null` (select all components)
 * - `"t"` (time) → `timeIndex` (selects a single time point)
 *
 * @param dims - Dimension names from NgffImage (e.g. `["y", "x", "c"]`)
 * @param region - The pixel region in `[z, y, x]` order
 * @param timeIndex - Time point index to select (default: 0)
 * @returns Selection array matching the zarr dim order
 */
export function buildSelection(
  dims: string[],
  region: PixelRegion,
  timeIndex: number = 0,
): (zarr.Slice | number | null)[] {
  return dims.map((dim) => {
    const spatialIdx = SPATIAL_DIM_MAP[dim]
    if (spatialIdx !== undefined) {
      return zarr.slice(region.start[spatialIdx], region.end[spatialIdx])
    }
    if (dim === "c") return null // select all channels
    if (dim === "t") return timeIndex // select specified time point
    // Unknown dimension — select all to avoid data loss
    return null
  })
}

/**
 * Move the channel axis of a fetched region last.
 *
 * OME-Zarr orders channels before space, one plane after another, while
 * NiiVue reads the components of a color voxel side by side.
 */
function interleaveChannels(
  { data, shape, stride }: RegionFetchResult,
  channelAxis: number,
): RegionFetchResult {
  if (channelAxis === -1 || channelAxis === shape.length - 1) {
    return { data, shape, stride }
  }
  const components = shape[channelAxis]
  const planeSize = shape.slice(channelAxis + 1).reduce((a, b) => a * b, 1)
  const interleaved = data.slice() as TypedArray
  for (let start = 0; start < data.length; start += components * planeSize) {
    for (let c = 0; c < components; c++) {
      const plane = start + c * planeSize
      for (let i = 0; i < planeSize; i++) {
        interleaved[start + i * components + c] = data[plane + i]
      }
    }
  }
  const newShape = [...shape.filter((_, i) => i !== channelAxis), components]
  const newStride = newShape.map((_, i) =>
    newShape.slice(i + 1).reduce((a, b) => a * b, 1),
  )
  return { data: interleaved, shape: newShape, stride: newStride }
}

/**
 * RegionCoalescer handles fetching sub-regions from OME-Zarr images with:
 *
 * 1. Request deduplication - Multiple async triggers (zoom, crop changes, etc.)
 *    requesting the same region receive the same promise
 * 2. Parallel fetching - Uses fizarrita's worker-pool-accelerated zarrGet
 *    for concurrent, worker-offloaded chunk fetches
 * 3. Requester tracking - Tracks who is waiting for each request
 * 4. Chunk caching - Optional decoded-chunk cache to avoid redundant
 *    decompression on repeated or overlapping reads
 *
 * This design supports future scenarios where multiple UI events may trigger
 * overlapping region requests simultaneously.
 */
export class RegionCoalescer {
  private readonly pending: Map<string, PendingRequest> = new Map()

  /** Optional decoded-chunk cache forwarded to fizarrita's getWorker. */
  private readonly _cache: ChunkCache | undefined

  /**
   * @param cache - Optional decoded-chunk cache. When provided, `zarrGet`
   *   caches decoded chunks to avoid redundant decompression on repeated
   *   or overlapping reads.
   */
  constructor(cache?: ChunkCache) {
    this._cache = cache
  }

  /**
   * Generate a unique key for a request based on image path, level index,
   * region, and time index.
   */
  private makeKey(
    imagePath: string,
    levelIndex: number,
    region: PixelRegion,
    timeIndex: number,
  ): string {
    const start = region.start.join(",")
    const end = region.end.join(",")
    return `${imagePath}:${levelIndex}:${start}:${end}:t${timeIndex}`
  }

  /**
   * Request a region, coalescing with any in-flight request for the same data.
   *
   * @param ngffImage - The NgffImage to fetch from
   * @param levelIndex - The resolution level index
   * @param region - The pixel region to fetch
   * @param requesterId - ID of the requester (e.g., 'zoom', 'crop-change', 'progressive-load')
   * @param timeIndex - Time point index to fetch (default: 0)
   * @param signal - Optional AbortSignal to cancel the fetch
   * @returns The fetched region data
   */
  async fetchRegion(
    ngffImage: NgffImage,
    levelIndex: number,
    region: PixelRegion,
    requesterId: string = "default",
    timeIndex: number = 0,
    signal?: AbortSignal,
  ): Promise<RegionFetchResult> {
    const key = this.makeKey(ngffImage.data.path, levelIndex, region, timeIndex)

    // Check if there's already a pending request for this data
    const existing = this.pending.get(key)
    if (existing) {
      // Add this requester to the waiters and return the existing promise
      existing.requesters.add(requesterId)
      return existing.promise
    }

    // Create a new pending request
    let resolvePromise!: (data: RegionFetchResult) => void
    let rejectPromise!: (error: Error) => void

    const promise = new Promise<RegionFetchResult>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })

    const pendingRequest: PendingRequest = {
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      requesters: new Set([requesterId]),
    }

    this.pending.set(key, pendingRequest)

    // Fetch using fizarrita's worker-accelerated zarrGet
    try {
      // Build a dim-aware selection that maps the [z, y, x] PixelRegion
      // to the actual zarr dimension order. Non-spatial dims are handled:
      //   "c" (channel) → null (fetch all components)
      //   "t" (time)    → timeIndex (selects single time point)
      const selection = buildSelection(ngffImage.dims, region, timeIndex)
      // Pass the chunk cache to fizarrita's getWorker via zarrGet.
      // The `cache` option is available in @fideus-labs/fizarrita >=1.2.0.
      // When an AbortSignal is provided, forward it through `opts` so
      // that the underlying FetchStore passes it as `RequestInit.signal`,
      // allowing in-flight HTTP requests to be cancelled.
      const zarrOpts: Record<string, unknown> = {}
      if (this._cache) zarrOpts.cache = this._cache
      if (signal) zarrOpts.opts = { signal }
      const result = await zarrGet(
        ngffImage.data,
        selection,
        Object.keys(zarrOpts).length > 0 ? zarrOpts : undefined,
      )

      const fetchResult = interleaveChannels(
        {
          data: result.data as TypedArray,
          shape: result.shape,
          stride: result.stride,
        },
        // The time axis is dropped by the selection of a single point
        ngffImage.dims.filter((dim) => dim !== "t").indexOf("c"),
      )

      pendingRequest.resolve(fetchResult)
      return fetchResult
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      pendingRequest.reject(err)
      throw err
    } finally {
      this.pending.delete(key)
    }
  }

  /**
   * Fetch multiple regions in parallel, with deduplication.
   * Useful for fetching multiple chunks for a single view update.
   *
   * @param ngffImage - The NgffImage to fetch from
   * @param levelIndex - The resolution level index
   * @param regions - Array of pixel regions to fetch
   * @param requesterId - ID of the requester
   * @param timeIndex - Time point index to fetch (default: 0)
   * @returns Array of fetched region data
   */
  async fetchRegions(
    ngffImage: NgffImage,
    levelIndex: number,
    regions: PixelRegion[],
    requesterId: string = "default",
    timeIndex: number = 0,
  ): Promise<RegionFetchResult[]> {
    return Promise.all(
      regions.map((region) =>
        this.fetchRegion(ngffImage, levelIndex, region, requesterId, timeIndex),
      ),
    )
  }

  /**
   * Check if there's a pending request for the given parameters.
   */
  hasPending(
    ngffImage: NgffImage,
    levelIndex: number,
    region: PixelRegion,
    timeIndex: number = 0,
  ): boolean {
    const key = this.makeKey(ngffImage.data.path, levelIndex, region, timeIndex)
    return this.pending.has(key)
  }

  /**
   * Get the set of requesters waiting for a pending request.
   * Returns undefined if no pending request exists.
   */
  getPendingRequesters(
    ngffImage: NgffImage,
    levelIndex: number,
    region: PixelRegion,
    timeIndex: number = 0,
  ): Set<string> | undefined {
    const key = this.makeKey(ngffImage.data.path, levelIndex, region, timeIndex)
    return this.pending.get(key)?.requesters
  }

  /**
   * Wait for all pending fetches to complete.
   */
  async onIdle(): Promise<void> {
    // Wait for all in-flight requests to settle
    const promises = Array.from(this.pending.values()).map((p) =>
      p.promise.catch(() => {}),
    )
    await Promise.all(promises)
  }

  /**
   * Get the number of pending requests (unique region requests).
   */
  get pendingCount(): number {
    return this.pending.size
  }

  /**
   * Clear all pending requests.
   * Note: Does not resolve or reject pending promises.
   */
  clear(): void {
    this.pending.clear()
  }
}
