//! Embeds control packets into a piece of music with as little change to the music as possible.
//!
//! * Samples outside the packets are passed through untouched. Only if the sum would exceed
//!   [`PEAK_LIMIT`] is one constant gain applied to the whole file (no limiter, no compression).
//! * The tone level is constant over the track and tied to the loudness of the music, using the
//!   ratio measured in a recording of the real signal ([`MEASURED_TONE_REL_DB`]).
//! * Where the music itself is too strong inside the control band, only that band is removed, only
//!   around that packet, with a linear-phase filter and short crossfades.

use crate::decoder::{DecodedPacket, Event};
use crate::synth::{packet_schedule, render_tone};
use crate::{Command, Decoder, DecoderConfig, PACKET_SEC, SLOT_SEC, TONES_HZ};
use std::f64::consts::{PI, SQRT_2, TAU};

/// Tone RMS relative to the gated RMS of the music, measured in the recording (`PROTOCOL.md`).
pub const MEASURED_TONE_REL_DB: f64 = -13.3;
/// Period of repeated packets measured in the recording (s).
pub const REPEAT_PERIOD_SEC: f64 = 1.143;
/// Shortest distance between two packet starts (s); the shortest one measured.
pub const MIN_PERIOD_SEC: f64 = 1.08;
/// Wanted tone-to-music ratio inside the control band (dB). The recording had about 32 dB.
pub const MIN_BAND_SNR_DB: f64 = 30.0;
/// Highest allowed output peak (-1 dBFS).
pub const PEAK_LIMIT: f32 = 0.891_250_9;
/// Below this rate the 19.5 kHz tone does not fit safely under Nyquist.
pub const MIN_SAMPLE_RATE: u32 = 44_100;

const BAND_HZ: (f64, f64) = (18_250.0, 19_750.0);
const RAMP_SEC: f64 = 0.006;
/// The band is removed this long before and after a packet, including the crossfade.
const PAD_SEC: f64 = 0.06;
const FADE_SEC: f64 = 0.03;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cue {
    /// When the light should change (s).
    pub time: f64,
    pub command: Command,
}

#[derive(Clone, Copy, Debug)]
pub struct MixConfig {
    /// Added to the measured tone level (dB).
    pub tone_offset_db: f64,
    /// Packets sent per cue, as far as they fit before the next cue.
    pub repeat: u32,
    /// Extra time the light needs after the last tone (s); packets are sent this much earlier.
    pub latency_sec: f64,
}

