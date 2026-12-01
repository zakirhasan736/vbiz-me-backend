import config from '../configs/config'
import logger from '../utils/logger'

/** Current Gemini Live model. Google's recommended replacement for the retired 3.1 preview. */
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-3.8-live'

/**
 * Live models Google has shut down. A server env still naming one of these must not take the
 * assistant offline: fall back to the default instead. (gemini-3.1-flash-live-preview was
 * retired on 2026-11-17, which stopped every vCard and landing-page voice session.)
 */
export const RETIRED_GEMINI_LIVE_MODELS = new Set([
  'gemini-3.1-flash-live-preview',
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
])

export function resolveGeminiLiveModel(configured: string | undefined = config.GEMINI.LIVE_MODEL): string {
  const model = (configured || '').trim()
  if (!model) return DEFAULT_GEMINI_LIVE_MODEL
  if (RETIRED_GEMINI_LIVE_MODELS.has(model)) {
    logger.warn('GEMINI_LIVE_MODEL names a retired model; using the current one', {
      configured: model,
      using: DEFAULT_GEMINI_LIVE_MODEL,
    })
    return DEFAULT_GEMINI_LIVE_MODEL
  }
  return model
}
