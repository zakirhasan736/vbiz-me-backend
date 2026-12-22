import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
type Theme = {
  colors?: unknown
  components?: unknown
  appearance?: unknown
  wallpaper: Record<string, unknown>
}

import { mergeDisplayFieldColors, mergeThemeConfigColors, mergeThemeJsonColors } from '../utils/corporateColors'

const ownerTheme = {
  version: 1,
  colors: { light: { primary: '#0a66c2' }, dark: { primary: '#0a66c2' }, defaultMode: 'dark' },
  components: { button: { primary: { style: 'filled' } }, contentCard: { bg: '#111111' } },
  appearance: { profileTemplate: 'v1', layoutStyle: 'hero', fontFamily: 'poppins', cornerStyle: 'pill' },
  wallpaper: { style: 'gradient', gradientFrom: '#000000', gradientTo: '#0a66c2', imageOverlayColor: '#0a66c2' },
}

test('member theme gets owner colors; template, layout, corners and font stay personal', () => {
  const member = {
    version: 1,
    colors: { light: { primary: '#ff0000' } },
    components: { button: { primary: { style: 'ghost' } } },
    appearance: { profileTemplate: 'v3', layoutStyle: 'classic', fontFamily: 'inter', cornerStyle: 'square' },
    wallpaper: { style: 'fill', fillColor: '#ff0000' },
  }
  const next = mergeThemeConfigColors(member, ownerTheme) as unknown as Theme
  assert.deepEqual(next.colors, ownerTheme.colors)
  assert.deepEqual(next.components, ownerTheme.components)
  assert.deepEqual(next.appearance, member.appearance)
  assert.equal(next.wallpaper.style, 'gradient')
  assert.equal(next.wallpaper.gradientTo, '#0a66c2')
  assert.equal(next.wallpaper.fillColor, undefined)
})

test("a member's own background image/video stays; only its overlay color follows the owner", () => {
  const member = { wallpaper: { style: 'image', imageOverlayColor: '#ff0000' } }
  const next = mergeThemeConfigColors(member, ownerTheme) as unknown as Theme
  assert.equal(next.wallpaper.style, 'image')
  assert.equal(next.wallpaper.imageOverlayColor, '#0a66c2')
})

test('theme_json: brand colors and dark/light default from the owner, font stays the member’s', () => {
  const next = JSON.parse(
    mergeThemeJsonColors(
      JSON.stringify({ primaryColor: '#ff0000', fontFamily: 'inter', darkMode: false }),
      JSON.stringify({ primaryColor: '#0a66c2', accentColor: '#ffcc00', darkMode: true, fontFamily: 'poppins' })
    )!
  )
  assert.deepEqual(next, { primaryColor: '#0a66c2', accentColor: '#ffcc00', darkMode: true, fontFamily: 'inter' })
})

test('field colors come from the owner; values, media and visibility stay the member’s', () => {
  const member = {
    globalEnabled: true,
    fields: {
      'My Info Call Btn': { visible: false, light: { backgroundColor: '#ff0000' } },
      'Profile Image/Video': { visible: true, customValue: 'https://cdn/member.jpg', mediaFrame: { zoom: 1.2 } },
      'Notes Popup Title': { visible: true, dark: { textColor: '#ff0000' } },
    },
  }
  const owner = {
    globalEnabled: true,
    fields: {
      'My Info Call Btn': {
        visible: true,
        light: { backgroundColor: '#0a66c2' },
        dark: { backgroundColor: '#003366' },
      },
      'Profile Image/Video': { visible: true, customValue: 'https://cdn/owner.jpg', iconColor: '#0a66c2' },
      'MyInfo Popup Colors': { visible: true, light: { backgroundColor: '#ffffff' } },
    },
  }
  const next = JSON.parse(mergeDisplayFieldColors(JSON.stringify(member), JSON.stringify(owner))!)
  assert.deepEqual(next.fields['My Info Call Btn'], {
    visible: false,
    light: { backgroundColor: '#0a66c2' },
    dark: { backgroundColor: '#003366' },
  })
  assert.equal(next.fields['Profile Image/Video'].customValue, 'https://cdn/member.jpg')
  assert.deepEqual(next.fields['Profile Image/Video'].mediaFrame, { zoom: 1.2 })
  assert.equal(next.fields['Profile Image/Video'].iconColor, '#0a66c2')
  // Owner left it default → member's own color override goes too.
  assert.equal(next.fields['Notes Popup Title'].dark, undefined)
  assert.deepEqual(next.fields['MyInfo Popup Colors'], { visible: true, light: { backgroundColor: '#ffffff' } })
})

test('wiring: member edits are replaced by owner colors; owner saves flow to members; startup sync', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const profile = readFileSync(join(here, '../services/profile.service.ts'), 'utf8')
  const update = profile.slice(profile.indexOf('const update = async ('))
  assert.match(update, /const memberColorsLocked = await lockMemberColorEdits\(profileId, data\)/)
  assert.match(
    update,
    /if \(!memberColorsLocked && updateTouchesCorporateColors\(data\)\) \{\s*await syncCorporateColorsFromOwner\(profileId\)/
  )
  const service = readFileSync(join(here, '../services/corporateColors.service.ts'), 'utf8')
  // The lock has no staff exception: admins can't change a member card's colors either.
  const lock = service.slice(
    service.indexOf('export async function lockMemberColorEdits'),
    service.indexOf('export function updateTouchesCorporateColors')
  )
  assert.doesNotMatch(lock, /staff|isAdminRole|role/)
  assert.match(readFileSync(join(here, '../server.ts'), 'utf8'), /syncAllCorporateColors\(\)/)
})
