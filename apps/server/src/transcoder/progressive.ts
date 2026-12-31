import type { PlaybackDecision } from "../playback/decisions.ts";
import { audioArguments, videoArguments } from "./live-run.ts";

/** Everything one progressive ffmpeg run needs: the input, where to start and the outputs. */
export type ProgressiveRun = {
  inputPath: string;
  /** Source seconds to start streaming at; 0 plays from the start. */
  startSeconds: number;
  video: PlaybackDecision["video"];
  /** The audio Stream to play, counted among audio Streams; absent plays the first when the File has one. */
  audioStream?: number;
  /** That audio Stream's decision; absent copies it. */
  audio?: PlaybackDecision["audio"];
  /** The subtitle Stream, counted among subtitle Streams, burned into a re-encoded video. */
  burnSubtitle?: number;
};

// A keyframe every four seconds lets MSE seek inside the buffered range.
const forcedKeyframes = "expr:gte(t,n_forced*4)";

/**
 * Builds the ffmpeg argument list for one progressive fMP4 stream to stdout.
 * Timestamps are relative to the run's earliest packet, and both tracks share
 * that clock: a copied track starts at the keyframe, a re-encoded one at the
 * seek. The run tells the client where stream-time zero lands through the
 * `x-stream-offset` response header, and it becomes MSE's
 * SourceBuffer.timestampOffset.
 */
export function progressiveArguments(run: ProgressiveRun) {
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  if (run.startSeconds > 0) {
    // A demuxer seek lands on the keyframe at or before the position.
    args.push(
      "-seek_timestamp",
      "1",
      "-ss",
      `${Math.ceil(run.startSeconds * 1e6)}us`,
    );
  }
  args.push(
    "-i",
    run.inputPath,
    ...videoArguments(run, forcedKeyframes),
    ...audioArguments(run),
    "-sn",
    "-dn",
    // Frames before the seek land negative; shift them up so they stay in.
    // make_zero would also pull each track's first sample to zero, because
    // without an edit list (below) the muxer drops their difference.
    "-avoid_negative_ts",
    "make_non_negative",
    "-f",
    "mp4",
    // delay_moov lets the muxer finish parsing an AC-3 or E-AC-3 header before
    // it writes moov (live-run.ts documents why). delay_moov alone left empty
    // output when a truncated run ended before EAC3 finished parsing; with the
    // long fragment duration below, fragments still flow on long GOPs.
    // frag_discont without an edit list writes each track's real start into its
    // first fragment. Browsers disagree on edit lists: Chrome 159 honours an
    // empty edit that Chrome 156 ignores.
    "-movflags",
    "+frag_keyframe+empty_moov+default_base_moof+delay_moov+frag_discont",
    "-use_editlist",
    "0",
    "-frag_duration",
    "2000000",
    "pipe:1",
  );
  return args;
}
