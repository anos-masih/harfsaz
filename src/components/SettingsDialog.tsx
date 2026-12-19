import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useState } from "react";
import { useUi } from "../lib/ui";
import { AI_SETTINGS_CHANGED, getAiSettings, isTauri, setAiSettings } from "../lib/tauri";

const PROVIDERS = [
  ["openai", "OpenAI"],
["anthropic", "Anthropic"],
["gemini", "Google Gemini"],
["deepseek", "DeepSeek"],
["mistral", "Mistral"],
["custom", "OpenAI-compatible endpoint"],
["claude-cli", "Claude CLI"],
];
const field = "w-full rounded-lg border border-line bg-paper p-2";

export function SettingsDialog() {
  const open = useUi((s) => s.settingsOpen);
  const setOpen = useUi((s) => s.setSettingsOpen);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
    <Dialog.Content
    dir="ltr"
    className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[460px] max-w-[94vw] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-line bg-surface p-6 shadow-harfsaz"
    >
    <Dialog.Title className="text-lg font-semibold">Settings</Dialog.Title>
    <Dialog.Description className="mt-2 text-sm text-ink-soft">
    {isTauri()
      ? "Choose how the editor connects to AI. Your API key is stored only on this computer."
      : "Manage your personal information, password, Google sign-in, and connected devices."}
      </Dialog.Description>
      {isTauri() && <DesktopAiSettings onSaved={() => setOpen(false)} />}
      <div className="mt-5 flex flex-wrap gap-3">
      <Dialog.Close className="rounded-lg border border-line px-4 py-2">Close</Dialog.Close>
      </div>
      </Dialog.Content>
      </Dialog.Portal>
      </Dialog.Root>
  );
}

function DesktopAiSettings({ onSaved }: { onSaved: () => void }) {
  const [provider, setProvider] = useState("openai");
  const [model, setModel] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof getAiSettings>> | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    getAiSettings()
    .then((settings) => {
      if (!active) return;
      setSaved(settings);
      setProvider(settings.provider || "openai");
      setModel(settings.model);
      setEndpoint(settings.endpoint);
      setSystemPrompt(settings.system_prompt);
    })
    .catch((error) => {
      if (active) setError(String(error));
    });
      return () => {
        active = false;
      };
  }, []);

  const needsKey = !!provider && provider !== "claude-cli";
  const hasKey =
  saved?.has_key &&
  saved.provider === provider &&
  (provider !== "custom" || saved.endpoint === endpoint.trim());

  return (
    <form
    className="mt-5 grid gap-3 text-sm"
    onSubmit={async (e) => {
      e.preventDefault();
      setError("");
      setSaving(true);
      try {
        await setAiSettings(provider, apiKey, model, endpoint, systemPrompt);
        window.dispatchEvent(new Event(AI_SETTINGS_CHANGED));
        onSaved();
      } catch (error) {
        setError(String(error));
      } finally {
        setSaving(false);
      }
    }}
    >
    <fieldset disabled={!saved || saving} className="grid gap-3">
    <label className="grid gap-1">
    AI provider
    <select
    className={field}
    value={provider}
    onChange={(e) => {
      const next = e.target.value;
      setProvider(next);
      setApiKey("");
      setModel(saved?.provider === next ? (saved?.model ?? "") : "");
      setEndpoint(saved?.provider === next ? (saved?.endpoint ?? "") : "");
    }}
    >
    {PROVIDERS.map(([value, label]) => (
      <option key={value} value={value}>
      {label}
      </option>
    ))}
    </select>
    </label>

    {provider === "custom" && (
      <label className="grid gap-1">
      Chat completions URL
      <input
      className={field}
      type="url"
      value={endpoint}
      onChange={(e) => {
        setEndpoint(e.target.value);
        setApiKey("");
      }}
      required
      placeholder="https://example.com/v1/chat/completions"
      />
      </label>
    )}

    {needsKey && (
      <label className="grid gap-1">
      API key
      <input
      className={field}
      type="password"
      autoComplete="off"
      value={apiKey}
      onChange={(e) => setApiKey(e.target.value)}
      required={!hasKey}
      placeholder={
        hasKey
        ? "Saved key on this device"
        : "Enter provider key (e.g. Google Gemini API key)"
      }
      />
      {provider === "custom" && (
        <span className="text-xs text-ink-soft">
        A server on this computer (Ollama, LM Studio) may use http://localhost and accepts
        any key.
        </span>
      )}
      </label>
    )}

    {provider && (
      <>
      <label className="grid gap-1">
      Model ID
      <input
      className={field}
      value={model}
      onChange={(e) => setModel(e.target.value)}
      required={provider === "custom"}
      placeholder="Leave blank to use provider default (e.g. gemini-flash-lite-latest)"
      />
      </label>
      <label className="grid gap-1">
      Custom system instructions for chat and writing
      <textarea
      className={field}
      rows={3}
      value={systemPrompt}
      onChange={(e) => setSystemPrompt(e.target.value)}
      />
      </label>
      <p className="text-xs text-ink-soft">
      AI requests go directly to the selected provider using your API key. Your key is
      stored locally on this computer and is never sent anywhere else.
      </p>
      </>
    )}

    <button className="justify-self-start rounded-lg bg-accent px-4 py-2 text-white" type="submit">
    {saving ? "Saving…" : "Save AI settings"}
    </button>
    </fieldset>
    {error && (
      <p role="alert" className="text-danger">
      {error}
      </p>
    )}
    </form>
  );
}