impl Default for MixConfig {
    fn default() -> Self {
        MixConfig { tone_offset_db: 0.0, repeat: 2, latency_sec: 0.0 }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PlacedPacket {
    pub start: f64,
    pub command: Command,
    /// Index into the cue list passed to [`schedule`].
    pub cue: usize,
    pub is_repeat: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Schedule {
    pub packets: Vec<PlacedPacket>,
    /// Cues that could not be sent: too close to the previous cue, or not inside the track.
    pub dropped: Vec<usize>,
    /// Cues so early that the light changes later than asked.
    pub late: Vec<usize>,
}

/// Work out when packets are sent. The light only knows the command after the last tone, so a
/// packet starts [`PACKET_SEC`] before its cue.
pub fn schedule(cues: &[Cue], duration: f64, cfg: &MixConfig) -> Schedule {
    let mut out = Schedule::default();
    let mut order: Vec<usize> = (0..cues.len()).collect();
    order.sort_by(|&a, &b| cues[a].time.total_cmp(&cues[b].time));
    let mut first: Vec<PlacedPacket> = Vec::new();
    for i in order {
        let want = cues[i].time - PACKET_SEC - cfg.latency_sec;
        let start = want.max(0.0);
        let clash = first.last().is_some_and(|p| start - p.start < MIN_PERIOD_SEC - 1e-9);
        if !start.is_finite() || clash || start + PACKET_SEC > duration {
            out.dropped.push(i);
            continue;
        }
        if want < -1e-9 {
            out.late.push(i);
        }
        first.push(PlacedPacket { start, command: cues[i].command, cue: i, is_repeat: false });
    }
    for (k, p) in first.iter().enumerate() {
        out.packets.push(*p);
        let next = first.get(k + 1).map_or(f64::INFINITY, |n| n.start);
        for r in 1..cfg.repeat.max(1) {
            let start = p.start + REPEAT_PERIOD_SEC * r as f64;
            if start + MIN_PERIOD_SEC > next || start + PACKET_SEC > duration {
                break;
            }
            out.packets.push(PlacedPacket { start, is_repeat: true, ..*p });
        }
    }
    out
}

/// Loudness of the music: RMS (dBFS) over 400 ms blocks, ignoring blocks 10 dB below the average.
pub fn gated_rms_db(channels: &[Vec<f32>], sample_rate: u32) -> f64 {
    let block = (sample_rate as usize * 2 / 5).max(1);
    let len = channels.first().map_or(0, Vec::len);
    let mut p = Vec::new();
    let mut a = 0;
    while a < len {
        let b = (a + block).min(len);
        let e: f64 = channels.iter().flat_map(|c| &c[a..b]).map(|&v| v as f64 * v as f64).sum();
        p.push(e / ((b - a) * channels.len()) as f64);
        a = b;
    }
    let mean = |it: &mut dyn Iterator<Item = f64>| {
        let (s, n) = it.fold((0.0, 0usize), |(s, n), v| (s + v, n + 1));
        if n == 0 { 0.0 } else { s / n as f64 }
    };
    let g = mean(&mut p.iter().copied().filter(|&v| v > 1e-7));
    db(mean(&mut p.iter().copied().filter(|&v| v > 1e-7 && v >= g * 0.1)))
}

fn db(p: f64) -> f64 {
    10.0 * p.max(1e-20).log10()
}

#[derive(Clone, Copy, Debug)]
pub struct PacketReport {
    pub packet: PlacedPacket,
    /// Tone-to-music ratio in the control band before any treatment (dB).
    pub band_snr_db: f64,
    /// The control band of the music was removed around this packet.
    pub band_removed: bool,
    /// The packet was read back correctly from the finished mix.
    pub verified: bool,
}

#[derive(Clone, Debug)]
pub struct MixReport {
    pub music_db: f64,
    pub tone_db: f64,
    /// Constant gain applied to the whole file (dB); 0 = music untouched outside the packets.
    pub gain_db: f64,
    pub packets: Vec<PacketReport>,
    pub dropped: Vec<usize>,
    pub late: Vec<usize>,
}

/// Control signal found in, and removed from, the loaded audio.
#[derive(Clone, Debug)]
pub struct LiftedSignals {
    /// The readable packets, in order.
    pub packets: Vec<DecodedPacket>,
    /// Damaged packets that were removed as well.
    pub unreadable: usize,
    /// The [`MixConfig::tone_offset_db`] that reproduces the level the packets had.
    pub tone_offset_db: f64,
}

/// Replacement samples for one packet's surroundings, per channel.
struct Patch {
    at: usize,
    data: Vec<Vec<f32>>,
}

/// Holds the music and the rendered packets. The mix is the music with the patches on top, so the
/// music is never copied.
pub struct Mixer {
    sample_rate: u32,
    channels: Vec<Vec<f32>>,
    music_db: f64,
    patches: Vec<Patch>,
    gain: f32,
}

impl Mixer {
    pub fn new(sample_rate: u32, channels: Vec<Vec<f32>>) -> Result<Self, String> {
        if sample_rate < MIN_SAMPLE_RATE {
            return Err(format!("sample rate must be at least {MIN_SAMPLE_RATE} Hz, got {sample_rate}"));
        }
        let len = channels.first().map_or(0, Vec::len);
        if len == 0 || channels.iter().any(|c| c.len() != len) {
            return Err("channels must be non-empty and equally long".into());
        }
        let music_db = gated_rms_db(&channels, sample_rate);
        Ok(Mixer { sample_rate, channels, music_db, patches: vec![], gain: 1.0 })
    }

    fn frames(&self) -> usize {
        self.channels[0].len()
    }

    pub fn duration(&self) -> f64 {
        self.frames() as f64 / self.sample_rate as f64
    }

    /// Take the control signal out of audio that already carries one, so that its commands can be
    /// edited and embedded again. Only the control band around each packet is removed. Audio
    /// without a readable packet is left untouched.
    pub fn lift_signals(&mut self) -> LiftedSignals {
        let sr = self.sample_rate as f64;
        self.patches.clear();
        self.gain = 1.0;
        let (mut packets, damaged): (Vec<_>, Vec<_>) = self.decode_mix().into_iter().partition(|p| p.valid);
        if packets.is_empty() {
            return LiftedSignals { packets, unreadable: 0, tone_offset_db: 0.0 };
        }
        // The decoder cannot see an onset within half its 20 ms window, so it reports a packet at the
        // very start of the track slightly late.
        packets.iter_mut().filter(|p| p.start < 0.01).for_each(|p| p.start = 0.0);
        let band = BandFilter::new(sr);
        for p in packets.iter().chain(&damaged) {
            let (at, end) = self.surroundings(p.start);
            let in_band = band.extract(&self.channels, at, end);
            for (c, b) in self.channels.iter_mut().zip(&in_band) {
                let len = c.len();
                for (i, v) in b.iter().enumerate() {
                    c[at + i] -= removal_gain(i, at, end, len, sr) * v;
                }
            }
        }
        self.music_db = gated_rms_db(&self.channels, self.sample_rate);
        let mut levels: Vec<f64> = packets.iter().map(|p| p.level_db).collect();
        levels.sort_by(f64::total_cmp);
        let tone_db = levels[levels.len() / 2] - db(2.0); // peak of a sine -> RMS
        LiftedSignals { tone_offset_db: tone_db - self.reference_tone_db(), unreadable: damaged.len(), packets }
    }

    /// Tone RMS at an offset of 0 dB. Very quiet or silent tracks still get a usable signal.
    fn reference_tone_db(&self) -> f64 {
        self.music_db.max(-30.0) + MEASURED_TONE_REL_DB
    }

    /// Sample range that is treated for a packet starting at `start` seconds.
    fn surroundings(&self, start: f64) -> (usize, usize) {
        let sr = self.sample_rate as f64;
        let at = ((start - PAD_SEC) * sr).round().max(0.0) as usize;
        let end = ((start + PACKET_SEC + PAD_SEC) * sr).round() as usize;
        (at.min(self.frames()), end.min(self.frames()))
    }

    pub fn render(&mut self, cues: &[Cue], cfg: &MixConfig) -> MixReport {
        let sr = self.sample_rate as f64;
        let sched = schedule(cues, self.duration(), cfg);
        // Very loud settings stay bounded.
        let tone_db = (self.reference_tone_db() + cfg.tone_offset_db).min(-9.0);
        let amp = 10f64.powf(tone_db / 20.0) * SQRT_2;
        let band = BandFilter::new(sr);

        self.patches.clear();
        self.gain = 1.0;
        let mut packets = Vec::with_capacity(sched.packets.len());
        for p in &sched.packets {
            let (at, end) = self.surroundings(p.start);
            let in_band = band.extract(&self.channels, at, end);
            let on = ((p.start * sr) as usize).saturating_sub(at);
            let off = (((p.start + PACKET_SEC) * sr) as usize).saturating_sub(at).min(end - at);
            let band_snr_db = tone_db - db(loudest_block(&in_band, on, off, (SLOT_SEC * sr) as usize));
            let band_removed = band_snr_db < MIN_BAND_SNR_DB;

            let mut tones = vec![0.0f32; end - at];
            for (t, dur, tone) in packet_schedule(p.command) {
                render_tone(&mut tones, sr, p.start + t - at as f64 / sr, dur, TONES_HZ[tone], amp, RAMP_SEC);
            }
            let data = self
                .channels
                .iter()
                .zip(&in_band)
                .map(|(c, b)| {
                    (0..end - at)
                        .map(|i| {
                            let mut v = c[at + i];
                            if band_removed {
                                v -= removal_gain(i, at, end, c.len(), sr) * b[i];
                            }
                            v + tones[i]
                        })
                        .collect()
                })
                .collect();
            self.patches.push(Patch { at, data });
            packets.push(PacketReport { packet: *p, band_snr_db, band_removed, verified: false });
        }

        let mut peak = 0.0f32;
        for c in 0..self.channels.len() {
            self.for_each_run(c, |run| peak = run.iter().fold(peak, |m, v| m.max(v.abs())));
        }
        if peak > PEAK_LIMIT {
            self.gain = PEAK_LIMIT / peak;
        }
        self.verify(&mut packets);
        MixReport {
            music_db: self.music_db,
            tone_db,
            gain_db: 20.0 * (self.gain as f64).log10(),
            packets,
            dropped: sched.dropped,
            late: sched.late,
        }
    }

    /// Calls `f` with the consecutive pieces (before gain) that make up one channel of the mix.
    fn for_each_run(&self, channel: usize, mut f: impl FnMut(&[f32])) {
        let c = &self.channels[channel];
        let mut pos = 0;
        for p in &self.patches {
            f(&c[pos..p.at]);
            f(&p.data[channel]);
            pos = p.at + p.data[channel].len();
        }
        f(&c[pos..]);
    }

    /// One channel of the finished mix.
    pub fn channel(&self, channel: usize) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.frames());
        self.for_each_run(channel, |run| out.extend_from_slice(run));
        if self.gain != 1.0 {
            out.iter_mut().for_each(|v| *v *= self.gain);
        }
        out
    }

    /// Read every packet back from the mix with the normal decoder.
    fn verify(&self, packets: &mut [PacketReport]) {
        if packets.is_empty() {
            return;
        }
        for d in self.decode_mix() {
            if let Some(p) = packets.iter_mut().find(|p| (p.packet.start - d.start).abs() < 0.05) {
                p.verified |= d.valid && d.command == p.packet.command;
            }
        }
    }

    /// Every packet the decoder finds in the mix (all channels averaged).
    fn decode_mix(&self) -> Vec<DecodedPacket> {
        let mut dec = Decoder::new(DecoderConfig { sample_rate: self.sample_rate, ..Default::default() });
        let mut mono = self.channel(0);
        for c in 1..self.channels.len() {
            let mut i = 0;
            self.for_each_run(c, |run| {
                for v in run {
                    mono[i] += v * self.gain;
                    i += 1;
                }
            });
        }
        let scale = 1.0 / self.channels.len() as f32;
        mono.iter_mut().for_each(|v| *v *= scale);
        let mut events = Vec::new();
        for chunk in mono.chunks(48_000) {
            events.extend(dec.push(chunk));
        }
        events.extend(dec.finish());
        events.into_iter().filter_map(|e| if let Event::Packet(p) = e { Some(p) } else { None }).collect()
    }

    /// The finished mix as a PCM WAV file. 16 bit is TPDF-dithered, 24 bit is plainly rounded.
    pub fn to_wav(&self, bits: u16) -> Result<Vec<u8>, String> {
        if bits != 16 && bits != 24 {
            return Err(format!("unsupported bit depth {bits}"));
        }
        let (nch, width) = (self.channels.len(), bits as usize / 8);
        let frame = nch * width;
        let data_len = u32::try_from(self.frames() * frame)
            .ok()
            .filter(|n| *n < u32::MAX - 64)
            .ok_or("the track is too long for a WAV file")?;
        let pad = data_len % 2;
        let mut v = vec![0u8; 44 + (data_len + pad) as usize];
        let mut head = Vec::with_capacity(44);
        head.extend_from_slice(b"RIFF");
        head.extend_from_slice(&(36 + data_len + pad).to_le_bytes());
        head.extend_from_slice(b"WAVEfmt ");
        head.extend_from_slice(&16u32.to_le_bytes());
        head.extend_from_slice(&1u16.to_le_bytes());
        head.extend_from_slice(&(nch as u16).to_le_bytes());
        head.extend_from_slice(&self.sample_rate.to_le_bytes());
        head.extend_from_slice(&(self.sample_rate * frame as u32).to_le_bytes());
        head.extend_from_slice(&(frame as u16).to_le_bytes());
        head.extend_from_slice(&bits.to_le_bytes());
        head.extend_from_slice(b"data");
        head.extend_from_slice(&data_len.to_le_bytes());
        v[..44].copy_from_slice(&head);

        let full = (1i64 << (bits - 1)) as f64;
        let mut seed: u32 = 0x1234_5678;
        let mut rnd = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as f64 / (1u32 << 24) as f64
        };
        for c in 0..nch {
            let mut at = 44 + c * width;
            self.for_each_run(c, |run| {
                for &s in run {
                    let dither = if bits == 16 { rnd() - rnd() } else { 0.0 };
                    let x = ((s * self.gain) as f64 * full + dither).round().clamp(-full, full - 1.0) as i32;
                    v[at..at + width].copy_from_slice(&x.to_le_bytes()[..width]);
                    at += frame;
                }
            });
        }
        Ok(v)
    }
}

