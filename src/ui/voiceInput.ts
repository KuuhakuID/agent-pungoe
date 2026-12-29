type SpeechResult = { 0: { transcript: string }; isFinal: boolean };
type Recognition = {
  lang: string;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type SpeechHost = {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

export type VoiceInput = { ok: false; error: string } | { ok: true; stop(): void; abort(): void };

/** Replace only the editable draft. Recognition never submits text. */
export function startVoiceInput({
  onDraft,
  onError,
  language,
}: {
  onDraft: (draft: string, final: boolean) => void;
  onError?: (message: string) => void;
  language?: string;
}): VoiceInput {
  try {
    const host = globalThis as SpeechHost;
    const Speech = host.SpeechRecognition ?? host.webkitSpeechRecognition;
    if (!Speech) return { ok: false, error: "Speech recognition is unsupported in this WebView." };
    const recognition = new Speech();
    if (language) recognition.lang = language;
    recognition.interimResults = true;
    let active = true;
    let stopping = false;
    const finish = () => {
      active = false;
      recognition.onresult = recognition.onerror = recognition.onend = null;
    };
    recognition.onresult = ({ results }) => {
      if (!active) return;
      const parts = Array.from(results);
      onDraft(
        parts.map((part) => part[0].transcript).join(""),
        parts.every((part) => part.isFinal),
      );
    };
    recognition.onend = finish;
    recognition.onerror = ({ error }) => {
      finish();
      onError?.(error);
    };
    recognition.start();
    return {
      ok: true,
      stop() {
        if (!active || stopping) return;
        stopping = true;
        try {
          recognition.stop(); // Let the last final result arrive before onend.
        } catch {
          finish();
          onError?.("Could not stop speech recognition.");
        }
      },
      abort() {
        if (!active) return;
        finish();
        try {
          recognition.abort();
        } catch {
          /* Already ended. */
        }
      },
    };
  } catch {
    return {
      ok: false,
      error: "Could not start speech recognition. Check microphone access and WebView support.",
    };
  }
}
