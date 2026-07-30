import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleVoiceSubmission } from "./voice-submission";

describe("voice transcript submission", () => {
  afterEach(() => vi.useRealTimers());

  it("submits the final transcript once after the edit grace period", () => {
    vi.useFakeTimers();
    const submit = vi.fn();
    const pending = scheduleVoiceSubmission("make the title larger", submit, 1_200);
    vi.advanceTimersByTime(1_199);
    expect(submit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith("make the title larger");
    expect(pending.active).toBe(false);
  });

  it("lets typing or Escape cancel automatic submission", () => {
    vi.useFakeTimers();
    const submit = vi.fn();
    const pending = scheduleVoiceSubmission("delete everything", submit, 1_200);
    pending.cancel();
    vi.runAllTimers();
    expect(submit).not.toHaveBeenCalled();
    expect(pending.active).toBe(false);
  });
});
