// The standalone viewer supplies verified local photos at build time.
// Keep canonical material paths intact for validation, exports and model hashes.
declare const __HOME_EMBEDDED_TEXTURES__: Record<string, string> | undefined

const embeddedTextures = typeof __HOME_EMBEDDED_TEXTURES__ === 'undefined' ? undefined : __HOME_EMBEDDED_TEXTURES__

export function textureUrl(path: string): string {
  return embeddedTextures?.[path] ?? path
}