/// How much of the control band is removed at sample `i` of `at..end`: 1 with short crossfades,
/// except at the very start or end of the track, where there is nothing to fade from.
fn removal_gain(i: usize, at: usize, end: usize, len: usize, sr: f64) -> f32 {
    let fade = FADE_SEC * sr;
    let l = if at == 0 { 1.0 } else { (i as f64 / fade).min(1.0) };
    let r = if end == len { 1.0 } else { ((end - at - i) as f64 / fade).min(1.0) };
    (0.5 - 0.5 * (PI * l.min(r)).cos()) as f32
}

/// Highest mean power of any channel over any `block` samples inside `on..off`.
fn loudest_block(x: &[Vec<f32>], on: usize, off: usize, block: usize) -> f64 {
    x.iter()
        .flat_map(|c| c[on..off].chunks(block))
        .filter(|b| b.len() * 2 >= block)
        .map(|b| b.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / b.len() as f64)
        .fold(0.0, f64::max)
}

/// Zero-delay (symmetric FIR) band-pass for the control band.
struct BandFilter {
    half: usize,
    taps: Vec<f64>,
}

impl BandFilter {
    fn new(sr: f64) -> Self {
        // Blackman window: about 230 Hz from pass band to stop band.
        let half = (sr * 0.012) as usize;
        let (lo, hi) = (BAND_HZ.0 / sr, BAND_HZ.1 / sr);
        let taps = (0..=2 * half)
            .map(|i| {
                let n = i as f64 - half as f64;
                let s = |f: f64| if n == 0.0 { 2.0 * f } else { (TAU * f * n).sin() / (PI * n) };
                let x = i as f64 / (2 * half) as f64;
                (s(hi) - s(lo)) * (0.42 - 0.5 * (TAU * x).cos() + 0.08 * (2.0 * TAU * x).cos())
            })
            .collect();
        BandFilter { half, taps }
    }

