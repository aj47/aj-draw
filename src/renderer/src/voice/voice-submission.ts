export type PendingVoiceSubmission = {
  cancel(): void;
  readonly active: boolean;
};

export function scheduleVoiceSubmission(
  text: string,
  onSubmit: (text: string) => void | Promise<void>,
  delayMs = 1_200,
): PendingVoiceSubmission {
  let active = true;
  const timer = globalThis.setTimeout(() => {
    if (!active) return;
    active = false;
    void onSubmit(text);
  }, delayMs);
  return {
    cancel() {
      if (!active) return;
      active = false;
      globalThis.clearTimeout(timer);
    },
    get active() {
      return active;
    },
  };
}
