import { GoogleGenAI, Modality } from '@google/genai'
import config from '../configs/config'
import AppError from '../error/AppError'
import logger from '../utils/logger'
import { assertProfileId, assertPublicAssistantGate, publicLiveTokenShape } from './assistantPolicy'
import { resolveGeminiLiveModel } from './geminiLiveModel'
import { getPublicAssistantState } from './profileAssistant.service'

export const GEMINI_LIVE_API_VERSION = 'v1beta'

type TokenSource = { name?: string }

async function mintGeminiLiveToken() {
  const apiKey = config.GEMINI.API_KEY
  if (!apiKey) {
    throw new AppError(503, 'Public AI assistant is temporarily unavailable because Gemini is not configured.')
  }
  const model = resolveGeminiLiveModel()

  const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString()
  const newSessionExpiresAt = new Date(Date.now() + 60_000).toISOString()
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: GEMINI_LIVE_API_VERSION },
  })
  let token: TokenSource
  try {
    token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: expiresAt,
        newSessionExpireTime: newSessionExpiresAt,
        liveConnectConstraints: {
          model,
          config: {
            responseModalities: [Modality.AUDIO],
          },
        },
        lockAdditionalFields: [],
      },
    })
  } catch (error) {
    // Keep Google's reason in the log (retired model, revoked key, quota) — the visitor sees a generic message.
    logger.error('Gemini Live token request failed', {
      model,
      reason: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
    })
    throw new AppError(503, 'Public AI assistant could not start a Gemini session. Please try again shortly.')
  }

  return { token, model, expiresAt, newSessionExpiresAt }
}

export async function issuePublicLiveToken(profileId: string) {
  profileId = assertProfileId(profileId)
  const state = await getPublicAssistantState(profileId)
  assertPublicAssistantGate(true, state.enabled, false)
  const minted = await mintGeminiLiveToken()

  return publicLiveTokenShape({
    token: minted.token,
    model: minted.model,
    expiresAt: minted.expiresAt,
    newSessionExpiresAt: minted.newSessionExpiresAt,
    context: `${state.modelContext}${
      state.systemPromptAddendum ? `\n\nOWNER STYLE GUIDANCE:\n${state.systemPromptAddendum}` : ''
    }`,
  })
}

/** Landing-site Live Agent: same Gemini key, ephemeral token only — never the raw API key. */
export async function issueLandingLiveToken() {
  const minted = await mintGeminiLiveToken()
  return publicLiveTokenShape({
    token: minted.token,
    model: minted.model,
    expiresAt: minted.expiresAt,
    newSessionExpiresAt: minted.newSessionExpiresAt,
  })
}
