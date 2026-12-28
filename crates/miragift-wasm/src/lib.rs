//! wasm-bindgen API. The browser side only has to put the returned samples into an AudioBuffer
//! created at `AudioContext.sampleRate` and start one AudioBufferSourceNode (see web/app.js).

use miragift_core::decoder::Event;
use miragift_core::{mix, synth, Command, Cue, Decoder, DecoderConfig, MixConfig, Mixer, SynthConfig};
use wasm_bindgen::prelude::*;

fn parse(code: &str) -> Result<Command, JsError> {
    code.parse::<Command>().map_err(|e| JsError::new(&e.to_string()))
}

fn cfg(sample_rate: u32, amplitude: f32, repeat: u32, lead_in_sec: f64, gap_sec: f64, ramp_sec: f64) -> SynthConfig {
    SynthConfig { sample_rate, amplitude, repeat, lead_in_sec, gap_sec, ramp_sec, ..Default::default() }
}

/// Render a command (e.g. "3234321") to mono f32 PCM at `sample_rate`.
#[wasm_bindgen]
pub fn synthesize(
    code: &str,
    sample_rate: u32,
    amplitude: f32,
    repeat: u32,
    lead_in_sec: f64,
    gap_sec: f64,
    ramp_sec: f64,
) -> Result<Vec<f32>, JsError> {
    let cmd = parse(code)?;
    Ok(synth::synthesize(cmd, &cfg(sample_rate, amplitude, repeat, lead_in_sec, gap_sec, ramp_sec)))
}

/// Render a command to a 16-bit mono WAV file.
#[wasm_bindgen]
pub fn synthesize_wav(
    code: &str,
    sample_rate: u32,
    amplitude: f32,
    repeat: u32,
    lead_in_sec: f64,
    gap_sec: f64,
    ramp_sec: f64,
) -> Result<Vec<u8>, JsError> {
    let cmd = parse(code)?;
    let pcm = synth::synthesize(cmd, &cfg(sample_rate, amplitude, repeat, lead_in_sec, gap_sec, ramp_sec));
    Ok(synth::to_wav_i16(&pcm, sample_rate))
}

/// Normalise / validate a command string; throws on invalid input.
#[wasm_bindgen]
pub fn normalize(code: &str) -> Result<String, JsError> {
    Ok(parse(code)?.to_string())
}

/// Time from the start of the preamble to the end of the last tone (s).
#[wasm_bindgen]
pub fn packet_sec() -> f64 {
    miragift_core::PACKET_SEC
}

/// When each of the 8 tones (preamble first) starts, relative to the packet start (s).
#[wasm_bindgen]
pub fn tone_starts() -> Vec<f64> {
    synth::packet_schedule(Command::from_bits(0)).into_iter().map(|t| t.0).collect()
}

/// Reference ID (0..127) as used by ohtake/miracle-light-controller.
#[wasm_bindgen]
pub fn reference_id(code: &str) -> Result<u8, JsError> {
    Ok(parse(code)?.reference_id())
}

fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn colors_json(c: &[miragift_core::Color]) -> String {
    let v: Vec<String> = c.iter().map(|c| format!("\"{}\"", c.css())).collect();
    format!("[{}]", v.join(","))
}

/// `{"named":[{group,name,code,bpm,colors}], "all":[{code,id,bpm,colors,strawberry}]}`
#[wasm_bindgen]
pub fn commands_json() -> String {
    let named: Vec<String> = miragift_core::named_commands()
        .iter()
        .map(|n| {
            format!(
                "{{\"group\":\"{}\",\"name\":\"{}\",\"code\":\"{}\",\"bpm\":{},\"colors\":{}}}",
                esc(n.group),
                esc(n.name),
                n.code,
                n.bpm,
                colors_json(n.colors)
            )
        })
        .collect();
    let all: Vec<String> = miragift_core::all_commands()
        .iter()
        .map(|k| {
            format!(
                "{{\"code\":\"{}\",\"id\":{},\"bpm\":{},\"colors\":{},\"strawberry\":{}}}",
                k.code,
                k.command().reference_id(),
                k.bpm,
                colors_json(k.colors),
                k.strawberry_only
            )
        })
        .collect();
    format!("{{\"named\":[{}],\"all\":[{}]}}", named.join(","), all.join(","))
}

/// Streaming decoder for microphone self-test.
#[wasm_bindgen]
pub struct StreamDecoder {
    inner: Decoder,
}

#[wasm_bindgen]
impl StreamDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: u32) -> StreamDecoder {
        StreamDecoder { inner: Decoder::new(DecoderConfig { sample_rate, ..Default::default() }) }
    }

    /// Feed samples; returns a JSON array of decoded packets
    /// `[{start, code, valid, margin_db, level_db, names:[..]}]`.
    pub fn push(&mut self, samples: &[f32]) -> String {
        let out: Vec<String> = self
            .inner
            .push(samples)
            .into_iter()
            .filter_map(|e| match e {
                Event::Packet(p) => {
                    let names: Vec<String> =
                        p.command.named().map(|n| format!("\"{}\"", esc(n.name))).collect();
                    Some(format!(
                        "{{\"start\":{:.3},\"code\":\"{}\",\"valid\":{},\"margin_db\":{:.1},\"level_db\":{:.1},\"names\":[{}]}}",
                        p.start,
                        p.command,
                        p.valid,
                        p.margin_db,
                        p.level_db,
                        names.join(",")
                    ))
                }
                _ => None,
            })
            .collect();
        format!("[{}]", out.join(","))
    }
}

