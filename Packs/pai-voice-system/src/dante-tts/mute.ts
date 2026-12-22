/**
 * House-playback mute, e.g. for a speakerphone call.
 *
 * While muted, lines are still accepted and logged (outcome "muted") but never
 * synthesised or played. Muting also stops the line that is playing. The state
 * is kept on disk so a gateway restart mid-call does not unmute the house, and
 * an optional expiry resumes playback on its own so a forgotten mute cannot
 * silence the house indefinitely.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

export interface MuteSnapshot {
  muted: boolean;
  /** When the current mute began (ISO), if muted. */
  since?: string;
  /** When playback resumes on its own (ISO); absent = until turned off. */
  until?: string;
  /** Who set it: "page", "hook", "token". */
  by?: string;
}

/** Longest mute a caller may set with an expiry (minutes). */
export const MAX_MUTE_MINUTES = 24 * 60;

export class MuteState {
  private state: MuteSnapshot = { muted: false };
  private listeners = new Set<(s: MuteSnapshot) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {}
    this.load();
  }

  snapshot(): MuteSnapshot {
    this.expireIfDue();
    return { ...this.state };
  }

  isMuted(): boolean {
    return this.snapshot().muted;
  }

  subscribe(fn: (s: MuteSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Mute (optionally for `minutes`) or unmute. Returns the new state.
   * `minutes` must be a positive number up to MAX_MUTE_MINUTES; anything else
   * is ignored and the mute lasts until turned off.
   */
  set(muted: boolean, minutes?: number, by?: string): MuteSnapshot {
    const t = this.now();
    if (muted) {
      const m = typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? Math.min(minutes, MAX_MUTE_MINUTES)
        : undefined;
      this.state = {
        muted: true,
        since: this.state.muted && this.state.since ? this.state.since : t.toISOString(),
        ...(m ? { until: new Date(t.getTime() + m * 60_000).toISOString() } : {}),
        ...(by ? { by } : {}),
      };
    } else {
      this.state = { muted: false };
    }
    this.persist();
    this.schedule();
    this.emit();
    return this.snapshot();
  }

  private expireIfDue(): void {
    if (this.state.muted && this.state.until && Date.parse(this.state.until) <= this.now().getTime()) {
      this.state = { muted: false };
      this.persist();
      this.clearTimer();
      this.emit();
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.state.muted || !this.state.until) return;
    const ms = Math.max(0, Date.parse(this.state.until) - this.now().getTime());
    // setTimeout caps near 24.8 days; MAX_MUTE_MINUTES keeps us far below it.
    this.timer = setTimeout(() => this.expireIfDue(), ms + 50);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private load(): void {
    try {
      if (!existsSync(this.path)) return;
      const s = JSON.parse(readFileSync(this.path, "utf-8"));
      if (s && typeof s.muted === "boolean") {
        this.state = {
          muted: s.muted,
          ...(typeof s.since === "string" ? { since: s.since } : {}),
          ...(typeof s.until === "string" ? { until: s.until } : {}),
          ...(typeof s.by === "string" ? { by: s.by } : {}),
        };
      }
    } catch (e) {
      // An unreadable state file must not leave the house silent: start unmuted.
      console.warn(`[mute] could not read ${this.path}: ${e}; starting unmuted`);
      this.state = { muted: false };
    }
    this.expireIfDue();
    this.schedule();
  }

  private persist(): void {
    try {
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state) + "\n");
      renameSync(tmp, this.path);
    } catch (e) {
      console.warn(`[mute] could not write ${this.path}: ${e}`);
    }
  }

  private emit(): void {
    const s = { ...this.state };
    for (const fn of this.listeners) {
      try {
        fn(s);
      } catch {}
    }
  }
}
