// 2026-12-08 (build 9): shrink photos on the phone before they go anywhere.
//
// A phone camera photo is 12+ megapixels and 3-6 MB. On a jobsite's one bar of
// signal that is the difference between a report that sends and one that
// times out, and every one of them was stored at full size. 1920 px on the
// long edge still reads a nameplate, a panel schedule or a receipt.
//
// Done at PICK time, through the two wrappers below, so the online upload and
// the offline queue (lib/syncQueue) both get the small file.
//
// expo-image-manipulator is a NATIVE module, new in build 9 (runtime 1.4.0).
// It is required lazily and every failure falls back to the original photo, so
// even a bundle that somehow reached an older binary would only skip the
// shrinking — never crash or lose the photo.

import * as ImagePicker from 'expo-image-picker'

const MAX_EDGE = 1920
const QUALITY = 0.7

type Asset = ImagePicker.ImagePickerAsset

async function shrinkAsset(asset: Asset): Promise<Asset> {
  // Only photos. A video, or anything the picker could not size, goes as is.
  if (asset.type && asset.type !== 'image') return asset
  const w = asset.width || 0
  const h = asset.height || 0
  try {
    const mod = require('expo-image-manipulator') as typeof import('expo-image-manipulator')
    const ctx = mod.ImageManipulator.manipulate(asset.uri)
    const tooBig = Math.max(w, h) > MAX_EDGE
    if (tooBig) ctx.resize(w >= h ? { width: MAX_EDGE } : { height: MAX_EDGE })
    const img = await ctx.renderAsync()
    const out = await img.saveAsync({ compress: QUALITY, format: mod.SaveFormat.JPEG })
    const base = (asset.fileName || `photo-${Date.now()}`).replace(/\.[^.]+$/, '')
    return {
      ...asset,
      uri: out.uri,
      width: out.width,
      height: out.height,
      mimeType: 'image/jpeg',
      fileName: `${base}.jpg`,
      fileSize: undefined,
    }
  } catch {
    return asset
  }
}

async function shrinkResult(result: ImagePicker.ImagePickerResult): Promise<ImagePicker.ImagePickerResult> {
  if (result.canceled || !result.assets?.length) return result
  const assets = []
  for (const a of result.assets) assets.push(await shrinkAsset(a))
  return { ...result, assets }
}

/** ImagePicker.launchCameraAsync, with the photo shrunk. */
export async function launchCameraShrunk(options?: ImagePicker.ImagePickerOptions): Promise<ImagePicker.ImagePickerResult> {
  return shrinkResult(await ImagePicker.launchCameraAsync(options))
}

/** ImagePicker.launchImageLibraryAsync, with every picked photo shrunk. */
export async function launchLibraryShrunk(options?: ImagePicker.ImagePickerOptions): Promise<ImagePicker.ImagePickerResult> {
  return shrinkResult(await ImagePicker.launchImageLibraryAsync(options))
}