/// When packets would be sent for cues at `times`, without any audio:
/// `{dropped, late, packets:[{start, cue, repeat}]}`.
#[wasm_bindgen]
pub fn plan_json(times: &[f64], duration: f64, repeat: u32, latency_sec: f64) -> String {
    let cues: Vec<Cue> = times.iter().map(|&time| Cue { time, command: Command::from_bits(0) }).collect();
    let s = mix::schedule(&cues, duration, &MixConfig { repeat, latency_sec, ..Default::default() });
    let packets: Vec<String> = s
        .packets
        .iter()
        .map(|p| format!("{{\"start\":{:.3},\"cue\":{},\"repeat\":{}}}", p.start, p.cue, p.is_repeat))
        .collect();
    format!(
        "{{\"dropped\":{},\"late\":{},\"packets\":[{}]}}",
        indices_json(&s.dropped),
        indices_json(&s.late),
        packets.join(",")
    )
}

fn indices_json(v: &[usize]) -> String {
    let v: Vec<String> = v.iter().map(usize::to_string).collect();
    format!("[{}]", v.join(","))
}

/// Embeds packets into decoded music. Usage: `new`, `add_channel` per channel,
/// optionally `lift_signals`, then `render` as often as needed; `channel` and `wav` return the latest mix.
#[wasm_bindgen]
pub struct MusicMixer {
    sample_rate: u32,
    loading: Vec<Vec<f32>>,
    inner: Option<Mixer>,
}

#[wasm_bindgen]
impl MusicMixer {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: u32) -> MusicMixer {
        MusicMixer { sample_rate, loading: vec![], inner: None }
    }

    pub fn add_channel(&mut self, samples: Vec<f32>) {
        self.loading.push(samples);
    }

    /// Remove control packets the loaded audio already carries and return them:
    /// `{unreadable, tone_offset_db, packets:[{start, code}]}`. Call once, before `render`.
    pub fn lift_signals(&mut self) -> Result<String, JsError> {
        let l = self.mixer()?.lift_signals();
        let packets: Vec<String> = l
            .packets
            .iter()
            .map(|p| format!("{{\"start\":{:.3},\"code\":\"{}\"}}", p.start, p.command))
            .collect();
        Ok(format!(
            "{{\"unreadable\":{},\"tone_offset_db\":{:.1},\"packets\":[{}]}}",
            l.unreadable,
            l.tone_offset_db,
            packets.join(",")
        ))
    }

    /// `times` are the moments the light should change (s); `codes` is comma-separated.
    /// Returns `{music_db, tone_db, gain_db, dropped, late, packets:[{start, code, cue, repeat,
    /// band_snr_db, band_removed, verified}]}`; `dropped`, `late` and `cue` index the input.
    pub fn render(
        &mut self,
        times: &[f64],
        codes: &str,
        tone_offset_db: f64,
        repeat: u32,
        latency_sec: f64,
    ) -> Result<String, JsError> {
        let commands: Vec<Command> =
            codes.split(',').filter(|c| !c.is_empty()).map(parse).collect::<Result<_, _>>()?;
        if commands.len() != times.len() {
            return Err(JsError::new("times and codes differ in length"));
        }
        let cues: Vec<Cue> = times.iter().zip(commands).map(|(&time, command)| Cue { time, command }).collect();
        let r = self.mixer()?.render(&cues, &MixConfig { tone_offset_db, repeat, latency_sec });
        let packets: Vec<String> = r
            .packets
            .iter()
            .map(|p| {
                format!(
                    "{{\"start\":{:.3},\"code\":\"{}\",\"cue\":{},\"repeat\":{},\"band_snr_db\":{:.1},\"band_removed\":{},\"verified\":{}}}",
                    p.packet.start, p.packet.command, p.packet.cue, p.packet.is_repeat, p.band_snr_db, p.band_removed, p.verified
                )
            })
            .collect();
        Ok(format!(
            "{{\"music_db\":{:.1},\"tone_db\":{:.1},\"gain_db\":{:.2},\"dropped\":{},\"late\":{},\"packets\":[{}]}}",
            r.music_db,
            r.tone_db,
            r.gain_db,
            indices_json(&r.dropped),
            indices_json(&r.late),
            packets.join(",")
        ))
    }

    /// One channel of the latest mix, for playback.
    pub fn channel(&mut self, index: usize) -> Result<Vec<f32>, JsError> {
        Ok(self.mixer()?.channel(index))
    }

    /// The latest mix as a 16- or 24-bit WAV file.
    pub fn wav(&mut self, bits: u16) -> Result<Vec<u8>, JsError> {
        self.mixer()?.to_wav(bits).map_err(|e| JsError::new(&e))
    }

    fn mixer(&mut self) -> Result<&mut Mixer, JsError> {
        if self.inner.is_none() {
            let ch = std::mem::take(&mut self.loading);
            self.inner = Some(Mixer::new(self.sample_rate, ch).map_err(|e| JsError::new(&e))?);
        }
        Ok(self.inner.as_mut().unwrap())
    }
}
