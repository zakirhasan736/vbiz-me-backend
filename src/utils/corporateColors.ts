/**
 * Corporate colors: the corporate owner card is the only place colors are set. Every linked team
 * member card gets the owner's colors, and a member card can't change them (not even by an admin).
 *
 * Shared (owner → members): theme colors (light/dark page colors, component colors and styles:
 * buttons, social icons, banners, content/review/FAQ cards, top nav, About screen), wallpaper
 * colors, theme_json brand colors and dark/light default, and the color channels of every Card
 * Settings field (My Info buttons, links, icons, Home fields, My Info and Notes popups).
 *
 * Personal (each card keeps its own): template, layout, corner style, font, wallpaper image/video,
 * and every field's content (values, media, visibility, crops).
 */

export const THEME_JSON_SETTING_KEY = 'theme_json'
export const DISPLAY_SETTINGS_SETTING_KEY = 'display_settings_json'
export const CORPORATE_COLOR_SETTING_KEYS = [THEME_JSON_SETTING_KEY, DISPLAY_SETTINGS_SETTING_KEY] as const

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
}

function parseJson(raw: string | null | undefined): Json | null {
  if (!raw?.trim()) return null
  try {
    return record(JSON.parse(raw))
  } catch {
    return null
  }
}

/** Wallpaper keys that are colors (copied); style/media stay the member's own when they use media. */
const WALLPAPER_COLOR_KEYS = [
  'fillColor',
  'gradientMode',
  'gradientFrom',
  'gradientTo',
  'premadeId',
  'patternId',
  'imageOverlayEnabled',
  'imageOverlayPrefsVersion',
  'imageOverlaySource',
  'imageOverlayColor',
  'imageOverlayOpacity',
] as const
const MEDIA_WALLPAPER_STYLES = new Set(['image', 'video'])

function mergeWallpaper(target: Json | null, source: Json | null): Json | undefined {
  if (!source) return target ?? undefined
  const next: Json = { ...(target ?? {}) }
  for (const key of WALLPAPER_COLOR_KEYS) {
    if (key in source) next[key] = source[key]
    else delete next[key]
  }
  const targetStyle = typeof target?.style === 'string' ? target.style : ''
  const sourceStyle = typeof source.style === 'string' ? source.style : ''
  // A member's own background image/video stays; otherwise follow the owner's wallpaper style.
  if (!MEDIA_WALLPAPER_STYLES.has(targetStyle) && sourceStyle && !MEDIA_WALLPAPER_STYLES.has(sourceStyle)) {
    next.style = sourceStyle
  }
  if (!next.style && targetStyle) next.style = targetStyle
  return next
}

/** Member themeConfig with the owner's colors; template, layout, corners and font stay the member's. */
export function mergeThemeConfigColors(target: unknown, source: unknown): Json | null {
  const owner = record(source)
  if (!owner) return record(target)
  const member = record(target) ?? {}
  const next: Json = { ...member }
  if ('colors' in owner) next.colors = owner.colors
  if ('components' in owner) next.components = owner.components
  if (owner.version !== undefined && next.version === undefined) next.version = owner.version
  const wallpaper = mergeWallpaper(record(member.wallpaper), record(owner.wallpaper))
  if (wallpaper) next.wallpaper = wallpaper
  if (!('appearance' in next) && 'appearance' in owner) next.appearance = owner.appearance
  return next
}

const THEME_JSON_COLOR_KEYS = ['primaryColor', 'secondaryColor', 'accentColor', 'darkMode'] as const

/** theme_json: brand colors and light/dark default from the owner; the member keeps their font. */
export function mergeThemeJsonColors(targetRaw: string | null | undefined, sourceRaw: string | null | undefined) {
  const owner = parseJson(sourceRaw)
  if (!owner) return targetRaw ?? null
  const next: Json = { ...(parseJson(targetRaw) ?? {}) }
  for (const key of THEME_JSON_COLOR_KEYS) {
    if (key in owner) next[key] = owner[key]
    else delete next[key]
  }
  return JSON.stringify(next)
}

const FIELD_COLOR_KEYS = ['textColor', 'backgroundColor', 'iconColor', 'light', 'dark'] as const

/** display_settings_json: every field's colors from the owner; content, media and visibility stay. */
export function mergeDisplayFieldColors(targetRaw: string | null | undefined, sourceRaw: string | null | undefined) {
  const owner = parseJson(sourceRaw)
  if (!owner) return targetRaw ?? null
  const member = parseJson(targetRaw) ?? { globalEnabled: true, fields: {} }
  const ownerFields = record(owner.fields) ?? {}
  const memberFields: Json = { ...(record(member.fields) ?? {}) }
  const keys = new Set([...Object.keys(ownerFields), ...Object.keys(memberFields)])
  for (const key of keys) {
    const source = record(ownerFields[key])
    const current = record(memberFields[key])
    const field: Json = current ? { ...current } : { visible: true }
    let hasColor = false
    for (const channel of FIELD_COLOR_KEYS) {
      if (source && source[channel] !== undefined) {
        field[channel] = source[channel]
        hasColor = true
      } else {
        delete field[channel]
      }
    }
    // Don't invent empty fields on the member; keep the ones it has.
    if (current || hasColor) memberFields[key] = field
  }
  return JSON.stringify({ ...member, fields: memberFields })
}

/** True when two serialized settings differ (ignores null vs missing). */
export function settingChanged(before: string | null | undefined, after: string | null | undefined): boolean {
  return (before ?? null) !== (after ?? null)
}
