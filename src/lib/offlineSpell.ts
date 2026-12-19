import { invoke } from "@tauri-apps/api/core";
import { useSuggestions } from "./suggestions";
import type { Correction } from "./tauri";

export interface SpellStatus {
  loaded: boolean;
  word_count: number;
  source_path: string;
}

export interface SpellIssue {
  word: string;
  start: number;
  end: number;
  suggestions: string[];
}

export async function getSpellStatus(): Promise<SpellStatus> {
  return invoke<SpellStatus>("spell_status");
}

export async function checkSpellingOffline(text: string): Promise<SpellIssue[]> {
  return invoke<SpellIssue[]>("check_spelling_offline", { text });
}

export async function addWordToDict(word: string): Promise<number> {
  return invoke<number>("add_word_to_dict", { word });
}

/** Run offline Urdu spellcheck and push findings straight into HarfSaz's existing SuggestionLayer. */
export async function runOfflineSpellcheckOnFrame(frameId: string, text: string): Promise<SpellStatus> {
  const status = await getSpellStatus();
  if (!status.loaded) return status;

  const store = useSuggestions.getState();
  store.setLoading(true);
  try {
    const issues = await checkSpellingOffline(text);
    const corrections: Correction[] = issues.map((iss) => ({
      original: iss.word,
      suggestion: iss.suggestions[0] ?? iss.word,
      reason: iss.suggestions.length
        ? `Suggestions: ${iss.suggestions.join(" · ")}`
        : "Not found in offline Urdu dictionary",
    }));
    store.setForFrame(frameId, text, corrections);
  } finally {
    store.setLoading(false);
  }
  return status;
}
