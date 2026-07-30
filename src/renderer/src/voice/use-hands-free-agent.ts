import { useCallback, useEffect, useRef, useState } from "react";
import { mergeAndResample, rmsOf, VoiceActivitySegmenter } from "./voice-activity";
import { scheduleVoiceSubmission, type PendingVoiceSubmission } from "./voice-submission";

export type HandsFreePhase =
  | "off"
  | "preparing"
  | "listening"
  | "hearing"
  | "transcribing"
  | "pending"
  | "paused"
  | "error";

type CaptureSession = {
  context: AudioContext;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  sink: GainNode;
  segmenter: VoiceActivitySegmenter;
  chunks: Float32Array[];
  preRoll: Float32Array[];
  preRollSamples: number;
  capturing: boolean;
  finishing: boolean;
};

type HandsFreeOptions = {
  blocked: boolean;
  blockReason: string;
  onDraft: (text: string) => void;
  onSubmit: (text: string) => Promise<void>;
  onError: (message: string) => void;
};

const AUTO_SUBMIT_DELAY_MS = 1_200;
const PRE_ROLL_MS = 350;

export function useHandsFreeAgent(options: HandsFreeOptions) {
  const [enabled, setEnabled] = useState(false);
  const [phase, setPhase] = useState<HandsFreePhase>("off");
  const [message, setMessage] = useState("Hands-Free off");
  const sessionRef = useRef<CaptureSession | null>(null);
  const pendingSubmissionRef = useRef<PendingVoiceSubmission | null>(null);
  const generationRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const releaseCapture = useCallback(async () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (!session) return;
    session.processor.onaudioprocess = null;
    session.source.disconnect();
    session.processor.disconnect();
    session.sink.disconnect();
    session.stream.getTracks().forEach((track) => track.stop());
    await session.context.close().catch(() => undefined);
  }, []);

  const cancelPendingSubmission = useCallback(() => {
    if (pendingSubmissionRef.current?.active) {
      pendingSubmissionRef.current.cancel();
      pendingSubmissionRef.current = null;
      setPhase("paused");
      setMessage("Voice draft ready · press Enter to send or clear it to continue listening");
    }
  }, []);

  const startListening = useCallback(async (generation: number) => {
    if (sessionRef.current || optionsRef.current.blocked || !enabled) return;
    setPhase("preparing");
    setMessage("Preparing Parakeet…");
    try {
      await window.eac.voice.prepare();
      if (generation !== generationRef.current || !enabled || optionsRef.current.blocked) return;
      setMessage("Connecting microphone…");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (generation !== generationRef.current || !enabled || optionsRef.current.blocked) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const context = new AudioContext({ latencyHint: "interactive" });
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2_048, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      const session: CaptureSession = {
        context,
        stream,
        source,
        processor,
        sink,
        segmenter: new VoiceActivitySegmenter(),
        chunks: [],
        preRoll: [],
        preRollSamples: 0,
        capturing: false,
        finishing: false,
      };
      sessionRef.current = session;
      processor.onaudioprocess = (event) => {
        if (session.finishing) return;
        const chunk = Float32Array.from(event.inputBuffer.getChannelData(0));
        const activity = session.segmenter.push(rmsOf(chunk), performance.now());
        if (!session.capturing) {
          session.preRoll.push(chunk);
          session.preRollSamples += chunk.length;
          const maxPreRoll = Math.round(context.sampleRate * PRE_ROLL_MS / 1_000);
          while (session.preRollSamples > maxPreRoll && session.preRoll.length > 1) {
            session.preRollSamples -= session.preRoll.shift()?.length ?? 0;
          }
          if (activity === "speech-started") {
            session.capturing = true;
            session.chunks = session.preRoll.splice(0);
            session.preRollSamples = 0;
            setPhase("hearing");
            setMessage("Listening… pause when you are done");
          }
          return;
        }
        session.chunks.push(chunk);
        if (activity === "utterance-ended") {
          session.finishing = true;
          const pcm = mergeAndResample(session.chunks, context.sampleRate);
          void releaseCapture().then(async () => {
            if (generation !== generationRef.current || !enabled) return;
            setPhase("transcribing");
            setMessage("Transcribing locally with Parakeet…");
            try {
              const result = await window.eac.voice.transcribe(pcm);
              if (generation !== generationRef.current || !enabled) return;
              const text = result.text.trim();
              if (!text) {
                setMessage("No speech detected · listening again");
                setPhase("listening");
                void startListening(generation);
                return;
              }
              optionsRef.current.onDraft(text);
              setPhase("pending");
              setMessage("Transcript ready · submitting in a moment (Esc to edit)");
              pendingSubmissionRef.current = scheduleVoiceSubmission(text, () => {
                pendingSubmissionRef.current = null;
                if (generation !== generationRef.current || !enabled) return;
                return optionsRef.current.onSubmit(text);
              }, AUTO_SUBMIT_DELAY_MS);
            } catch (error) {
              if (generation !== generationRef.current || !enabled) return;
              const detail = error instanceof Error ? error.message : String(error);
              setPhase("error");
              setMessage("Voice transcription failed · toggle Hands-Free to retry");
              optionsRef.current.onError(detail);
            }
          });
        }
      };
      setPhase("listening");
      setMessage("Listening for a voice instruction…");
    } catch (error) {
      if (generation !== generationRef.current || !enabled) return;
      await releaseCapture();
      const detail = error instanceof Error ? error.message : String(error);
      setPhase("error");
      setMessage("Microphone or Parakeet unavailable · toggle Hands-Free to retry");
      optionsRef.current.onError(detail);
    }
  }, [enabled, releaseCapture]);

  const toggle = useCallback(() => {
    setEnabled((current) => !current);
  }, []);

  const resume = useCallback(() => {
    if (!enabled || optionsRef.current.blocked || sessionRef.current || pendingSubmissionRef.current?.active) return;
    generationRef.current += 1;
    void startListening(generationRef.current);
  }, [enabled, startListening]);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (!enabled) {
      cancelPendingSubmission();
      void releaseCapture();
      void window.eac.voice.cancel().catch(() => undefined);
      setPhase("off");
      setMessage("Hands-Free off");
      return;
    }
    if (options.blocked) {
      void releaseCapture();
      setPhase("paused");
      setMessage(options.blockReason);
      return;
    }
    void startListening(generation);
  }, [cancelPendingSubmission, enabled, options.blockReason, options.blocked, releaseCapture, startListening]);

  useEffect(() => () => {
    generationRef.current += 1;
    pendingSubmissionRef.current?.cancel();
    void releaseCapture();
    void window.eac.voice.cancel().catch(() => undefined);
  }, [releaseCapture]);

  useEffect(() => {
    if (phase !== "pending") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelPendingSubmission();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancelPendingSubmission, phase]);

  return { enabled, phase, message, toggle, resume, cancelPendingSubmission };
}
