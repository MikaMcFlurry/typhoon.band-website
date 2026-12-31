// Integrated loudness after ITU-R BS.1770-4 (LUFS), for the multitrack
// player's "gleich laut" comparison between the stem sum and the master.
// Streaming: feed decoded audio in any block sizes, read the result at the
// end. K-weighting (pre-filter shelf + RLB high-pass) for any sample rate,
// 400 ms blocks with 75 % overlap, absolute gate −70 LUFS, relative gate
// −10 LU. Mono and stereo only (channel weight 1 each).

type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number };

function kWeighting(rate: number): [Biquad, Biquad] {
  // Coefficients derived for any rate (as in libebur128).
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / rate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf: Biquad = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / rate);
  a0 = 1 + K / Q + K * K;
  const highpass: Biquad = { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 };
  return [shelf, highpass];
}

export class LoudnessMeter {
  private readonly filters: [Biquad, Biquad];
  /** Filter state per channel: x1, x2, y1, y2 for both stages. */
  private readonly state: Float64Array[];
  private readonly step: number;
  private stepFill = 0;
  private stepSum = 0;
  /** Weighted mean-square sum of every completed 100 ms step. */
  private readonly steps: number[] = [];
  readonly sampleRate: number;
  readonly channels: number;

  // Plain fields instead of parameter properties: node --test only strips types.
  constructor(sampleRate: number, channels: number) {
    if (channels < 1 || channels > 2) throw Error("Nur Mono oder Stereo");
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.filters = kWeighting(sampleRate);
    this.state = Array.from({ length: channels }, () => new Float64Array(8));
    this.step = Math.round(sampleRate / 10);
  }

  /** Add audio: one Float32Array per channel, all the same length. */
  push(data: Float32Array[], length = data[0]?.length ?? 0) {
    const [f, g] = this.filters;
    let i = 0;
    while (i < length) {
      const n = Math.min(length - i, this.step - this.stepFill);
      for (let c = 0; c < this.channels; c++) {
        const x = data[c];
        const s = this.state[c];
        let [x1, x2, y1, y2, u1, u2, z1, z2] = s;
        let acc = 0;
        for (let k = i; k < i + n; k++) {
          const v = x[k];
          const y = f.b0 * v + f.b1 * x1 + f.b2 * x2 - f.a1 * y1 - f.a2 * y2;
          x2 = x1;
          x1 = v;
          y2 = y1;
          y1 = y;
          const z = g.b0 * y + g.b1 * u1 + g.b2 * u2 - g.a1 * z1 - g.a2 * z2;
          u2 = u1;
          u1 = y;
          z2 = z1;
          z1 = z;
          acc += z * z;
        }
        s[0] = x1;
        s[1] = x2;
        s[2] = y1;
        s[3] = y2;
        s[4] = u1;
        s[5] = u2;
        s[6] = z1;
        s[7] = z2;
        this.stepSum += acc;
      }
      this.stepFill += n;
      i += n;
      if (this.stepFill === this.step) {
        this.steps.push(this.stepSum);
        this.stepFill = 0;
        this.stepSum = 0;
      }
    }
  }

  /** Integrated loudness in LUFS; -Infinity for silence or under 400 ms. */
  integrated(): number {
    const blockLen = this.step * 4;
    const blocks: number[] = [];
    for (let i = 0; i + 4 <= this.steps.length; i++) {
      blocks.push((this.steps[i] + this.steps[i + 1] + this.steps[i + 2] + this.steps[i + 3]) / blockLen);
    }
    const lufs = (z: number) => -0.691 + 10 * Math.log10(z);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const abs = blocks.filter((z) => z > 0 && lufs(z) > -70);
    if (!abs.length) return -Infinity;
    const rel = lufs(mean(abs)) - 10;
    const gated = abs.filter((z) => lufs(z) > rel);
    return gated.length ? lufs(mean(gated)) : -Infinity;
  }
}
