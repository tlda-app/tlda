import type { TLAssetStore } from 'tldraw'

// Inline base64 asset store (for image uploads via AssetToolbarItem)
export const INLINE_ASSETS: TLAssetStore = {
  upload: async (_asset, file) => {
    const reader = new FileReader()
    const src = await new Promise<string>((resolve) => {
      reader.onload = () => resolve(reader.result as string)
      reader.readAsDataURL(file)
    })
    return { src }
  },
  resolve: asset => asset.props.src,
}
