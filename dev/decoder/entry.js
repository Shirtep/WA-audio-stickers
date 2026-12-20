// Bundle only the input formats used by the video editor.
import { Input, BlobSource, MP4, QTFF, MATROSKA, WEBM, VideoSampleSink } from "mediabunny";

window.WAAS.readVideo = async function (file, times, consume, signal) {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
  const cancel = () => input.dispose();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || await track.getRotation() || !await track.canDecode()) {
      throw new Error("Unsupported track");
    }
    const sink = new VideoSampleSink(track);
    for await (const sample of sink.samplesAtTimestamps(times)) {
      if (!sample) throw new Error("Missing video sample");
      try {
        const frame = sample.toVideoFrame();
        try { await consume(frame, sample.timestamp); }
        finally { frame.close(); }
      } finally { sample.close(); }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    input.dispose();
  }
};
