#!/bin/bash
# Synthetic stem fixtures for the multitrack player tests (no real audio).
#
# Four tracks of 16 s at 48 kHz, exported "at the same time" like a real
# session export: same start, same length. Each has its own tones (so a
# wrong offset or a seam shows up as a difference) and all share a click
# train every 0.5 s (so a misaligned master shows up in the correlation).
# The bass is mono, the others stereo. The master is the exact sum of the
# four sources (mono bass on both sides), encoded with the same encoder.
#
# Usage: FFMPEG=/path/to/ffmpeg bash tests/fixtures/mixing-stems/make.sh
set -eu
FF="${FFMPEG:-ffmpeg}"
cd "$(dirname "$0")"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
SR=48000
D=16
CLICK="0.08*sin(2*PI*2000*t)*lt(mod(t,0.5),0.004)"

src() { # name exprs
  "$FF" -hide_banner -loglevel error -y -f lavfi -i "aevalsrc=exprs='$2':s=$SR:d=$D" -c:a pcm_f32le "$TMP/$1.wav"
}
src gesang "0.10*sin(2*PI*440*t)*(0.6+0.4*sin(2*PI*0.5*t))+$CLICK|0.10*sin(2*PI*554.37*t)*(0.6+0.4*cos(2*PI*0.5*t))+$CLICK"
src blaeser "0.08*sin(2*PI*880*t)*lt(mod(t,2),1.5)+$CLICK|0.08*sin(2*PI*987.77*t)*gte(mod(t,2),0.5)+$CLICK"
src bass "0.15*sin(2*PI*82.41*t)+0.05*sin(2*PI*164.81*t)+$CLICK"
src drums "0.12*random(0)*lt(mod(t,0.25),0.03)+$CLICK|0.12*random(1)*lt(mod(t+0.125,0.25),0.03)+$CLICK"

for n in gesang blaeser bass drums; do
  "$FF" -hide_banner -loglevel error -y -i "$TMP/$n.wav" -c:a libmp3lame -b:a 96k "$n.mp3"
done
"$FF" -hide_banner -loglevel error -y -i "$TMP/gesang.wav" -i "$TMP/blaeser.wav" -i "$TMP/bass.wav" -i "$TMP/drums.wav" \
  -filter_complex "[2:a]pan=stereo|c0=c0|c1=c0[b];[0:a][1:a][b][3:a]amix=inputs=4:normalize=0[m]" \
  -map "[m]" -c:a libmp3lame -b:a 128k master.mp3
ls -l ./*.mp3
