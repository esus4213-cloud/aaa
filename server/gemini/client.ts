import { GoogleGenAI } from '@google/genai';

const USER_AGENT_HEADER = { 'User-Agent': 'aistudio-build' };

let cachedAi: GoogleGenAI | null = null;
let cachedTtsAi: GoogleGenAI | null = null;
let cachedLiveAi: GoogleGenAI | null = null;

export function hasGeminiApiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

export function getAiClient(): GoogleGenAI {
  if (!hasGeminiApiKey()) {
    throw new Error('GEMINI_API_KEY não configurada nas variáveis de ambiente do servidor.');
  }
  if (!cachedAi) {
    cachedAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: USER_AGENT_HEADER },
    });
  }
  return cachedAi;
}

export function getTtsAiClient(): GoogleGenAI {
  if (!hasGeminiApiKey()) {
    throw new Error('GEMINI_API_KEY não configurada nas variáveis de ambiente do servidor.');
  }
  if (!cachedTtsAi) {
    cachedTtsAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      apiVersion: 'v1beta',
      httpOptions: { headers: USER_AGENT_HEADER },
    });
  }
  return cachedTtsAi;
}

export function getLiveAiClient(): GoogleGenAI {
  if (!hasGeminiApiKey()) {
    throw new Error('GEMINI_API_KEY não configurada nas variáveis de ambiente do servidor.');
  }
  if (!cachedLiveAi) {
    cachedLiveAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      apiVersion: 'v1beta',
      httpOptions: { headers: USER_AGENT_HEADER },
    });
  }
  return cachedLiveAi;
}
