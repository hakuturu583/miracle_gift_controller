//! wasm-bindgen API. The browser side only has to put the returned samples into an AudioBuffer
//! created at `AudioContext.sampleRate` and start one AudioBufferSourceNode (see web/app.js).

use miragift_core::decoder::Event;
use miragift_core::{synth, Command, Decoder, DecoderConfig, SynthConfig};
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

fn cues(times: &[f64], codes: &str) -> Result<Vec<synth::Cue>, JsError> {
    let codes: Vec<&str> = codes.split(',').filter(|s| !s.is_empty()).collect();
    if codes.len() != times.len() {
        return Err(JsError::new(&format!("{} times but {} codes", times.len(), codes.len())));
    }
    times.iter().zip(codes).map(|(&time, c)| Ok(synth::Cue { time, command: parse(c)? })).collect()
}

/// Render a timeline to mono f32 PCM of `duration_sec`. `times[i]` is when the first packet of
/// `codes` item i (comma separated) starts. Overlaps are resolved as in `miragift_core::synth::track_plan`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn render_track(
    times: &[f64],
    codes: &str,
    duration_sec: f64,
    sample_rate: u32,
    amplitude: f32,
    repeat: u32,
    gap_sec: f64,
    ramp_sec: f64,
) -> Result<Vec<f32>, JsError> {
    let c = cues(times, codes)?;
    Ok(synth::render_track(&c, duration_sec, &cfg(sample_rate, amplitude, repeat, 0.0, gap_sec, ramp_sec)))
}

/// Packet start times per cue as JSON `[[t0, t1], [], ...]` (an empty list = the cue is dropped).
#[wasm_bindgen]
pub fn track_plan_json(times: &[f64], codes: &str, duration_sec: f64, repeat: u32, gap_sec: f64) -> Result<String, JsError> {
    let c = cues(times, codes)?;
    let plan = synth::track_plan(&c, duration_sec, &cfg(48_000, 0.5, repeat, 0.0, gap_sec, 0.006));
    let v: Vec<String> = plan
        .iter()
        .map(|p| format!("[{}]", p.iter().map(|t| format!("{t:.4}")).collect::<Vec<_>>().join(",")))
        .collect();
    Ok(format!("[{}]", v.join(",")))
}

/// Length of one packet in seconds (preamble start to end of the last tone).
#[wasm_bindgen]
pub fn packet_sec() -> f64 {
    miragift_core::PACKET_SEC
}
