// Only the post-call analysis result shape lives here: the dialer analysis
// columns on `agency_calls` (`call_analysis`) and the analysis job use it
// ("the analysis service is call-type-agnostic"). There is no AI-call `calls`
// table, so models and repositories import it with
// `import type { CallAnalysisResult } from './call.model.js'`.

export interface SentimentScore {
  label: 'positive' | 'negative' | 'neutral' | 'mixed';
  score: number;
}

export interface TurnSentiment {
  turn_index: number;
  role: 'assistant' | 'user';
  sentiment: SentimentScore;
}

export interface CallAnalysisResult {
  common: {
    overall_sentiment: SentimentScore;
    turn_sentiments: TurnSentiment[];
    key_topics: string[];
    conversation_quality: {
      coherence: number;
      resolution_achieved: boolean;
      effectiveness_score: number;
    };
    summary: string;
  };
  custom: Record<string, unknown>;
  _meta: {
    model: string;
    /** `openai` is how rows written before the AI layer's `openai_compatible` name read. */
    provider: 'openai_compatible' | 'azure_openai' | 'gemini' | 'anthropic' | 'openai';
    /** What the model was given. Absent on rows written before audio input existed (= transcript). */
    input?: 'transcript' | 'audio';
    latency_ms: number;
    prompt_tokens: number;
    completion_tokens: number;
    /**
     * Thinking (reasoning) tokens, when the provider reported them; absent on rows written
     * before they were stored and when it reported none. Gemini bills them as output on top
     * of `completion_tokens`; OpenAI's and Anthropic's `completion_tokens` already include their
     * reasoning tokens.
     */
    thinking_tokens?: number;
    analyzed_at: string;
    /**
     * Present only when a fallback provider is configured: whether it produced this result
     * (`model` and `provider` above are then the fallback's). Absent = no fallback configured.
     */
    fallback_used?: boolean;
    /** With `fallback_used`: the primary that failed and how (an AI error kind, or `error`). */
    primary?: { provider: string; model: string; failure: string };
  };
}
