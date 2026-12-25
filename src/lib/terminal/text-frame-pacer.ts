// Only pace text, cursor movement and basic formatting. Leave protocol
// queries, mode switches, images, OSC and split escape sequences unpaced.
export function canPaceTextChunks(chunks: readonly { text: string }[], head: number): boolean {
  for (let i = head; i < chunks.length; i++) {
    if (/[\x07\x90\x9b\x9d\x9f]|\x1b(?!\[[0-9;:]*[ABCDEFGHJKSTXdfm])/.test(chunks[i].text)) return false;
  }
  return true;
}

// Keep interactive updates immediate. During a sustained burst, combine
// nearby text writes into a single parse and paint pass.
export class TextFramePacer {
  private lastOutput = -Infinity;
  private lastPaint = -Infinity;
  private interactiveUntil = -Infinity;
  private streak = 0;

  input(now: number) {
    this.interactiveUntil = now + 250;
  }

  defer(now: number, streamingText: boolean): boolean {
    if (!streamingText || now < this.interactiveUntil) {
      this.streak = 0;
      this.lastPaint = now;
      return false;
    }
    this.streak = now - this.lastOutput < 70 ? this.streak + 1 : 1;
    this.lastOutput = now;
    // Target 20 Hz with a little scheduling jitter at 60 Hz. Always paint the trailing
    // frame even if no further output arrives.
    if (this.streak > 4 && now - this.lastPaint < 46) return true;
    this.lastPaint = now;
    return false;
  }
}