    /// Control-band part of `x[at..end]` for every channel.
    fn extract(&self, x: &[Vec<f32>], at: usize, end: usize) -> Vec<Vec<f32>> {
        let len = end - at;
        let n = (len + 2 * self.half).next_power_of_two();
        let mut kernel = vec![(0.0, 0.0); n];
        for (i, &t) in self.taps.iter().enumerate() {
            kernel[(i + n - self.half) % n].0 = t;
        }
        fft(&mut kernel, false);
        let mut out = Vec::with_capacity(x.len());
        // The kernel is real, so two channels fit in one complex transform.
        for pair in x.chunks(2) {
            let get = |c: &Vec<f32>, i: usize| {
                (at + i).checked_sub(self.half).and_then(|k| c.get(k)).map_or(0.0, |&v| v as f64)
            };
            let mut z: Vec<(f64, f64)> = (0..n)
                .map(|i| {
                    if i >= len + 2 * self.half {
                        return (0.0, 0.0);
                    }
                    (get(&pair[0], i), pair.get(1).map_or(0.0, |c| get(c, i)))
                })
                .collect();
            fft(&mut z, false);
            for (a, k) in z.iter_mut().zip(&kernel) {
                *a = (a.0 * k.0 - a.1 * k.1, a.0 * k.1 + a.1 * k.0);
            }
            fft(&mut z, true);
            let s = &z[self.half..self.half + len];
            out.push(s.iter().map(|v| v.0 as f32).collect());
            if pair.len() == 2 {
                out.push(s.iter().map(|v| v.1 as f32).collect());
            }
        }
        out
    }
}

