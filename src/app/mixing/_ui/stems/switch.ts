// A/B between the stem sum and the stereo master: gain envelopes of the two
// groups. Only one group may ever be audible – never both at once, also not
// for a moment while switching back and forth quickly. A switch first fades
// the audible group out, then the other one in. A reversal in the middle of
// a switch starts from where the envelopes are at that moment; they are kept
// here because an AudioParam cannot be read reliably ahead of the audio
// thread. Pure functions (no Web Audio) apart from `applyEnvelope`.

export type Point = { t: number; v: number };
/** Points sorted by time; linear in between, constant before and after. */
export type Envelope = Point[];
export type GroupName = "stems" | "master";
export type Groups = Record<GroupName, Envelope>;

export function valueAt(env: Envelope, t: number): number {
  if (!env.length) return 0;
  if (t <= env[0].t) return env[0].v;
  for (let i = 1; i < env.length; i++) {
    const b = env[i];
    if (t < b.t) {
      const a = env[i - 1];
      return b.t > a.t ? a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t) : b.v;
    }
  }
  return env[env.length - 1].v;
}

/** From where the envelope is at `now` to `to` within `dur` seconds. */
export function rampTo(env: Envelope, now: number, dur: number, to: number): Envelope {
  const v = valueAt(env, now);
  return dur > 0 && v !== to ? [{ t: now, v }, { t: now + dur, v: to }] : [{ t: now, v: to }];
}

/**
 * Envelopes that make `target` the audible group from `now` on. `fade` is
 * the time for a full fade (out or in); a partial one takes its share.
 */
export function planSwitch(now: number, fade: number, cur: Groups, target: GroupName): Groups {
  const other: GroupName = target === "stems" ? "master" : "stems";
  if (!(fade > 0)) return { [target]: [{ t: now, v: 1 }], [other]: [{ t: now, v: 0 }] } as Groups;
  const vt = valueAt(cur[target], now);
  const vo = valueAt(cur[other], now);
  if (vo > 0) {
    // First the other group out; the target waits silent, then comes in.
    // (Were the target not silent – only after a fault – it goes down too.)
    const down = now + fade * Math.min(1, vo);
    return {
      [other]: [{ t: now, v: vo }, { t: down, v: 0 }],
      [target]: [{ t: now, v: vt }, { t: down, v: 0 }, { t: down + fade, v: 1 }],
    } as Groups;
  }
  return {
    [other]: [{ t: now, v: 0 }],
    [target]: vt < 1 ? [{ t: now, v: vt }, { t: now + fade * (1 - vt), v: 1 }] : [{ t: now, v: 1 }],
  } as Groups;
}

/** Replace what is scheduled on the parameter from the envelope's start on. */
export function applyEnvelope(p: AudioParam, env: Envelope) {
  if (!env.length) return;
  p.cancelScheduledValues(env[0].t);
  p.setValueAtTime(env[0].v, env[0].t);
  for (let i = 1; i < env.length; i++) p.linearRampToValueAtTime(env[i].v, env[i].t);
}
