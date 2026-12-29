/** Both signals require explicit opt-in. Host and browser policies can still deny them. */
export function hapticFeedback(enabled = false): boolean {
  if (!enabled) return false;
  try {
    return navigator.vibrate?.(12) ?? false;
  } catch {
    return false;
  }
}

export function completionChime(enabled = false): boolean {
  if (!enabled || typeof AudioContext === "undefined") return false;
  let context: AudioContext | undefined;
  const close = async () => {
    try {
      await context?.close();
    } catch {
      // The WebView may already have disposed the context.
    }
  };
  try {
    context = new AudioContext();
    if (context.state !== "running") {
      close();
      return false;
    }
    const tone = context.createOscillator();
    const volume = context.createGain();
    const now = context.currentTime;
    tone.frequency.value = 660;
    volume.gain.setValueAtTime(0, now);
    volume.gain.linearRampToValueAtTime(0.04, now + 0.01);
    volume.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    tone.connect(volume);
    volume.connect(context.destination);
    tone.onended = close;
    tone.start(now);
    tone.stop(now + 0.17);
    return true;
  } catch {
    close();
    return false;
  }
}