/// In-place radix-2 FFT; the inverse is scaled by 1/n. `x.len()` must be a power of two.
fn fft(x: &mut [(f64, f64)], inverse: bool) {
    let n = x.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            x.swap(i, j);
        }
    }
    let sign = if inverse { 1.0 } else { -1.0 };
    let w: Vec<(f64, f64)> = (0..n / 2)
        .map(|k| {
            let (s, c) = (TAU * k as f64 / n as f64).sin_cos();
            (c, sign * s)
        })
        .collect();
    let mut len = 2;
    while len <= n {
        let step = n / len;
        for block in x.chunks_mut(len) {
            let (a, b) = block.split_at_mut(len / 2);
            for k in 0..len / 2 {
                let (wr, wi) = w[k * step];
                let t = (b[k].0 * wr - b[k].1 * wi, b[k].0 * wi + b[k].1 * wr);
                b[k] = (a[k].0 - t.0, a[k].1 - t.1);
                a[k] = (a[k].0 + t.0, a[k].1 + t.1);
            }
        }
        len *= 2;
    }
    if inverse {
        let s = 1.0 / n as f64;
        x.iter_mut().for_each(|v| *v = (v.0 * s, v.1 * s));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cue(time: f64, code: &str) -> Cue {
        Cue { time, command: code.parse().unwrap() }
    }

    /// Stereo test music: chords plus white noise up to Nyquist (`hf` = noise amplitude).
    fn music(sr: u32, sec: f64, level: f32, hf: f32) -> Vec<Vec<f32>> {
        let mut s: u32 = 7;
        (0..2)
            .map(|c| {
                (0..(sr as f64 * sec) as usize)
                    .map(|n| {
                        s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                        let noise = (s >> 9) as f32 / (1u32 << 22) as f32 - 1.0;
                        let t = n as f64 / sr as f64;
                        let m: f64 = [220.0, 277.2, 1330.0 + 5.0 * c as f64].iter().map(|f| (TAU * f * t).sin()).sum();
                        level * m as f32 / 3.0 + hf * noise
                    })
                    .collect()
            })
            .collect()
    }

    #[test]
    fn fft_roundtrip() {
        let mut x: Vec<(f64, f64)> = (0..64).map(|i| ((i * i % 17) as f64, (i % 5) as f64)).collect();
        let y = x.clone();
        fft(&mut x, false);
        fft(&mut x, true);
        assert!(x.iter().zip(&y).all(|(a, b)| (a.0 - b.0).abs() < 1e-9 && (a.1 - b.1).abs() < 1e-9));
    }

    #[test]
    fn packet_ends_at_the_cue_and_repeats_fit() {
        let cfg = MixConfig { repeat: 3, ..Default::default() };
        let s = schedule(&[cue(9.0, "3234321"), cue(5.0, "1412321"), cue(7.3, "3434121")], 12.0, &cfg);
        assert!(s.dropped.is_empty() && s.late.is_empty());
        let first: Vec<_> = s.packets.iter().filter(|p| !p.is_repeat).collect();
        assert_eq!(first.iter().map(|p| p.cue).collect::<Vec<_>>(), [1, 2, 0]);
        assert!((first[0].start + PACKET_SEC - 5.0).abs() < 1e-9);
        assert!(s.packets.windows(2).all(|w| w[1].start - w[0].start >= MIN_PERIOD_SEC - 1e-9));
        assert!(s.packets.iter().any(|p| p.is_repeat));
        assert!(s.packets.iter().all(|p| p.start + PACKET_SEC <= 12.0));
    }

    #[test]
    fn reports_clashing_early_and_outside_cues() {
        let s = schedule(&[cue(0.2, "3234321"), cue(1.0, "1412321"), cue(99.0, "3434121")], 10.0, &MixConfig::default());
        assert_eq!(s.late, [0]);
        assert_eq!(s.dropped, [1, 2]);
    }

    #[test]
    fn untouched_outside_packets_and_level_matches_measurement() {
        let m = music(48_000, 8.0, 0.4, 0.0);
        let mut mx = Mixer::new(48_000, m.clone()).unwrap();
        let r = mx.render(&[cue(4.0, "3234321")], &MixConfig { repeat: 1, ..Default::default() });
        assert_eq!(r.gain_db, 0.0);
        assert!((r.tone_db - r.music_db - MEASURED_TONE_REL_DB).abs() < 1e-9);
        assert!(r.packets.len() == 1 && r.packets[0].verified && !r.packets[0].band_removed, "{r:?}");
        let (a, b) = ((2.9 * 48_000.0) as usize, (4.1 * 48_000.0) as usize);
        for c in 0..2 {
            let y = mx.channel(c);
            assert_eq!(y.len(), m[c].len());
            assert_eq!(y[..a], m[c][..a]);
            assert_eq!(y[b..], m[c][b..]);
            // Inside the packet the only difference is the tone itself.
            let i = ((4.0 - PACKET_SEC + 0.03) * 48_000.0) as usize;
            let d: f64 = (i..i + 2400).map(|k| ((y[k] - m[c][k]) as f64).powi(2)).sum::<f64>() / 2400.0;
            assert!((db(d) - r.tone_db).abs() < 0.1, "{} vs {}", db(d), r.tone_db);
        }
    }

    #[test]
    fn music_in_the_control_band_is_cleared_only_there() {
        for sr in [44_100, 48_000] {
            let m = music(sr, 8.0, 0.3, 0.25);
            let mut mx = Mixer::new(sr, m.clone()).unwrap();
            let r = mx.render(&[cue(2.0, "3234321"), cue(5.0, "1412321")], &MixConfig::default());
            assert_eq!(r.packets.len(), 4);
            assert!(r.packets.iter().all(|p| p.band_removed && p.verified), "{r:?}");
            // Everything but the control band survives: remove that band from both and compare.
            let g = 10f64.powf(r.gain_db / 20.0) as f32;
            let y = mx.channel(0);
            let (a, b) = ((1.2 * sr as f64) as usize, (1.9 * sr as f64) as usize);
            let f = BandFilter::new(sr as f64);
            let diff: Vec<f32> = y.iter().zip(&m[0]).map(|(y, m)| y / g - m).collect();
            let inside = f.extract(&[diff.clone()], a, b);
            let rest: f64 = (a..b).map(|i| ((diff[i] - inside[0][i - a]) as f64).powi(2)).sum::<f64>() / (b - a) as f64;
            let whole: f64 = (a..b).map(|i| (m[0][i] as f64).powi(2)).sum::<f64>() / (b - a) as f64;
            // White noise leaves a little in the filter's 230 Hz wide skirts, hence not lower.
            assert!(db(rest) < db(whole) - 30.0, "sr={sr} rest={} whole={}", db(rest), db(whole));
        }
    }

    #[test]
    fn hot_masters_are_scaled_not_clipped() {
        let m = music(44_100, 5.0, 1.1, 0.0);
        let mut mx = Mixer::new(44_100, m).unwrap();
        let r = mx.render(&[cue(3.0, "1212121")], &MixConfig::default());
        assert!(r.gain_db < 0.0);
        assert!(r.packets.iter().all(|p| p.verified));
        let peak = mx.channel(0).iter().chain(&mx.channel(1)).fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - PEAK_LIMIT).abs() < 1e-4, "{peak}");
    }

    #[test]
    fn wav_holds_the_mix() {
        let mut mx = Mixer::new(48_000, music(48_000, 2.5, 0.4, 0.0)).unwrap();
        mx.render(&[cue(1.5, "3234321")], &MixConfig::default());
        let (l, r) = (mx.channel(0), mx.channel(1));
        for (bits, tol) in [(24u16, 1.0 / 8_388_608.0), (16, 2.0 / 32_768.0)] {
            let w = mx.to_wav(bits).unwrap();
            let k = bits as usize / 8;
            assert_eq!(w.len(), 44 + l.len() * 2 * k);
            assert_eq!(u16::from_le_bytes([w[34], w[35]]), bits);
            for (i, (a, b)) in l.iter().zip(&r).enumerate() {
                for (c, want) in [(0, a), (1, b)] {
                    let o = 44 + (i * 2 + c) * k;
                    let mut q = [0u8; 4];
                    q[4 - k..].copy_from_slice(&w[o..o + k]);
                    let got = i32::from_le_bytes(q) as f64 / 2_147_483_648.0;
                    assert!((got - *want as f64).abs() <= tol, "bits={bits} i={i}");
                }
            }
        }
        assert!(mx.to_wav(8).is_err());
    }

    #[test]
    fn embedded_signals_can_be_lifted_and_embedded_again() {
        for sr in [44_100, 48_000] {
            let m = music(sr, 9.0, 0.4, 0.0);
            let cfg = MixConfig { tone_offset_db: 4.0, ..Default::default() };
            let cues = [cue(0.945, "3234321"), cue(4.03, "1412321"), cue(7.47, "3434121")];
            let mut first = Mixer::new(sr, m.clone()).unwrap();
            let sent = first.render(&cues, &cfg).packets;

            let mut again = Mixer::new(sr, vec![first.channel(0), first.channel(1)]).unwrap();
            let l = again.lift_signals();
            assert_eq!((l.packets.len(), l.unreadable), (sent.len(), 0));
            for (a, b) in l.packets.iter().zip(&sent) {
                assert_eq!(a.command, b.packet.command);
                assert!((a.start - b.packet.start).abs() < 0.004, "{} vs {}", a.start, b.packet.start);
            }
            assert!((l.tone_offset_db - 4.0).abs() < 0.5, "{}", l.tone_offset_db);
            assert!(again.lift_signals().packets.is_empty());
            let err: f64 = again.channels[0].iter().zip(&m[0]).map(|(a, b)| ((a - b) as f64).powi(2)).sum();
            assert!(db(err / m[0].len() as f64) < -60.0, "{}", db(err / m[0].len() as f64));

            // New commands at the same places must not collide with remains of the old ones.
            let swapped = [cue(0.945, "1412321"), cue(4.03, "3434121"), cue(7.47, "3234321")];
            assert!(again.render(&swapped, &cfg).packets.iter().all(|p| p.verified));
        }
    }

    #[test]
    fn lifting_leaves_plain_music_alone() {
        let m = music(48_000, 5.0, 0.3, 0.25);
        let mut mx = Mixer::new(48_000, m.clone()).unwrap();
        assert!(mx.lift_signals().packets.is_empty());
        assert_eq!(mx.channels, m);
    }

    #[test]
    fn rejects_unusable_input() {
        assert!(Mixer::new(32_000, vec![vec![0.0; 10]]).is_err());
        assert!(Mixer::new(48_000, vec![]).is_err());
        assert!(Mixer::new(48_000, vec![vec![0.0; 10], vec![0.0; 9]]).is_err());
    }
}
