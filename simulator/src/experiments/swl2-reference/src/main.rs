// SWL2 reference tool on sinwhisky.rs (the sibling checkout ../sinwhisky.rs): encode with encode_auto (correction
// layer only, as dsp/assembly/swl2.ts) or a fixed configuration, and decode. Used for dsp/test/fixtures/swl2
// and the experiment's native timings; see Cargo.toml for building it outside the tree.
//   swl2tool encode <in.s16> <channels> <out.swl2> <tolerance> [segment_exponent] [key_interval] [cascade 0|1]
//   swl2tool decode <in.swl2> <out.s32>     (interleaved little-endian i32)
//   swl2tool fixed <in.s16> <channels> <out.swl2> <tolerance> <block_exponent> [cascade 0|1]  (one segment, fixed block, independent)
//   swl2tool divide <in.f32> <out.f32> <window> <upper> <max_tones> <refine> <order> <edge>...  (bands.rs: the
//            component divider; writes the bands one after another as f32 and prints timings)
use sinwhisky::bands::{divide, BandSplit, Crossover, ToneAnalysis, ToneParams};
use sinwhisky::layered::{decode, encode, encode_auto, AutoParams, ChannelConfig, Stereo, StreamConfig};
use std::time::Instant;

fn read_s16(path: &str, channels: usize) -> Vec<Vec<i32>> {
    let bytes = std::fs::read(path).expect("read input");
    let frames = bytes.len() / 2 / channels;
    let mut out = vec![Vec::with_capacity(frames); channels];
    for f in 0..frames {
        for c in 0..channels {
            let i = 2 * (f * channels + c);
            out[c].push(i16::from_le_bytes([bytes[i], bytes[i + 1]]) as i32);
        }
    }
    out
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args[1].as_str() {
        "encode" => {
            let channels = read_s16(&args[2], args[3].parse().unwrap());
            let tolerance: u32 = args[5].parse().unwrap();
            let segment_exponent: u32 = args.get(6).map_or(0, |s| s.parse().unwrap());
            let key_interval: usize = args.get(7).map_or(0, |s| s.parse().unwrap());
            let cascade = args.get(8).map_or(true, |s| s == "1");
            let params = AutoParams {
                tolerance,
                tones: ToneParams::default(),
                gradients: false,
                anchors: false,
                cascade,
                segment_exponent,
                key_interval,
            };
            let clock = Instant::now();
            let (encoded, _) = encode_auto(&channels, &params).expect("encode");
            let seconds = clock.elapsed().as_secs_f64();
            std::fs::write(&args[4], &encoded.bytes).expect("write");
            let clock = Instant::now();
            let back = decode(&encoded.bytes).expect("decode");
            let decode_seconds = clock.elapsed().as_secs_f64();
            assert_eq!(back, encoded.decoded);
            // JSON has no infinity: a lossless stream's SNR is null.
            let snr = if encoded.stats.snr_db.is_finite() {
                format!("{:.3}", encoded.stats.snr_db)
            } else {
                "null".to_string()
            };
            println!(
                "{{\"bytes\":{},\"encode_s\":{:.4},\"decode_s\":{:.4},\"max_error\":{},\"snr_db\":{}}}",
                encoded.bytes.len(),
                seconds,
                decode_seconds,
                encoded.stats.max_error,
                snr
            );
        }
        "fixed" => {
            let channels = read_s16(&args[2], args[3].parse().unwrap());
            let tolerance: u32 = args[5].parse().unwrap();
            let block_exponent: u32 = args[6].parse().unwrap();
            let cascade = args.get(7).map_or(true, |s| s == "1");
            let config = StreamConfig::single(
                tolerance,
                Stereo::Independent,
                vec![
                    ChannelConfig { gradients: None, anchors: None, block_exponent, cascade };
                    channels.len()
                ],
            );
            let analyses = vec![vec![None; channels.len()]];
            let encoded = encode(&channels, &analyses, &config).expect("encode");
            std::fs::write(&args[4], &encoded.bytes).expect("write");
            println!("{{\"bytes\":{}}}", encoded.bytes.len());
        }
        "decode" => {
            let bytes = std::fs::read(&args[2]).expect("read");
            let clock = Instant::now();
            let channels = decode(&bytes).expect("decode");
            let seconds = clock.elapsed().as_secs_f64();
            let frames = channels[0].len();
            let mut out = Vec::with_capacity(frames * channels.len() * 4);
            for f in 0..frames {
                for c in &channels {
                    out.extend_from_slice(&c[f].to_le_bytes());
                }
            }
            std::fs::write(&args[3], out).expect("write");
            println!("{{\"frames\":{},\"channels\":{},\"decode_s\":{:.4}}}", frames, channels.len(), seconds);
        }
        "divide" => {
            let bytes = std::fs::read(&args[2]).expect("read");
            let samples: Vec<f64> = bytes
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64)
                .collect();
            let params = ToneParams {
                window: args[4].parse().unwrap(),
                upper: args[5].parse().unwrap(),
                max_tones: args[6].parse().unwrap(),
                refine: args[7].parse().unwrap(),
                ..ToneParams::default()
            };
            let order: usize = args[8].parse().unwrap();
            let edges: Vec<f64> = args[9..].iter().map(|e| e.parse().unwrap()).collect();
            let clock = Instant::now();
            let analysis = ToneAnalysis::new(&samples, params).expect("analysis");
            let analysed = clock.elapsed().as_secs_f64();
            let split = BandSplit::new(edges, Crossover::BrickWall, order).expect("split");
            let clock = Instant::now();
            let division = divide(&samples, &analysis, &split).expect("divide");
            let divided = clock.elapsed().as_secs_f64();
            let mut out = Vec::with_capacity(samples.len() * division.bands() * 4);
            for b in 0..division.bands() {
                for v in division.band(b) {
                    out.extend_from_slice(&(v as f32).to_le_bytes());
                }
            }
            std::fs::write(&args[3], out).expect("write");
            let stats = analysis.stats();
            println!(
                "{{\"analysis_s\":{:.4},\"divide_s\":{:.4},\"frames\":{},\"tones\":{},\"rotations\":{},\"explained\":{:.6}}}",
                analysed,
                divided,
                stats.frames,
                stats.tones,
                stats.rotations,
                analysis.explained()
            );
        }
        _ => panic!("unknown command"),
    }
}
